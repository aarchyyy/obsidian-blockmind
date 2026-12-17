import type { ProviderConfig } from "../../types/models";

export interface LLMToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LLMToolCallRequest {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  thoughtSignature?: string;
}

export interface LLMUsage {
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export type LLMStreamEvent =
  | { type: "text-delta"; delta: string }
  | { type: "reasoning-delta"; delta: string }
  | { type: "tool-call"; toolCall: LLMToolCallRequest }
  | { type: "usage"; usage: LLMUsage }
  | { type: "done" };

export type LLMLoopMessage =
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string;
      toolCalls?: LLMToolCallRequest[];
      reasoningContent?: string;
      providerBlocks?: unknown[];
    }
  | {
      role: "tool";
      toolCallId: string;
      name: string;
      content: string;
    };

export interface LLMRequest {
  provider: ProviderConfig;
  model: string;
  stablePrefix: {
    systemPrompt: string;
    stageContextBlock: string;
  };
  messages: LLMLoopMessage[];
  tools?: LLMToolDefinition[];
  toolChoice?: "auto" | "none";
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface LLMProviderAdapter {
  streamChat(
    request: LLMRequest,
    onEvent: (event: LLMStreamEvent) => void
  ): Promise<void>;
}
