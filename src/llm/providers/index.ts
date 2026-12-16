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
  signal?: AbortSignal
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
      maxTokens: 1024,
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
    return { ok: true, reply: reply.trim() || "OK" };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
