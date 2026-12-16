import { HttpStatusError, httpStreamPost, parseSseLines } from "../transport";
import type {
  LLMProviderAdapter,
  LLMRequest,
  LLMStreamEvent,
  LLMToolCallRequest,
} from "./types";

interface PendingToolCall {
  id: string;
  name: string;
  argsBuffer: string;
}

/**
 * Builds deterministic OpenAI-compatible messages with the frozen Stage Prefix at positions 0..2
 * so prompt prefix caches hit across all blocks within the same stage.
 */
export function buildOpenAIMessages(
  request: LLMRequest
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [
    { role: "system", content: request.stablePrefix.systemPrompt },
  ];

  if (request.stablePrefix.stageContextBlock.trim()) {
    out.push({
      role: "user",
      content: request.stablePrefix.stageContextBlock,
    });
    out.push({
      role: "assistant",
      content: "明白，我已载入当前项目记忆与阶段上下文。请针对具体段落提问。",
    });
  }

  for (const msg of request.messages) {
    if (msg.role === "user") {
      out.push({ role: "user", content: msg.content });
    } else if (msg.role === "assistant") {
      const payload: Record<string, unknown> = {
        role: "assistant",
        content: msg.content || (msg.toolCalls?.length ? null : ""),
      };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        payload.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        }));
      }
      out.push(payload);
    } else if (msg.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId,
        content: msg.content,
      });
    }
  }

  return out;
}

export function normalizeOpenAIBaseUrl(rawBaseUrl: string): string {
  return rawBaseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/i, "");
}

export class OpenAICompatAdapter implements LLMProviderAdapter {
  async streamChat(
    request: LLMRequest,
    onEvent: (event: LLMStreamEvent) => void
  ): Promise<void> {
    const baseUrl = normalizeOpenAIBaseUrl(request.provider.baseUrl);
    const url = `${baseUrl}/chat/completions`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (request.provider.apiKey) {
      headers.Authorization = `Bearer ${request.provider.apiKey}`;
    }

    const basePayload: Record<string, unknown> = {
      model: request.model,
      messages: buildOpenAIMessages(request),
      stream: true,
    };

    if (typeof request.temperature === "number") {
      basePayload.temperature = request.temperature;
    }
    if (typeof request.maxTokens === "number") {
      basePayload.max_tokens = request.maxTokens;
    }
    if (
      request.tools &&
      request.tools.length > 0 &&
      request.provider.supportsTools
    ) {
      basePayload.tools = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    const runRequest = async (
      includeStreamOptions: boolean,
      includeTools: boolean
    ) => {
      const requestBody: Record<string, unknown> = { ...basePayload };
      if (!includeTools) {
        delete requestBody.tools;
      }
      const payload = includeStreamOptions
        ? { ...requestBody, stream_options: { include_usage: true } }
        : requestBody;

      let carry = "";
      let emittedDone = false;
      const pendingTools = new Map<number, PendingToolCall>();

      const flushToolsAndDone = () => {
        if (emittedDone) return;
        emittedDone = true;
        const indices = Array.from(pendingTools.keys()).sort((a, b) => a - b);
        for (const idx of indices) {
          const entry = pendingTools.get(idx);
          if (!entry || !entry.name) continue;
          let parsedArgs: Record<string, unknown> = {};
          if (entry.argsBuffer.trim()) {
            try {
              parsedArgs = JSON.parse(entry.argsBuffer) as Record<
                string,
                unknown
              >;
            } catch {
              parsedArgs = { raw: entry.argsBuffer };
            }
          }
          const tc: LLMToolCallRequest = {
            id: entry.id || `tc_${idx}`,
            name: entry.name,
            arguments: parsedArgs,
          };
          onEvent({ type: "tool-call", toolCall: tc });
        }
        onEvent({ type: "done" });
      };

      const processLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line || line.startsWith(":")) return;
        if (!line.startsWith("data:")) return;
        const dataStr = line.slice(5).trim();
        if (!dataStr) return;
        if (dataStr === "[DONE]") {
          flushToolsAndDone();
          return;
        }

        let json: Record<string, unknown>;
        try {
          json = JSON.parse(dataStr) as Record<string, unknown>;
        } catch {
          return;
        }

        if (json.error) {
          const errMsg =
            typeof json.error === "object" &&
            json.error !== null &&
            "message" in json.error
              ? String((json.error as { message?: unknown }).message)
              : JSON.stringify(json.error);
          throw new Error(`Provider error: ${errMsg}`);
        }

        const usage = json.usage as
          | {
              prompt_tokens?: number;
              completion_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: number };
              prompt_cache_hit_tokens?: number;
            }
          | undefined;
        if (usage) {
          onEvent({
            type: "usage",
            usage: {
              promptTokens: usage.prompt_tokens,
              completionTokens: usage.completion_tokens,
              cacheReadTokens:
                usage.prompt_tokens_details?.cached_tokens ??
                usage.prompt_cache_hit_tokens,
            },
          });
        }

        const choices = json.choices as
          | Array<{
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>
          | undefined;

        const delta = choices?.[0]?.delta;
        if (!delta) return;

        if (delta.reasoning_content) {
          onEvent({
            type: "reasoning-delta",
            delta: delta.reasoning_content,
          });
        }
        if (delta.content) {
          onEvent({ type: "text-delta", delta: delta.content });
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tcDelta of delta.tool_calls) {
            const idx = tcDelta.index ?? 0;
            let entry = pendingTools.get(idx);
            if (!entry) {
              entry = {
                id: tcDelta.id || `tc_${idx}`,
                name: "",
                argsBuffer: "",
              };
              pendingTools.set(idx, entry);
            }
            if (tcDelta.id) entry.id = tcDelta.id;
            if (tcDelta.function?.name) entry.name += tcDelta.function.name;
            if (tcDelta.function?.arguments) {
              entry.argsBuffer += tcDelta.function.arguments;
            }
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
      flushToolsAndDone();
    };

    let includeStreamOptions = true;
    let includeTools = Boolean(basePayload.tools);

    while (true) {
      try {
        await runRequest(includeStreamOptions, includeTools);
        return;
      } catch (err) {
        if (err instanceof HttpStatusError && err.status === 400) {
          if (includeStreamOptions && /stream_options/i.test(err.bodyText)) {
            includeStreamOptions = false;
            continue;
          }
          if (
            includeTools &&
            /(tool|function|reasoning)/i.test(err.bodyText)
          ) {
            includeTools = false;
            continue;
          }
        }
        throw err;
      }
    }
  }
}
