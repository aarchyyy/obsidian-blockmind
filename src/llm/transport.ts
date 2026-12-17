import { Platform, requestUrl } from "obsidian";

export function isLocalhostBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

export class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    public readonly bodyText: string
  ) {
    super(`HTTP ${status}: ${bodyText.slice(0, 300)}`);
    this.name = "HttpStatusError";
  }
}

/**
 * Splits incoming text chunks into complete lines while buffering trailing partial lines.
 */
export function parseSseLines(
  incomingChunk: string,
  carry: string
): { lines: string[]; nextCarry: string } {
  const combined = carry + incomingChunk;
  const parts = combined.split(/\r?\n/);
  const nextCarry = parts.pop() ?? "";
  return { lines: parts, nextCarry };
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  return name === "AbortError";
}

function isNetworkOrCorsError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof HttpStatusError) return false;
  if (isAbortError(err)) return false;
  if (err instanceof TypeError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /failed to fetch|network|cors|load failed/i.test(msg);
}

/**
 * Dynamically uses Electron/Node http(s) on Desktop ONLY when Web `fetch` hits CORS.
 * Never statically imports `http`/`https` so Mobile builds stay clean.
 */
async function desktopNodeStreamPost(
  urlStr: string,
  headers: Record<string, string>,
  body: string,
  onTextChunk: (chunk: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const globalReq = (
    globalThis as unknown as { require?: (id: string) => unknown }
  ).require;
  const winReq =
    typeof window !== "undefined"
      ? (window as unknown as { require?: (id: string) => unknown }).require
      : undefined;
  const dynamicRequire = globalReq || winReq;
  if (!dynamicRequire) {
    throw new Error("Desktop Node fallback unavailable in this environment.");
  }

  const parsed = new URL(urlStr);
  const modName = parsed.protocol === "http:" ? "http" : "https";
  const httpMod = dynamicRequire(modName) as {
    request: (
      options: Record<string, unknown>,
      cb: (res: {
        statusCode?: number;
        on: (ev: string, fn: (arg?: unknown) => void) => void;
      }) => void
    ) => {
      on: (ev: string, fn: (err: unknown) => void) => void;
      write: (data: string) => void;
      end: () => void;
      destroy: () => void;
      setTimeout?: (ms: number, cb: () => void) => void;
    };
  };

  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      reject(abortErr);
      return;
    }

    const reqHeaders: Record<string, string> = { ...headers };
    const hasAcceptEnc = Object.keys(reqHeaders).some(
      (k) => k.toLowerCase() === "accept-encoding"
    );
    if (!hasAcceptEnc) {
      reqHeaders["Accept-Encoding"] = "identity";
    }
    const hasContentLength = Object.keys(reqHeaders).some(
      (k) => k.toLowerCase() === "content-length"
    );
    if (!hasContentLength) {
      const byteLen = new TextEncoder().encode(body).byteLength;
      reqHeaders["Content-Length"] = String(byteLen);
    }

    let settled = false;
    let onAbort = () => {};
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const req = httpMod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: reqHeaders,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const decoder = new TextDecoder("utf-8");

        if (status < 200 || status >= 300) {
          let errBody = "";
          res.on("data", (chunk) => {
            if (chunk instanceof Uint8Array) {
              errBody += decoder.decode(chunk, { stream: true });
            } else {
              errBody += String(chunk ?? "");
            }
          });
          res.on("end", () => {
            finishReject(new HttpStatusError(status, errBody));
          });
          res.on("error", (err) => finishReject(err));
          return;
        }

        res.on("data", (chunk) => {
          try {
            if (chunk instanceof Uint8Array) {
              onTextChunk(decoder.decode(chunk, { stream: true }));
            } else if (chunk !== undefined) {
              onTextChunk(String(chunk));
            }
          } catch (err) {
            req.destroy();
            finishReject(err);
          }
        });
        res.on("end", () => {
          try {
            const rest = decoder.decode();
            if (rest) onTextChunk(rest);
            finishResolve();
          } catch (err) {
            finishReject(err);
          }
        });
        res.on("close", () => {
          if (!settled) {
            finishReject(new Error("Stream interrupted before completion"));
          }
        });
        res.on("error", (err) => finishReject(err));
      }
    );

    req.setTimeout?.(120_000, () => {
      req.destroy();
      finishReject(new Error("Stream request timeout"));
    });

    onAbort = () => {
      req.destroy();
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      finishReject(abortErr);
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("error", (err) => {
      finishReject(err);
    });

    req.write(body);
    req.end();
  });
}

/**
 * Cross-platform streaming POST helper:
 * 1. Standard `fetch` with `ReadableStream` SSE;
 * 2. Desktop CORS fallback via dynamic Node `http/https`;
 * 3. Mobile fallback via Obsidian `requestUrl`.
 */
export async function httpStreamPost(
  url: string,
  headers: Record<string, string>,
  body: string,
  onTextChunk: (chunk: string) => void,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  let responseStarted = false;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal,
    });
    responseStarted = true;

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new HttpStatusError(response.status, errText);
    }

    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            onTextChunk(decoder.decode(value, { stream: true }));
          }
        }
        const tail = decoder.decode();
        if (tail) onTextChunk(tail);
      } finally {
        reader.releaseLock();
      }
      return;
    }

    const fullText = await response.text();
    if (fullText) onTextChunk(fullText);
    return;
  } catch (err) {
    if (responseStarted || !isNetworkOrCorsError(err)) {
      throw err;
    }

    if (Platform.isDesktopApp) {
      try {
        await desktopNodeStreamPost(url, headers, body, onTextChunk, signal);
        return;
      } catch (nodeErr) {
        if (nodeErr instanceof HttpStatusError || isAbortError(nodeErr)) {
          throw nodeErr;
        }
        // Fall through to requestUrl if dynamic Node fallback was unavailable
      }
    }

    const reqPromise = requestUrl({
      url,
      method: "POST",
      headers,
      body,
      throw: false,
    });
    const res = signal
      ? await Promise.race([
          reqPromise,
          new Promise<never>((_, reject) => {
            const onAbort = () => {
              const abortErr = new Error("Aborted");
              abortErr.name = "AbortError";
              reject(abortErr);
            };
            if (signal.aborted) {
              onAbort();
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
          }),
        ])
      : await reqPromise;

    if (signal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new HttpStatusError(res.status, res.text || "");
    }
    if (res.text) {
      onTextChunk(res.text);
    }
  }
}
