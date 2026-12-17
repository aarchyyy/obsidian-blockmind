import type { ProviderConfig, ProviderKind } from "../../types/models";
import { AnthropicAdapter } from "./anthropic";
import { GeminiAdapter } from "./gemini";
import { OpenAICompatAdapter } from "./openaiCompat";
import type { LLMProviderAdapter } from "./types";

const openaiCompat = new OpenAICompatAdapter();
const anthropic = new AnthropicAdapter();
const gemini = new GeminiAdapter();

export function getProviderAdapter(kind: ProviderKind): LLMProviderAdapter {
  switch (kind) {
    case "anthropic":
      return anthropic;
    case "gemini":
      return gemini;
    case "openai-compat":
    default:
      return openaiCompat;
  }
}

/**
 * Performs a single non-tool text completion (used for summaries & history compaction).
 */
export async function completeTextOnce(
  provider: ProviderConfig,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
  maxTokens = 1024
): Promise<string> {
  const adapter = getProviderAdapter(provider.kind);
  let output = "";
  await adapter.streamChat(
    {
      provider,
      model,
      stablePrefix: {
        systemPrompt,
        stageContextBlock: "",
      },
      messages: [{ role: "user", content: userPrompt }],
      maxTokens,
      signal,
    },
    (ev) => {
      if (ev.type === "text-delta") {
        output += ev.delta;
      }
    }
  );
  return output;
}

/**
 * Tests connectivity and credentials against the configured provider & model.
 */
export async function testProviderConnection(
  provider: ProviderConfig,
  model: string
): Promise<{ ok: boolean; reply?: string; error?: string }> {
  try {
    const reply = await completeTextOnce(
      provider,
      model,
      "Reply with OK only.",
      "Ping",
      undefined
    );
    const trimmed = reply.trim();
    if (!trimmed) {
      return {
        ok: false,
        error: "模型返回空响应，请检查模型名称与 Base URL 配置",
      };
    }
    return { ok: true, reply: trimmed };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
