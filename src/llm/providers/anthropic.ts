import { httpStreamPost, parseSseLines } from "../transport";
import type {
  LLMProviderAdapter,
  LLMRequest,
  LLMStreamEvent,
  LLMToolCallRequest,
} from "./types";

/**
 * Builds the Anthropic Messages API payload with `cache_control: { type: 'ephemeral' }`
 * placed on the stage prefix block (and last tool) so every block in the same stage hits cache.
 */
export function buildAnthropicPayload(
  request: LLMRequest
): Record<string, unknown> {
  const systemBlocks: Array<Record<string, unknown>> = [
    { type: "text", text: request.stablePrefix.systemPrompt },
  ];

  if (request.stablePrefix.stageContextBlock.trim()) {
    const stageBlock: Record<string, unknown> = {
      type: "text",
      text: request.stablePrefix.stageContextBlock,
    };
    if (request.provider.supportsPromptCache) {
      stageBlock.cache_control = { type: "ephemeral" };
    }
    systemBlocks.push(stageBlock);
  }

  const rawTurns: Array<{ role: "user" | "assistant"; content: unknown[] }> = [];

  for (const msg of request.messages) {
    if (msg.role === "user") {
      rawTurns.push({
        role: "user",
        content: [{ type: "text", text: msg.content || " " }],
      });
    } else if (msg.role === "assistant") {
      const blocks: unknown[] = [];
      if (msg.providerBlocks && msg.providerBlocks.length > 0) {
        blocks.push(...msg.providerBlocks);
      } else if (msg.content) {
        blocks.push({ type: "text", text: msg.content });
      }
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: tc.arguments,
          });
        }
      }
      if (blocks.length > 0) {
        rawTurns.push({ role: "assistant", content: blocks });
      }
    } else if (msg.role === "tool") {
      rawTurns.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: msg.toolCallId,
            content: msg.content || "(empty)",
          },
        ],
      });
    }
  }

  // Merge consecutive messages of the same role per Anthropic API requirement
  const mergedMessages: Array<{
    role: "user" | "assistant";
    content: Array<Record<string, unknown>>;
  }> = [];
  for (const turn of rawTurns) {
    const last = mergedMessages[mergedMessages.length - 1];
    const items = turn.content as Array<Record<string, unknown>>;
    if (last && last.role === turn.role) {
      last.content.push(...items);
    } else {
      mergedMessages.push({ role: turn.role, content: [...items] });
    }
  }

  // Add incremental history/tool-result cache breakpoint just before the final user message
  if (request.provider.supportsPromptCache && mergedMessages.length >= 3) {
    const preLast = mergedMessages[mergedMessages.length - 2];
    const lastBlock = preLast?.content?.[preLast.content.length - 1];
    if (lastBlock && typeof lastBlock === "object") {
      lastBlock.cache_control = { type: "ephemeral" };
    }
  }

  const payload: Record<string, unknown> = {
    model: request.model,
    max_tokens: request.maxTokens ?? 4096,
    stream: true,
    system: systemBlocks,
    messages: mergedMessages,
  };

  if (typeof request.temperature === "number") {
    payload.temperature = request.temperature;
  }

  if (
    request.tools &&
    request.tools.length > 0 &&
    request.provider.supportsTools
  ) {
    payload.tools = request.tools.map((t, idx) => {
      const toolDef: Record<string, unknown> = {
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      };
      if (
        request.provider.supportsPromptCache &&
        idx === request.tools!.length - 1
      ) {
        toolDef.cache_control = { type: "ephemeral" };
      }
      return toolDef;
    });
    if (request.toolChoice === "none") {
      payload.tool_choice = { type: "none" };
    }
  }

  return payload;
}

export function normalizeAnthropicBaseUrl(rawBaseUrl: string): string {
  return rawBaseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1\/messages$/i, "")
    .replace(/\/v1$/i, "");
}

export class AnthropicAdapter implements LLMProviderAdapter {
  async streamChat(
    request: LLMRequest,
    onEvent: (event: LLMStreamEvent) => void
  ): Promise<void> {
    const baseUrl = normalizeAnthropicBaseUrl(request.provider.baseUrl);
    const url = `${baseUrl}/v1/messages`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "x-api-key": request.provider.apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    };

