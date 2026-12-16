import { httpStreamPost, parseSseLines } from "../transport";
import type {
  LLMProviderAdapter,
  LLMRequest,
  LLMStreamEvent,
} from "./types";

/**
 * Builds a Gemini generateContent payload keeping `systemInstruction` and the
 * opening stage context turns identical across paragraphs for implicit prefix caching.
 */
export function buildGeminiPayload(
  request: LLMRequest
): Record<string, unknown> {
  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> =
    [];

  if (request.stablePrefix.stageContextBlock.trim()) {
    contents.push({
      role: "user",
      parts: [{ text: request.stablePrefix.stageContextBlock }],
    });
    contents.push({
      role: "model",
      parts: [
        { text: "明白，我已载入当前项目记忆与阶段上下文。请针对具体段落提问。" },
      ],
    });
  }

  for (const msg of request.messages) {
    if (msg.role === "user") {
      contents.push({ role: "user", parts: [{ text: msg.content }] });
    } else if (msg.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      if (msg.content) parts.push({ text: msg.content });
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          parts.push({
            functionCall: {
              name: tc.name,
              args: tc.arguments,
            },
          });
        }
      }
      if (parts.length > 0) {
        contents.push({ role: "model", parts });
      }
    } else if (msg.role === "tool") {
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: msg.name,
              response: { result: msg.content },
            },
          },
        ],
      });
    }
  }

  // Merge consecutive turns of the same role (e.g., parallel functionResponse tool results)
  const mergedContents: Array<{
    role: string;
    parts: Array<Record<string, unknown>>;
  }> = [];
  for (const turn of contents) {
    const prev = mergedContents[mergedContents.length - 1];
    if (prev && prev.role === turn.role) {
      prev.parts.push(...turn.parts);
    } else {
      mergedContents.push({ role: turn.role, parts: [...turn.parts] });
    }
  }

  const payload: Record<string, unknown> = {
    systemInstruction: {
      parts: [{ text: request.stablePrefix.systemPrompt }],
    },
    contents: mergedContents,
  };

  if (
    typeof request.temperature === "number" ||
    typeof request.maxTokens === "number"
  ) {
    const genCfg: Record<string, unknown> = {};
    if (typeof request.temperature === "number") {
      genCfg.temperature = request.temperature;
    }
    if (typeof request.maxTokens === "number") {
      genCfg.maxOutputTokens = request.maxTokens;
    }
    payload.generationConfig = genCfg;
  }

  if (
    request.tools &&
    request.tools.length > 0 &&
    request.provider.supportsTools
  ) {
    payload.tools = [
      {
        functionDeclarations: request.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      },
    ];
  }

  return payload;
}

export class GeminiAdapter implements LLMProviderAdapter {
  async streamChat(
    request: LLMRequest,
    onEvent: (event: LLMStreamEvent) => void
  ): Promise<void> {
    const baseUrl = request.provider.baseUrl.replace(/\/+$/, "");
    const model = encodeURIComponent(request.model);
    const key = encodeURIComponent(request.provider.apiKey);
    const url = `${baseUrl}/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${key}`;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    const payload = buildGeminiPayload(request);
    let carry = "";
    let toolCounter = 0;

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line || !line.startsWith("data:")) return;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === "[DONE]") return;

      let json: Record<string, unknown>;
      try {
        json = JSON.parse(dataStr) as Record<string, unknown>;
      } catch {
        return;
      }

      if (json.error) {
        const msg =
          typeof json.error === "object" &&
          json.error !== null &&
          "message" in json.error
            ? String((json.error as { message?: unknown }).message)
            : JSON.stringify(json.error);
        throw new Error(`Gemini error: ${msg}`);
      }

      const usage = json.usageMetadata as
        | {
            promptTokenCount?: number;
            candidatesTokenCount?: number;
            cachedContentTokenCount?: number;
          }
        | undefined;
      if (usage) {
        onEvent({
          type: "usage",
          usage: {
            promptTokens: usage.promptTokenCount,
            completionTokens: usage.candidatesTokenCount,
            cacheReadTokens: usage.cachedContentTokenCount,
          },
        });
      }

      const candidates = json.candidates as
        | Array<{
            content?: {
              parts?: Array<{
                text?: string;
                thought?: boolean;
                functionCall?: {
                  name?: string;
                  args?: Record<string, unknown>;
                };
              }>;
            };
          }>
        | undefined;

      const parts = candidates?.[0]?.content?.parts;
      if (!Array.isArray(parts)) return;

      for (const part of parts) {
        if (part.thought && part.text) {
          onEvent({ type: "reasoning-delta", delta: part.text });
        } else if (part.text) {
          onEvent({ type: "text-delta", delta: part.text });
        } else if (part.functionCall?.name) {
          onEvent({
            type: "tool-call",
            toolCall: {
              id: `gem_tc_${++toolCounter}`,
              name: part.functionCall.name,
              arguments: part.functionCall.args ?? {},
            },
          });
        }
      }
    };

    await httpStreamPost(
      url,
      headers,
      JSON.stringify(payload),
      (chunk) => {
        const { lines, nextCarry } = parseSseLines(chunk, carry);
        carry = nextCarry;
        for (const line of lines) {
          processLine(line);
        }
      },
      request.signal
    );

    if (carry.trim()) {
      processLine(carry);
    }
    onEvent({ type: "done" });
  }
}
