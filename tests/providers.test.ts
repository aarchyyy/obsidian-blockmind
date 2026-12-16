import { afterEach, describe, expect, it, vi } from "vitest";
import { parseMarkdownBlocks } from "../src/anchor/blockParser";
import {
  ChatOrchestrator,
  parseMasterySuggestion,
} from "../src/llm/orchestrator";
import {
  AnthropicAdapter,
  buildAnthropicPayload,
} from "../src/llm/providers/anthropic";
import { GeminiAdapter, buildGeminiPayload } from "../src/llm/providers/gemini";
import {
  OpenAICompatAdapter,
  buildOpenAIMessages,
  normalizeOpenAIBaseUrl,
} from "../src/llm/providers/openaiCompat";
import type { LLMStreamEvent } from "../src/llm/providers/types";
import { ContextAssembler } from "../src/memory/contextAssembler";
import { SummaryCacheStore } from "../src/memory/summaryCache";
import { SummaryService } from "../src/memory/summaryService";
import { BM25Index } from "../src/retrieval/bm25Index";
import { DEFAULT_SETTINGS, ProviderConfig } from "../src/types/models";
import { MockApp } from "./mocks/obsidian";

function createSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("LLM Providers & ChatOrchestrator", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("parses OpenAI/DeepSeek SSE reasoning, text, tool calls, and cached token telemetry", async () => {
    const provider: ProviderConfig = {
      id: "deepseek",
      name: "DeepSeek",
      kind: "openai-compat",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "test-key",
      models: ["deepseek-reasoner"],
      supportsTools: true,
      supportsPromptCache: true,
    };

    const msgs = buildOpenAIMessages({
      provider,
      model: "deepseek-reasoner",
      stablePrefix: {
        systemPrompt: "SYS",
        stageContextBlock: "STAGE_CTX",
      },
      messages: [{ role: "user", content: "Q" }],
    });
    expect(msgs[0]).toEqual({ role: "system", content: "SYS" });
    expect(msgs[1]).toEqual({ role: "user", content: "STAGE_CTX" });

    globalThis.fetch = vi.fn().mockResolvedValue(
      createSseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"先分析"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"答案"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"search_project_notes","arguments":"{\\"que"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ry\\":\\"LDS\\"}"}}]}}]}\n\n',
        'data: {"usage":{"prompt_tokens":1000,"completion_tokens":50,"prompt_cache_hit_tokens":850},"choices":[]}\n\n',
        "data: [DONE]\n\n",
      ])
    );

    const adapter = new OpenAICompatAdapter();
    const events: LLMStreamEvent[] = [];
    await adapter.streamChat(
      {
        provider,
        model: "deepseek-reasoner",
        stablePrefix: { systemPrompt: "SYS", stageContextBlock: "STAGE" },
        messages: [{ role: "user", content: "Q" }],
      },
      (ev) => events.push(ev)
    );

    expect(events).toContainEqual({ type: "reasoning-delta", delta: "先分析" });
    expect(events).toContainEqual({ type: "text-delta", delta: "答案" });
    expect(events).toContainEqual({
      type: "tool-call",
      toolCall: {
        id: "call_1",
        name: "search_project_notes",
        arguments: { query: "LDS" },
      },
    });
    expect(events).toContainEqual({
      type: "usage",
      usage: {
        promptTokens: 1000,
        completionTokens: 50,
        cacheReadTokens: 850,
      },
    });
  });

  it("places Anthropic ephemeral cache_control on stage block & tools and parses SSE", async () => {
    const provider: ProviderConfig = {
      id: "anthropic",
      name: "Anthropic",
      kind: "anthropic",
      baseUrl: "https://api.anthropic.com",
      apiKey: "ant-key",
      models: ["claude-sonnet-4-5"],
      supportsTools: true,
      supportsPromptCache: true,
    };

    const payload = buildAnthropicPayload({
      provider,
      model: "claude-sonnet-4-5",
      stablePrefix: { systemPrompt: "SYS", stageContextBlock: "STAGE_BASE" },
      messages: [{ role: "user", content: "Explain" }],
      tools: [
        {
          name: "search_project_notes",
          description: "search",
          parameters: { type: "object" },
        },
      ],
    });

    const sysBlocks = payload.system as Array<Record<string, unknown>>;
    expect(sysBlocks[1].cache_control).toEqual({ type: "ephemeral" });
    const toolDefs = payload.tools as Array<Record<string, unknown>>;
    expect(toolDefs[0].cache_control).toEqual({ type: "ephemeral" });

    globalThis.fetch = vi.fn().mockResolvedValue(
      createSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":200,"cache_read_input_tokens":1800,"cache_creation_input_tokens":0}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude 回复"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"list_project_files"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"folder\\":\\"P1\\"}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
    );

    const adapter = new AnthropicAdapter();
    const events: LLMStreamEvent[] = [];
    await adapter.streamChat(
      {
        provider,
        model: "claude-sonnet-4-5",
        stablePrefix: { systemPrompt: "SYS", stageContextBlock: "STAGE_BASE" },
        messages: [{ role: "user", content: "Explain" }],
      },
      (ev) => events.push(ev)
    );

    expect(events).toContainEqual({
      type: "text-delta",
      delta: "Claude 回复",
    });
    expect(events).toContainEqual({
      type: "tool-call",
      toolCall: {
        id: "tu_1",
        name: "list_project_files",
        arguments: { folder: "P1" },
      },
    });
    expect(events).toContainEqual({
      type: "usage",
      usage: {
        promptTokens: 2000,
        completionTokens: undefined,
        cacheReadTokens: 1800,
        cacheCreationTokens: 0,
      },
    });
  });

  it("parses Gemini SSE functionCall, thought, and cachedContentTokenCount", async () => {
    const provider: ProviderConfig = {
      id: "gemini",
      name: "Gemini",
      kind: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "gem-key",
      models: ["gemini-2.5-pro"],
      supportsTools: true,
      supportsPromptCache: true,
    };

    globalThis.fetch = vi.fn().mockResolvedValue(
      createSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"思考中"},{"text":"结论如下"},{"functionCall":{"name":"read_note_section","args":{"path":"a.md"}}}]}}],"usageMetadata":{"promptTokenCount":900,"candidatesTokenCount":40,"cachedContentTokenCount":700}}\n\n',
      ])
    );

    const adapter = new GeminiAdapter();
    const events: LLMStreamEvent[] = [];
    await adapter.streamChat(
      {
        provider,
        model: "gemini-2.5-pro",
        stablePrefix: { systemPrompt: "SYS", stageContextBlock: "STAGE" },
        messages: [{ role: "user", content: "Go" }],
      },
      (ev) => events.push(ev)
    );

    expect(events).toContainEqual({ type: "reasoning-delta", delta: "思考中" });
    expect(events).toContainEqual({ type: "text-delta", delta: "结论如下" });
    expect(events).toContainEqual({
      type: "tool-call",
      toolCall: {
        id: "gem_tc_1",
        name: "read_note_section",
        arguments: { path: "a.md" },
      },
    });
    expect(events).toContainEqual({
      type: "usage",
      usage: {
        promptTokens: 900,
        completionTokens: 40,
        cacheReadTokens: 700,
      },
    });
  });

  it("enforces bounded tool loop and extracts mastery evaluation tag cleanly", async () => {
    const app = new MockApp();
    const docPath = "notes/main.md";
    const docContent = "# 主题\n- 核心段落内容\n";
    app.vault.seedFile(docPath, docContent);
    app.vault.seedFile("notes/ref.md", "# 参考\n这里是关键参数 42。");

    const bm25 = new BM25Index();
    bm25.indexDocument(docPath, "vault", docContent);
    bm25.indexDocument("notes/ref.md", "vault", "# 参考\n这里是关键参数 42。");

    const testSettings = {
      ...DEFAULT_SETTINGS,
      summaryPolicy: "manual" as const,
      maxToolRounds: 2,
      providers: DEFAULT_SETTINGS.providers.map((p) =>
        p.id === "deepseek" ? { ...p, apiKey: "sk-test" } : { ...p }
      ),
    };
    const cache = new SummaryCacheStore(app as never, ".obsidian/plugins/bm");
    const summaryService = new SummaryService(
      app as never,
      cache,
      () => testSettings,
      async () => ""
    );
    const assembler = new ContextAssembler(
      app as never,
      bm25,
      summaryService,
      () => testSettings
    );
    const orchestrator = new ChatOrchestrator(
      app as never,
      assembler,
      bm25,
      cache,
      () => testSettings
    );

    let callNum = 0;
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      callNum++;
      if (callNum === 1) {
        return createSseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_1","function":{"name":"read_note_section","arguments":"{\\"path\\":\\"notes/ref.md\\"}"}}]}}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
      return createSseResponse([
        'data: {"choices":[{"delta":{"content":"回答完全正确，掌握了关键参数 42。\\n<!-- mastery: mastered -->"}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    });

    const blocks = parseMarkdownBlocks(docContent);
    const result = await orchestrator.runTurn({
      sourcePath: docPath,
      sourceContent: docContent,
      allBlocks: blocks,
      targetBlock: blocks[1],
      userQuestion: "关键参数是 42",
      masteryAction: "evaluate",
    });

    expect(callNum).toBe(2);
    expect(result.toolCalls).toHaveLength(1);
    expect(result.provenance.toolSources).toContain("notes/ref.md");
    expect(result.suggestedMastery).toBe("mastered");
    expect(result.content).toBe("回答完全正确，掌握了关键参数 42。");

    const parsed = parseMasterySuggestion("还需要多看两遍\n<!-- mastery: shaky -->");
    expect(parsed.suggestedMastery).toBe("shaky");
    expect(parsed.cleanedText).toBe("还需要多看两遍");
  });

  it("caps infinite tool loops at maxToolRounds and respects AbortSignal", async () => {
    const app = new MockApp();
    const docPath = "notes/loop.md";
    const docContent = "# 主题\n- 段落\n";
    app.vault.seedFile(docPath, docContent);

    const bm25 = new BM25Index();
    bm25.indexDocument(docPath, "vault", docContent);
    const testSettings = {
      ...DEFAULT_SETTINGS,
      summaryPolicy: "manual" as const,
      maxToolRounds: 2,
      providers: DEFAULT_SETTINGS.providers.map((p) =>
        p.id === "deepseek" ? { ...p, apiKey: "sk-test" } : { ...p }
      ),
    };
    const cache = new SummaryCacheStore(app as never, ".obsidian/plugins/bm");
    const summaryService = new SummaryService(
      app as never,
      cache,
      () => testSettings,
      async () => ""
    );
    const assembler = new ContextAssembler(
      app as never,
      bm25,
      summaryService,
      () => testSettings
    );
    const orchestrator = new ChatOrchestrator(
      app as never,
      assembler,
      bm25,
      cache,
      () => testSettings
    );

    let toolLoops = 0;
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      toolLoops++;
      if (toolLoops <= 2) {
        return createSseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_loop","function":{"name":"list_project_files","arguments":"{}"}}]}}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
      return createSseResponse([
        'data: {"choices":[{"delta":{"content":"最终汇总完成。"}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    });

    const blocks = parseMarkdownBlocks(docContent);
    const res = await orchestrator.runTurn({
      sourcePath: docPath,
      sourceContent: docContent,
      allBlocks: blocks,
      targetBlock: blocks[1],
      userQuestion: "测试工具循环上限",
    });

    // maxToolRounds=2 => 2 tool rounds + 1 final no-tool round = 3 total calls
    expect(toolLoops).toBe(3);
    expect(res.toolCalls).toHaveLength(2);
    expect(res.content).toBe("最终汇总完成。");

    const controller = new AbortController();
    controller.abort();
    await expect(
      orchestrator.runTurn({
        sourcePath: docPath,
        sourceContent: docContent,
        allBlocks: blocks,
        targetBlock: blocks[1],
        userQuestion: "abort test",
        signal: controller.signal,
      })
    ).rejects.toThrow(/Aborted/i);
  });

  it("normalizes pasted OpenAI Base URL, degrades unsupported tools on 400, and merges parallel Gemini tool turns", async () => {
    expect(
      normalizeOpenAIBaseUrl("https://api.deepseek.com/v1/chat/completions/")
    ).toBe("https://api.deepseek.com/v1");

    const provider: ProviderConfig = {
      id: "deepseek",
      name: "DeepSeek",
      kind: "openai-compat",
      baseUrl: "https://api.deepseek.com/v1/chat/completions",
      apiKey: "sk-test",
      models: ["deepseek-reasoner"],
      supportsTools: true,
      supportsPromptCache: true,
    };

    let attempt = 0;
    const seenBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn().mockImplementation(async (_url, init) => {
      attempt++;
      seenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (attempt === 1) {
        return new Response("deepseek-reasoner does not support Function Calling tools", {
          status: 400,
        });
      }
      return createSseResponse([
        'data: {"choices":[{"delta":{"content":"降级成功"}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    });

    const adapter = new OpenAICompatAdapter();
    const events: LLMStreamEvent[] = [];
    await adapter.streamChat(
      {
        provider,
        model: "deepseek-reasoner",
        stablePrefix: { systemPrompt: "SYS", stageContextBlock: "STAGE" },
        messages: [{ role: "user", content: "Q" }],
        tools: [
          {
            name: "list_project_files",
            description: "list",
            parameters: { type: "object" },
          },
        ],
      },
      (ev) => events.push(ev)
    );

    expect(attempt).toBe(2);
    expect(seenBodies[0].tools).toBeDefined();
    expect(seenBodies[1].tools).toBeUndefined();
    expect(events).toContainEqual({ type: "text-delta", delta: "降级成功" });

    // Parallel tool responses in Gemini must merge into one single "user" turn
    const gemPayload = buildGeminiPayload({
      provider: { ...provider, kind: "gemini" },
      model: "gemini-2.5-pro",
      stablePrefix: { systemPrompt: "SYS", stageContextBlock: "" },
      messages: [
        { role: "user", content: "Check both files" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "1", name: "read_note_section", arguments: { path: "a.md" } },
            { id: "2", name: "read_note_section", arguments: { path: "b.md" } },
          ],
        },
        { role: "tool", toolCallId: "1", name: "read_note_section", content: "A" },
        { role: "tool", toolCallId: "2", name: "read_note_section", content: "B" },
      ],
    });
    const gemContents = gemPayload.contents as Array<{
      role: string;
      parts: unknown[];
    }>;
    expect(gemContents).toHaveLength(3);
    expect(gemContents[2].role).toBe("user");
    expect(gemContents[2].parts).toHaveLength(2);
  });
});
