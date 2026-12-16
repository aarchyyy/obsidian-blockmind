export type MemoryMode = "auto" | "project" | "stage" | "section";

export type MasteryStatus = "unassessed" | "learning" | "shaky" | "mastered";

export type BlockType =
  | "paragraph"
  | "list-item"
  | "heading"
  | "code"
  | "math"
  | "blockquote"
  | "callout"
  | "table";

export interface ParsedBlock {
  blockId?: string;
  type: BlockType;
  /** 0-indexed first line of the block */
  startLine: number;
  /** 0-indexed last content line of the block (before any separate ^id line) */
  endLine: number;
  /** 0-indexed line where the block widget / ^id anchor logically ends */
  anchorLine: number;
  text: string;
  cleanText: string;
  headingPath: string[];
  fingerprint: string;
  contentHash: string;
}

export interface ForkSource {
  type: "stage" | "thread";
  stageKey: string;
  stageHash: string;
  parentThreadId?: string;
  parentMessageId?: string;
  branchLabel?: string;
}

export interface ToolCallTrace {
  id: string;
  name: string;
  args: Record<string, unknown>;
  summary: string;
  rawResult?: string;
  pruned?: boolean;
}

export interface ContextProvenance {
  effectiveMode: MemoryMode;
  degradedToStage: boolean;
  stageKey: string;
  stageHash: string;
  prefixTokenEstimate: number;
  suffixTokenEstimate: number;
  totalTokenEstimate: number;
  memoryFileIncluded: boolean;
  retrievedSources: Array<{ path: string; heading?: string; score?: number }>;
  toolSources: string[];
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
}

export interface ThreadReference {
  threadId: string;
  sourcePath: string;
  blockExcerpt: string;
  messageId?: string;
  snippet: string;
}

export interface ThreadMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  createdAt: string;
  modelId?: string;
  starred?: boolean;
  quote?: string;
  references?: ThreadReference[];
  toolCalls?: ToolCallTrace[];
  provenance?: ContextProvenance;
  isMasteryCheck?: boolean;
  masteryAction?: "quiz" | "evaluate";
  suggestedMastery?: MasteryStatus;
}

export interface ThreadDocument {
  schema: "blockmind-thread/v1";
  threadId: string;
  blockId: string;
  sourcePath: string;
  projectId: string;
  headingPath: string[];
  blockType: BlockType;
  blockExcerpt: string;
  blockHash: string;
  blockFingerprint: string;
  memoryMode: MemoryMode;
  modelOverride?: string;
  mastery: MasteryStatus;
  starred: boolean;
  forkSource?: ForkSource;
  rollingSummary?: {
    upToMessageId: string;
    text: string;
    updatedAt: string;
  };
  createdAt: string;
  updatedAt: string;
  messages: ThreadMessage[];
}

export interface ResolvedBlockAnchor {
  block: ParsedBlock;
  threads: ThreadDocument[];
  recoveredByFingerprint: boolean;
  isStale: boolean;
}

export type ProviderKind = "openai-compat" | "anthropic" | "gemini";

export interface ProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  models: string[];
  supportsTools: boolean;
  supportsPromptCache: boolean;
}

export interface ModelSelection {
  providerId: string;
  model: string;
}

export interface QuickPromptPreset {
  id: string;
  label: string;
  prompt: string;
}

export type ProjectScopeMode =
  | "whole-vault"
  | "top-level-folders"
  | "custom-folders";

export interface ProjectScope {
  id: string;
  name: string;
  rootPrefix: string;
}

export type SummaryPolicy = "lazy" | "manual";

export type BlockIdVisibilityStyle = "subtle" | "visible" | "hidden";

export interface PluginSettings {
  providers: ProviderConfig[];
  chatModel: ModelSelection;
  summaryModel: ModelSelection;
  threadFolder: string;
  memoryFileName: string;
  projectScopeMode: ProjectScopeMode;
  customProjectFolders: string[];
  ignoredFolders: string[];
  defaultMemoryMode: MemoryMode;
  maxContextTokens: number;
  stageDegradeThresholdTokens: number;
  summaryPolicy: SummaryPolicy;
  maxToolRounds: number;
  hideBlockIdStyle: BlockIdVisibilityStyle;
  enableTools: boolean;
  quickPrompts: QuickPromptPreset[];
}

export const DEFAULT_PROVIDERS: ProviderConfig[] = [
  {
    id: "openai",
    name: "OpenAI",
    kind: "openai-compat",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "",
    models: ["gpt-4.1", "gpt-4.1-mini", "o4-mini"],
    supportsTools: true,
    supportsPromptCache: true,
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    kind: "openai-compat",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "",
    models: ["deepseek-chat", "deepseek-reasoner"],
    supportsTools: true,
    supportsPromptCache: true,
  },
  {
    id: "anthropic",
    name: "Anthropic Claude",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com",
    apiKey: "",
    models: ["claude-sonnet-4-5", "claude-haiku-4-5"],
    supportsTools: true,
    supportsPromptCache: true,
  },
  {
    id: "gemini",
    name: "Google Gemini",
    kind: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
    apiKey: "",
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    supportsTools: true,
    supportsPromptCache: true,
  },
  {
    id: "ollama",
    name: "Ollama (本地)",
    kind: "openai-compat",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "ollama",
    models: ["qwen2.5:14b", "llama3.1:8b"],
    supportsTools: true,
    supportsPromptCache: false,
  },
];

export const DEFAULT_QUICK_PROMPTS: QuickPromptPreset[] = [
  {
    id: "explain",
    label: "通俗讲透",
    prompt:
      "请结合项目上下文，用通俗直白、由浅入深的语言讲透这一段的核心原理与直觉，必要时举一个小例子。",
  },
  {
    id: "verify",
    label: "核对细节",
    prompt:
      "请结合项目已有材料，逐步核对这一段里的公式、参数、代码逻辑或实现细节是否严密。",
  },
  {
    id: "mechanism",
    label: "底层机制",
    prompt: "请深入拆解这一段背后的底层机制、设计权衡与潜在边界条件。",
  },
];

export const DEFAULT_SETTINGS: PluginSettings = {
  providers: DEFAULT_PROVIDERS,
  chatModel: {
    providerId: "deepseek",
    model: "deepseek-chat",
  },
  summaryModel: {
    providerId: "deepseek",
    model: "deepseek-chat",
  },
  threadFolder: "_ai_threads",
  memoryFileName: "_ai_memory.md",
  projectScopeMode: "whole-vault",
  customProjectFolders: [],
  ignoredFolders: [".trash", "templates"],
  defaultMemoryMode: "auto",
  maxContextTokens: 28000,
  stageDegradeThresholdTokens: 12000,
  summaryPolicy: "lazy",
  maxToolRounds: 4,
  hideBlockIdStyle: "subtle",
  enableTools: true,
  quickPrompts: DEFAULT_QUICK_PROMPTS,
};
