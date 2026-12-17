import type { ProviderConfig } from "../types/models";

export type EmbeddingFallbackPost = (
  url: string,
  headers: Record<string, string>,
  body: string
) => Promise<{ status: number; text: string }>;

/**
 * Returns an L2-normalized copy of a vector so cosine similarity becomes a pure dot product.
 */
export function l2Normalize(vec: Float32Array | number[]): Float32Array {
  const out = new Float32Array(vec.length);
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  if (norm === 0 || !Number.isFinite(norm)) {
    return out;
  }
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] / norm;
  }
  return out;
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

export function float32ToBytes(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function bytesToFloat32(bytes: Uint8Array): Float32Array {
  const count = Math.floor(bytes.byteLength / 4);
  if (bytes.byteOffset % 4 === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, count);
  }
  const aligned = new Uint8Array(count * 4);
  aligned.set(bytes.subarray(0, count * 4));
  return new Float32Array(aligned.buffer);
}

export function float32ToBase64(vec: Float32Array): string {
  const bytes = float32ToBytes(vec);
  let binary = "";
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToFloat32(b64: string): Float32Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytesToFloat32(bytes);
}

/**
 * Compact LRU cache avoiding redundant embedding API calls for repeated queries.
 */
export class QueryEmbeddingCache {
  private map = new Map<string, Float32Array>();

  constructor(private readonly maxEntries = 32) {}

  get(key: string): Float32Array | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }

  set(key: string, vec: Float32Array): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) {
        this.map.delete(oldest);
      }
    }
    this.map.set(key, vec);
  }

  clear(): void {
    this.map.clear();
  }
}

function resolveOpenAIEmbedUrl(baseUrl: string): string {
  const trimmed = baseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/i, "")
    .replace(/\/embeddings$/i, "");
  return `${trimmed}/embeddings`;
}

function resolveGeminiEmbedUrl(
  baseUrl: string,
  model: string,
  apiKey: string
): string {
  const trimmed = baseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1beta$/i, "")
    .replace(/\/v1$/i, "");
  const cleanModel = model.replace(/^models\//, "");
  return `${trimmed}/v1beta/models/${encodeURIComponent(cleanModel)}:embedContent?key=${encodeURIComponent(apiKey)}`;
}

async function postJsonWithFallback(
  url: string,
  headers: Record<string, string>,
  body: string,
  opts?: { signal?: AbortSignal; fallbackPost?: EmbeddingFallbackPost; timeoutMs?: number }
): Promise<{ status: number; text: string }> {
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);

  const onParentAbort = () => timeoutController.abort();
  if (opts?.signal) {
    if (opts.signal.aborted) {
      clearTimeout(timer);
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    opts.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: timeoutController.signal,
    });
    const text = await res.text().catch(() => "");
    return { status: res.status, text };
  } catch (err) {
    if (timedOut) {
      throw new Error(`Embedding 请求超时 (${timeoutMs}ms)`);
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw err;
    }
    if (opts?.fallbackPost) {
      return opts.fallbackPost(url, headers, body);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (opts?.signal) {
      opts.signal.removeEventListener("abort", onParentAbort);
    }
  }
}

async function requestEmbeddingVector(
  provider: ProviderConfig,
  model: string,
  text: string,
  opts?: {
    signal?: AbortSignal;
    fallbackPost?: EmbeddingFallbackPost;
    timeoutMs?: number;
  }
): Promise<Float32Array> {
  const cleanText = text.trim().slice(0, 6000);
  if (!cleanText || !model.trim()) {
    throw new Error("文本或模型名称为空");
  }
  if (provider.kind === "anthropic") {
    throw new Error("Anthropic 不提供 Embedding 接口");
  }

  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(
    provider.baseUrl.trim()
  );
  if (!provider.apiKey.trim() && !isLocal) {
    throw new Error(`Provider「${provider.name}」未配置 API Key`);
  }

  if (provider.kind === "gemini") {
    const url = resolveGeminiEmbedUrl(
      provider.baseUrl,
      model.trim(),
      provider.apiKey.trim()
    );
    const res = await postJsonWithFallback(
      url,
      { "Content-Type": "application/json" },
      JSON.stringify({ content: { parts: [{ text: cleanText }] } }),
      opts
    );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 200)}`);
    }
    const json = JSON.parse(res.text) as {
      embedding?: { values?: number[] };
    };
    const values = json.embedding?.values;
    if (!Array.isArray(values) || values.length === 0) {
      throw new Error("响应中未包含 embedding.values");
    }
    return l2Normalize(values);
  }

  const url = resolveOpenAIEmbedUrl(provider.baseUrl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (provider.apiKey.trim()) {
    headers["Authorization"] = `Bearer ${provider.apiKey.trim()}`;
  }
  const res = await postJsonWithFallback(
    url,
    headers,
    JSON.stringify({ model: model.trim(), input: cleanText }),
    opts
  );
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 200)}`);
  }
  const json = JSON.parse(res.text) as {
    data?: Array<{ embedding?: number[] }>;
  };
  const values = json.data?.[0]?.embedding;
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error("响应中未包含 data[0].embedding");
  }
  return l2Normalize(values);
}

/**
 * Fetches an L2-normalized embedding vector from OpenAI-compatible (`/embeddings`)
 * or Gemini (`:embedContent`) endpoints. Returns null cleanly on failure so hybrid
 * retrieval always falls back to Lexical + Graph without breaking user chat.
 */
export async function fetchEmbeddingVector(
  provider: ProviderConfig,
  model: string,
  text: string,
  opts?: {
    signal?: AbortSignal;
    fallbackPost?: EmbeddingFallbackPost;
    timeoutMs?: number;
  }
): Promise<Float32Array | null> {
  try {
    return await requestEmbeddingVector(provider, model, text, opts);
  } catch {
    return null;
  }
}

export async function testEmbeddingConnection(
  provider: ProviderConfig,
  model: string,
  fallbackPost?: EmbeddingFallbackPost
): Promise<{ ok: boolean; dims?: number; error?: string }> {
  try {
    const vec = await requestEmbeddingVector(
      provider,
      model,
      "BlockMind embedding test",
      { fallbackPost }
    );
    return { ok: true, dims: vec.length };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