    const payload = buildAnthropicPayload(request);
    let carry = "";
    let currentEvent = "";
    let emittedDone = false;

    const activeToolBlocks = new Map<
      number,
      { id: string; name: string; inputBuffer: string }
    >();

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) {
        currentEvent = "";
        return;
      }
      if (line.startsWith("event:")) {
        currentEvent = line.slice(6).trim();
        return;
      }
      if (!line.startsWith("data:")) return;
      const dataStr = line.slice(5).trim();
      if (!dataStr) return;

      let json: Record<string, unknown>;
      try {
        json = JSON.parse(dataStr) as Record<string, unknown>;
      } catch {
        return;
      }

      const evType = String(json.type || currentEvent);

      if (evType === "error") {
        const msg =
          typeof json.error === "object" &&
          json.error !== null &&
          "message" in json.error
            ? String((json.error as { message?: unknown }).message)
            : JSON.stringify(json.error);
        throw new Error(`Anthropic error: ${msg}`);
      }

      if (evType === "message_start") {
        const msgObj = json.message as
          | {
              usage?: {
                input_tokens?: number;
                output_tokens?: number;
                cache_read_input_tokens?: number;
                cache_creation_input_tokens?: number;
              };
            }
          | undefined;
        if (msgObj?.usage) {
          const inputTok = msgObj.usage.input_tokens ?? 0;
          const cacheReadTok = msgObj.usage.cache_read_input_tokens ?? 0;
          const cacheCreateTok = msgObj.usage.cache_creation_input_tokens ?? 0;
          const totalPromptTokens = inputTok + cacheReadTok + cacheCreateTok;
          onEvent({
            type: "usage",
            usage: {
              promptTokens: totalPromptTokens || undefined,
              completionTokens: msgObj.usage.output_tokens,
              cacheReadTokens: msgObj.usage.cache_read_input_tokens,
              cacheCreationTokens: msgObj.usage.cache_creation_input_tokens,
            },
          });
        }
        return;
      }

      if (evType === "content_block_start") {
        const index = Number(json.index ?? 0);
        const cb = json.content_block as
          | { type?: string; id?: string; name?: string }
          | undefined;
        if (cb?.type === "tool_use") {
          activeToolBlocks.set(index, {
            id: cb.id || `tc_${index}`,
            name: cb.name || "",
            inputBuffer: "",
          });
        }
        return;
      }

      if (evType === "content_block_delta") {
        const index = Number(json.index ?? 0);
        const delta = json.delta as
          | {
              type?: string;
              text?: string;
              thinking?: string;
              partial_json?: string;
            }
          | undefined;
        if (!delta) return;

        if (delta.type === "text_delta" && delta.text) {
          onEvent({ type: "text-delta", delta: delta.text });
        } else if (delta.type === "thinking_delta" && delta.thinking) {
          onEvent({ type: "reasoning-delta", delta: delta.thinking });
        } else if (
          delta.type === "input_json_delta" &&
          delta.partial_json !== undefined
        ) {
          const active = activeToolBlocks.get(index);
          if (active) {
            active.inputBuffer += delta.partial_json;
          }
        }
        return;
      }

      if (evType === "content_block_stop") {
        const index = Number(json.index ?? 0);
        const active = activeToolBlocks.get(index);
        if (active) {
          activeToolBlocks.delete(index);
          let parsed: Record<string, unknown> = {};
          if (active.inputBuffer.trim()) {
            try {
              parsed = JSON.parse(active.inputBuffer) as Record<string, unknown>;
            } catch {
              parsed = { raw: active.inputBuffer };
            }
          }
          const tc: LLMToolCallRequest = {
            id: active.id,
            name: active.name,
            arguments: parsed,
          };
          onEvent({ type: "tool-call", toolCall: tc });
        }
        return;
      }

      if (evType === "message_delta") {
        const usage = json.usage as { output_tokens?: number } | undefined;
        if (usage) {
          onEvent({
            type: "usage",
            usage: { completionTokens: usage.output_tokens },
          });
        }
        return;
      }

      if (evType === "message_stop" && !emittedDone) {
        emittedDone = true;
        onEvent({ type: "done" });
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
    if (!emittedDone) {
      emittedDone = true;
      onEvent({ type: "done" });
    }
  }
}
