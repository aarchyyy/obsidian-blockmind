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

export function isOpenAIReasoningModel(model: string): boolean {
  return /^(?:o[1-9]|gpt-5)/i.test(model.trim());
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
      if (msg.reasoningContent) {
        payload.reasoning_content = msg.reasoningContent;
      }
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

    const isReasoningModel = isOpenAIReasoningModel(request.model);
    if (typeof request.temperature === "number" && !isReasoningModel) {
      basePayload.temperature = request.temperature;
    }
    if (typeof request.maxTokens === "number") {
      if (isReasoningModel) {
        basePayload.max_completion_tokens = request.maxTokens;
      } else {
        basePayload.max_tokens = request.maxTokens;
      }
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
      if (request.toolChoice) {
        basePayload.tool_choice = request.toolChoice;
      }
    }

    const runRequest = async (
      includeStreamOptions: boolean,
      includeTools: boolean
    ) => {
      const requestBody: Record<string, unknown> = { ...basePayload };
      if (!includeTools) {
        delete requestBody.tools;
        delete requestBody.tool_choice;
      }
      const payload = includeStreamOptions
        ? { ...requestBody, stream_options: { include_usage: true } }
        : requestBody;

      let carry = "";
      let rawFull = "";
      let sawSseData = false;
      let emittedDone = false;
      const pendingTools = new Map<number, PendingToolCall>();
      const idToSlot = new Map<string, number>();
      let nextAnonSlot = 0;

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
        sawSseData = true;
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
                reasoning?: string | null;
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

        const reasoningText = delta.reasoning_content ?? delta.reasoning;
        if (reasoningText) {
          onEvent({
            type: "reasoning-delta",
            delta: reasoningText,
          });
        }
        if (delta.content) {
          onEvent({ type: "text-delta", delta: delta.content });
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tcDelta of delta.tool_calls) {
            let idx: number;
            if (typeof tcDelta.index === "number") {
              idx = tcDelta.index;
              nextAnonSlot = Math.max(nextAnonSlot, idx + 1);
            } else if (tcDelta.id && idToSlot.has(tcDelta.id)) {
              idx = idToSlot.get(tcDelta.id)!;
            } else {
              while (pendingTools.has(nextAnonSlot)) {
                nextAnonSlot++;
              }
              idx = nextAnonSlot++;
              if (tcDelta.id) {
                idToSlot.set(tcDelta.id, idx);
              }
            }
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
          if (!sawSseData) {
            rawFull += chunk;
          }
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
      // Fallback for proxies/endpoints returning a non-streaming JSON object
      if (!sawSseData && rawFull.trim().startsWith("{")) {
        try {
          const json = JSON.parse(rawFull) as {
            error?: { message?: unknown } | string;
            usage?: {
              prompt_tokens?: number;
              completion_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: number };
              prompt_cache_hit_tokens?: number;
            };
            choices?: Array<{
              message?: {
                content?: string | null;
                reasoning_content?: string | null;
                reasoning?: string | null;
                tool_calls?: Array<{
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>;
          };
          if (json.error) {
            const errMsg =
              typeof json.error === "object" && "message" in json.error
                ? String(json.error.message)
                : JSON.stringify(json.error);
            throw new Error(`Provider error: ${errMsg}`);
          }
          if (json.usage) {
            onEvent({
              type: "usage",
              usage: {
                promptTokens: json.usage.prompt_tokens,
                completionTokens: json.usage.completion_tokens,
                cacheReadTokens:
                  json.usage.prompt_tokens_details?.cached_tokens ??
                  json.usage.prompt_cache_hit_tokens,
              },
            });
          }
          const msg = json.choices?.[0]?.message;
          const rText = msg?.reasoning_content ?? msg?.reasoning;
          if (rText) onEvent({ type: "reasoning-delta", delta: rText });
          if (msg?.content) onEvent({ type: "text-delta", delta: msg.content });
          if (Array.isArray(msg?.tool_calls)) {
            msg.tool_calls.forEach((tc, i) => {
              if (!tc.function?.name) return;
              pendingTools.set(i, {
                id: tc.id || `tc_${i}`,
                name: tc.function.name,
                argsBuffer: tc.function.arguments || "",
              });
            });
          }
        } catch (parseErr) {
          if (
            parseErr instanceof Error &&
            parseErr.message.startsWith("Provider error:")
          ) {
            throw parseErr;
          }
        }
      }
      flushToolsAndDone();
    };

    let includeStreamOptions = true;
    let includeTools = Boolean(basePayload.tools);
    const hasToolHistory = request.messages.some(
      (m) =>
        m.role === "tool" ||
        (m.role === "assistant" && Boolean(m.toolCalls?.length))
    );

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
            !hasToolHistory &&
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
