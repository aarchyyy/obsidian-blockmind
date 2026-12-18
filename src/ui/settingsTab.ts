import { App, Notice, PluginSettingTab, Setting, requestUrl } from "obsidian";
import { ThreadManager } from "../core/threadManager";
import { DistillService } from "../knowledge/distillService";
import {
  EmbeddingFallbackPost,
  testEmbeddingConnection,
} from "../knowledge/embeddingClient";
import { KnowledgeStore } from "../knowledge/knowledgeStore";
import {
  TEACHING_STYLE_LABELS,
  getProjectProfilePath,
  readProjectLearningProfile,
  saveProjectProfileOverride,
} from "../knowledge/profileResolver";
import { testProviderConnection } from "../llm/providers";
import { resolveProjectForPath } from "../memory/projectResolver";
import { SummaryCacheStore } from "../memory/summaryCache";
import { SummaryService } from "../memory/summaryService";
import type {
  BlockIdVisibilityStyle,
  MemoryMode,
  PluginSettings,
  ProjectScopeMode,
  ProviderConfig,
  ProviderKind,
  SummaryPolicy,
  TeachingStylePreset,
} from "../types/models";
import { ProjectProfileEditModal } from "./modals";

export interface BlockMindPluginHost {
  settings: PluginSettings;
  summaryCache: SummaryCacheStore;
  summaryService: SummaryService;
  knowledgeStore: KnowledgeStore;
  distillService: DistillService;
  threadManager: ThreadManager;
  saveSettings(): Promise<void>;
  rebuildProjectIndex(): Promise<void>;
  reloadSidecarsAndIndex(): Promise<void>;
  activateSidebarView(): Promise<void>;
  embedQuery(
    text: string,
    profile: PluginSettings["learningProfile"],
    signal?: AbortSignal
  ): Promise<Float32Array | null>;
}

/**
 * Plugin settings tab covering Providers & dual-model assignment, Project boundaries,
 * Memory budgets, Quick Prompts, Block ID styling, and Summary cache controls.
 */
export class BlockMindSettingTab extends PluginSettingTab {
  private summaryAbort: AbortController | null = null;
  private modelSectionEl: HTMLElement | null = null;
  private isBackfilling = false;
  private isRebuildingBm25 = false;
  private clearConfirmUntil = 0;

  constructor(
    app: App,
    plugin: BlockMindPluginHost & import("obsidian").Plugin
  ) {
    super(app, plugin);
    this.host = plugin;
  }

  private host: BlockMindPluginHost;

  hide(): void {
    this.summaryAbort?.abort();
    this.summaryAbort = null;
    this.clearConfirmUntil = 0;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "BlockMind — 段落级独立 AI 学习助手" });

    new Setting(containerEl)
      .setName("学习复习侧边栏")
      .setDesc(
        "查看当前笔记问答目录、跨文档复习卡片与概念链路（即使隐藏左侧 Ribbon 也可通过编辑器右上角星火按钮或此处打开）。"
      )
      .addButton((btn) =>
        btn
          .setButtonText("打开侧边栏")
          .setCta()
          .onClick(() => {
            void this.host.activateSidebarView();
          })
      );

    this.modelSectionEl = containerEl.createDiv();
    this.renderModelSelectionSection(this.modelSectionEl);
    this.renderProvidersSection(containerEl);
    this.renderProjectAndStorageSection(containerEl);
    this.renderMemoryAndBudgetSection(containerEl);
    this.renderQuickPromptsSection(containerEl);
    this.renderSummaryCacheSection(containerEl);
    this.renderKnowledgeAndBridgeSection(containerEl);
  }

  private getModelOptions(): Array<{ value: string; label: string }> {
    const out: Array<{ value: string; label: string }> = [];
    for (const p of this.host.settings.providers) {
      for (const m of p.models) {
        out.push({
          value: `${p.id}::${m}`,
          label: `${p.name} — ${m}`,
        });
      }
    }
    return out;
  }

  private renderModelSelectionSection(containerEl: HTMLElement): void {
    containerEl.empty();
    containerEl.createEl("h3", { text: "1. 双模型分配（主力问答 + 摘要压缩）" });

    const options = this.getModelOptions();

    new Setting(containerEl)
      .setName("主力问答模型")
      .setDesc("用于回答你在段落下方发起的提问、工具查库与掌握度检测。")
      .addDropdown((dd) => {
        for (const opt of options) {
          dd.addOption(opt.value, opt.label);
        }
        const current = `${this.host.settings.chatModel.providerId}::${this.host.settings.chatModel.model}`;
        dd.setValue(current);
        dd.onChange(async (val) => {
          const [providerId, ...mParts] = val.split("::");
          this.host.settings.chatModel = {
            providerId,
            model: mParts.join("::"),
          };
          await this.host.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("摘要与压缩小模型")
      .setDesc(
        "用于低成本生成阶段/章节/项目摘要及压缩长对话；推荐选用 Flash / Mini / 本地小模型。"
      )
      .addDropdown((dd) => {
        for (const opt of options) {
          dd.addOption(opt.value, opt.label);
        }
        const current = `${this.host.settings.summaryModel.providerId}::${this.host.settings.summaryModel.model}`;
        dd.setValue(current);
        dd.onChange(async (val) => {
          const [providerId, ...mParts] = val.split("::");
          this.host.settings.summaryModel = {
            providerId,
            model: mParts.join("::"),
          };
          await this.host.saveSettings();
        });
      });
  }

  private renderProvidersSection(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: "2. AI 提供商与 API 密钥" });

    for (let idx = 0; idx < this.host.settings.providers.length; idx++) {
      const provider = this.host.settings.providers[idx];
      const box = containerEl.createDiv({ cls: "blockmind-setting-provider" });

      const headerSetting = new Setting(box)
        .setName(`${provider.name} (${provider.kind})`)
        .setDesc(`Base URL: ${provider.baseUrl}`)
        .addButton((btn) =>
          btn.setButtonText("测试连通").onClick(async () => {
            const testModel = provider.models[0];
            if (!testModel) {
              new Notice("请先至少填写一个模型名称。");
              return;
            }
            btn.setDisabled(true);
            btn.setButtonText("测试中...");
            try {
              const res = await testProviderConnection(provider, testModel);
              if (res.ok) {
                new Notice(`${provider.name} (${testModel}) 连接成功: ${res.reply}`);
              } else {
                new Notice(`${provider.name} 连接失败: ${res.error}`, 7000);
              }
            } catch (err) {
              new Notice(
                `${provider.name} 连接失败: ${err instanceof Error ? err.message : String(err)}`,
                7000
              );
            } finally {
              btn.setDisabled(false);
              btn.setButtonText("测试连通");
            }
          })
        )
        .addButton((btn) =>
          btn.setButtonText("删除").onClick(async () => {
            if (this.host.settings.providers.length <= 1) {
              new Notice("至少保留一个 Provider。");
              return;
            }
            const removedId = provider.id;
            this.host.settings.providers.splice(idx, 1);
            const fallbackProv = this.host.settings.providers[0];
            const fallbackModel = fallbackProv?.models[0] || "";
            if (
              fallbackProv &&
              this.host.settings.chatModel.providerId === removedId
            ) {
              this.host.settings.chatModel = {
                providerId: fallbackProv.id,
                model: fallbackModel,
              };
            }
            if (
              fallbackProv &&
              this.host.settings.summaryModel.providerId === removedId
            ) {
              this.host.settings.summaryModel = {
                providerId: fallbackProv.id,
                model: fallbackModel,
              };
            }
            const emb = this.host.settings.learningProfile.embedding;
            if (emb && emb.providerId === removedId) {
              const embFallback = this.host.settings.providers.find(
                (p) => p.kind !== "anthropic"
              );
              if (embFallback) {
                emb.providerId = embFallback.id;
              } else {
                emb.enabled = false;
              }
            }
            await this.host.saveSettings();
            this.display();
          })
        );

      new Setting(box)
        .setName("名称与协议类型")
        .addText((text) => {
          text
            .setPlaceholder("显示名称")
            .setValue(provider.name)
            .onChange(async (val) => {
              provider.name = val.trim() || "自定义接口";
              headerSetting.setName(`${provider.name} (${provider.kind})`);
              await this.host.saveSettings();
            });
          text.inputEl.onblur = () => {
            if (this.modelSectionEl) {
              this.renderModelSelectionSection(this.modelSectionEl);
            }
          };
        })
        .addDropdown((dd) => {
          dd.addOption("openai-compat", "OpenAI 兼容 (DeepSeek / Ollama 等)");
          dd.addOption("anthropic", "Anthropic Claude");
          dd.addOption("gemini", "Google Gemini");
          dd.setValue(provider.kind);
          dd.onChange(async (val) => {
            provider.kind = val as ProviderKind;
            headerSetting.setName(`${provider.name} (${provider.kind})`);
            await this.host.saveSettings();
            this.display();
          });
        });

      new Setting(box)
        .setName("API Key")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("填入 API Key（本地 Ollama 可填 ollama）")
            .setValue(provider.apiKey)
            .onChange(async (val) => {
              provider.apiKey = val.trim();
              await this.host.saveSettings();
            });
        });

      new Setting(box)
        .setName("Base URL")
        .addText((text) => {
          text.setValue(provider.baseUrl).onChange(async (val) => {
            provider.baseUrl = val.trim();
            headerSetting.setDesc(`Base URL: ${provider.baseUrl}`);
            await this.host.saveSettings();
          });
        });

      let prevModelsJoined = provider.models.join(",");
      new Setting(box)
        .setName("可用模型列表（逗号分隔）")
        .addText((text) => {
          text.setValue(provider.models.join(", ")).onChange(async (val) => {
            provider.models = val
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            await this.host.saveSettings();
          });
          text.inputEl.onblur = async () => {
            const nextJoined = provider.models.join(",");
            if (nextJoined === prevModelsJoined) return;
            prevModelsJoined = nextJoined;
            if (
              this.host.settings.chatModel.providerId === provider.id &&
              provider.models.length > 0 &&
              !provider.models.includes(this.host.settings.chatModel.model)
            ) {
              this.host.settings.chatModel.model = provider.models[0];
              await this.host.saveSettings();
            }
            if (
              this.host.settings.summaryModel.providerId === provider.id &&
              provider.models.length > 0 &&
              !provider.models.includes(this.host.settings.summaryModel.model)
            ) {
              this.host.settings.summaryModel.model = provider.models[0];
              await this.host.saveSettings();
            }
            if (this.modelSectionEl) {
              this.renderModelSelectionSection(this.modelSectionEl);
            }
          };
        });

      new Setting(box)
        .setName("支持 Tool Calling / 前缀缓存")
        .addToggle((t) =>
          t
            .setTooltip("启用项目工具主动查库 (Tool Calling)")
            .setValue(provider.supportsTools)
            .onChange(async (val) => {
              provider.supportsTools = val;
              await this.host.saveSettings();
            })
        )
        .addToggle((t) =>
          t
            .setTooltip("启用 Prompt Prefix Caching (如 Anthropic cache_control)")
            .setValue(provider.supportsPromptCache)
            .onChange(async (val) => {
              provider.supportsPromptCache = val;
              await this.host.saveSettings();
            })
        );
    }

    new Setting(containerEl).addButton((btn) =>
      btn
        .setButtonText("+ 添加自定义 OpenAI 兼容 / Claude / Gemini 接口")
        .setCta()
        .onClick(async () => {
          const newProv: ProviderConfig = {
            id: `custom-${Date.now().toString(36)}`,
            name: "自定义接口",
            kind: "openai-compat" as ProviderKind,
            baseUrl: "https://api.openai.com/v1",
            apiKey: "",
            models: ["gpt-4.1-mini"],
            supportsTools: true,
            supportsPromptCache: false,
          };
          this.host.settings.providers.push(newProv);
          await this.host.saveSettings();
          this.display();
        })
    );
  }

  private renderProjectAndStorageSection(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: "3. 项目范围与持久化设置" });

    new Setting(containerEl)
      .setName("项目划分方式")
      .setDesc("决定“整个项目记忆”的范围边界；默认整个 Vault 为一个项目。")
      .addDropdown((dd) => {
        dd.addOption("whole-vault", "整个 Vault 为一个项目");
        dd.addOption("top-level-folders", "按顶层文件夹分别作为独立项目");
        dd.addOption("custom-folders", "自定义项目文件夹列表");
        dd.setValue(this.host.settings.projectScopeMode);
        dd.onChange(async (val) => {
          this.host.settings.projectScopeMode = val as ProjectScopeMode;
          await this.host.saveSettings();
          await this.host.reloadSidecarsAndIndex();
          this.display();
        });
      });

    if (this.host.settings.projectScopeMode === "custom-folders") {
      let initialCustom = this.host.settings.customProjectFolders.join("\n");
      new Setting(containerEl)
        .setName("自定义项目文件夹路径（每行或逗号分隔）")
        .addTextArea((ta) => {
          ta
            .setValue(initialCustom)
            .onChange(async (val) => {
              this.host.settings.customProjectFolders = val
                .split(/[\n,]+/)
                .map((s) => s.trim())
                .filter(Boolean);
              await this.host.saveSettings();
            });
          ta.inputEl.onblur = () => {
            const next = this.host.settings.customProjectFolders.join("\n");
            if (next !== initialCustom) {
              initialCustom = next;
              void this.host.reloadSidecarsAndIndex();
            }
          };
        });
    }

    let initialThreadFolder = this.host.settings.threadFolder;
    let draftThreadFolder = initialThreadFolder;
    new Setting(containerEl)
      .setName("AI 对话侧车目录")
      .setDesc("所有段落独立问答将以可读 Markdown 存入此目录（记忆索引始终严格排除该目录防污染）。")
      .addText((text) => {
        text
          .setValue(initialThreadFolder)
          .onChange((val) => {
            draftThreadFolder = val.trim() || "_ai_threads";
          });
        text.inputEl.onblur = async () => {
          const normalized = draftThreadFolder.replace(/^\/+|\/+$/g, "") || "_ai_threads";
          text.setValue(normalized);
          if (normalized !== initialThreadFolder) {
            initialThreadFolder = normalized;
            this.host.settings.threadFolder = normalized;
            await this.host.saveSettings();
            await this.host.reloadSidecarsAndIndex();
          }
        };
      });

    new Setting(containerEl)
      .setName("项目可控记忆文件名")
      .setDesc("类似 CLAUDE.md：每个项目根目录下可创建该文件，记录项目背景与术语表。")
      .addText((text) =>
        text
          .setValue(this.host.settings.memoryFileName)
          .onChange(async (val) => {
            this.host.settings.memoryFileName = val.trim() || "_ai_memory.md";
            await this.host.saveSettings();
          })
      );

    let initialIgnored = this.host.settings.ignoredFolders.join(", ");
    new Setting(containerEl)
      .setName("忽略文件夹（逗号分隔）")
      .setDesc("不纳入项目索引与记忆的目录，例如 .trash, templates")
      .addText((text) => {
        text
          .setValue(initialIgnored)
          .onChange(async (val) => {
            this.host.settings.ignoredFolders = val
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            await this.host.saveSettings();
          });
        text.inputEl.onblur = () => {
          const next = this.host.settings.ignoredFolders.join(", ");
          if (next !== initialIgnored) {
            initialIgnored = next;
            void this.host.reloadSidecarsAndIndex();
          }
        };
      });

    new Setting(containerEl)
      .setName("段落锚点 ID (^ai-xxxxxx) 显示样式")
      .setDesc("仅在发起过提问的段落末尾生成；可选择在 Live Preview 中视觉弱化或隐藏。")
      .addDropdown((dd) => {
        dd.addOption("subtle", "视觉弱化（推荐，低透明度小字）");
        dd.addOption("hidden", "仅聚焦该行时才显现");
        dd.addOption("visible", "保持 Obsidian 默认样式");
        dd.setValue(this.host.settings.hideBlockIdStyle);
        dd.onChange(async (val) => {
          this.host.settings.hideBlockIdStyle = val as BlockIdVisibilityStyle;
          await this.host.saveSettings();
        });
      });
  }

  private renderMemoryAndBudgetSection(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: "4. 阶段记忆与查库预算" });

    new Setting(containerEl)
      .setName("新对话默认记忆模式")
      .addDropdown((dd) => {
        dd.addOption("auto", "自动（超长自动降级为阶段记忆）");
        dd.addOption("project", "全项目骨架 + 阶段上下文");
        dd.addOption("stage", "强制阶段记忆（前序章节摘要 + 当前章节全文）");
        dd.addOption("section", "仅当前章节原文");
        dd.setValue(this.host.settings.defaultMemoryMode);
        dd.onChange(async (val) => {
          this.host.settings.defaultMemoryMode = val as MemoryMode;
          await this.host.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("自动降级阈值 (Tokens)")
      .setDesc("当当前笔记估算 Token 超过该阈值时，自动模式切换为阶段记忆，节省开销（最小 2000）。")
      .addText((text) => {
        text
          .setValue(String(this.host.settings.stageDegradeThresholdTokens))
          .onChange(async (val) => {
            const num = Number(val);
            if (!Number.isNaN(num) && Number.isFinite(num) && num >= 2000) {
              this.host.settings.stageDegradeThresholdTokens = Math.round(num);
              await this.host.saveSettings();
            }
          });
        text.inputEl.onblur = async () => {
          const num = Number(text.getValue());
          if (Number.isNaN(num) || !Number.isFinite(num) || num < 2000) {
            text.setValue(String(this.host.settings.stageDegradeThresholdTokens));
            new Notice("自动降级阈值最小为 2000 Tokens，已恢复为上次有效值。");
          }
        };
      });

    new Setting(containerEl)
      .setName("最大上下文总预算 (Tokens)")
      .addText((text) => {
        text
          .setValue(String(this.host.settings.maxContextTokens))
          .onChange(async (val) => {
            const num = Number(val);
            if (!Number.isNaN(num) && Number.isFinite(num) && num >= 4000) {
              this.host.settings.maxContextTokens = Math.round(num);
              await this.host.saveSettings();
            }
          });
        text.inputEl.onblur = () => {
          const num = Number(text.getValue());
          if (Number.isNaN(num) || !Number.isFinite(num) || num < 4000) {
            text.setValue(String(this.host.settings.maxContextTokens));
            new Notice("最大上下文总预算最小为 4000 Tokens，已恢复为上次有效值。");
          }
        };
      });

    new Setting(containerEl)
      .setName("摘要生成策略")
      .setDesc("“按需懒生成”仅在提问需要某文档/章节摘要时才调小模型并按 SHA-256 缓存。")
      .addDropdown((dd) => {
        dd.addOption("lazy", "按需懒生成 + SHA-256 增量缓存（推荐）");
        dd.addOption("manual", "仅手动生成（未构建时使用零成本规则摘要）");
        dd.setValue(this.host.settings.summaryPolicy);
        dd.onChange(async (val) => {
          this.host.settings.summaryPolicy = val as SummaryPolicy;
          await this.host.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("允许 AI 主动调用工具查阅其他笔记")
      .setDesc("开启后 AI 遇到不确定的跨文档细节时会调用本地 BM25/章节读取工具核实。")
      .addToggle((t) =>
        t.setValue(this.host.settings.enableTools).onChange(async (val) => {
          this.host.settings.enableTools = val;
          await this.host.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("单轮最大工具查库次数")
      .addSlider((s) =>
        s
          .setLimits(1, 8, 1)
          .setDynamicTooltip()
          .setValue(this.host.settings.maxToolRounds)
          .onChange(async (val) => {
            this.host.settings.maxToolRounds = val;
            await this.host.saveSettings();
          })
      );
  }

  private renderQuickPromptsSection(containerEl: HTMLElement): void {
    containerEl.createEl("h3", {
      text: "5. Tab 预制 Prompt（空输入框按 Tab 快捷填入与切换）",
    });
    containerEl.createEl("p", {
      text: "第 1 条将作为默认预制 Prompt（空输入框按 Tab 一键填入，继续按 Tab 可在预设间轮流切换）。",
      cls: "setting-item-description",
    });

    this.host.settings.quickPrompts.forEach((preset, idx) => {
      new Setting(containerEl)
        .setName(idx === 0 ? `默认预设 (${idx + 1})` : `预设 ${idx + 1}`)
        .addText((t) =>
          t
            .setPlaceholder("简短名称（如 通俗讲透）")
            .setValue(preset.label)
            .onChange(async (val) => {
              preset.label = val;
              await this.host.saveSettings();
            })
        )
        .addTextArea((ta) =>
          ta
            .setPlaceholder("发送给 AI 的提示词")
            .setValue(preset.prompt)
            .onChange(async (val) => {
              preset.prompt = val;
              await this.host.saveSettings();
            })
        )
        .addButton((btn) =>
          btn.setButtonText("删除").onClick(async () => {
            this.host.settings.quickPrompts.splice(idx, 1);
            await this.host.saveSettings();
            this.display();
          })
        );
    });

    new Setting(containerEl).addButton((btn) =>
      btn.setButtonText("+ 添加 Tab 预制 Prompt").onClick(async () => {
        this.host.settings.quickPrompts.push({
          id: `qp-${Date.now().toString(36)}`,
          label: "自定义提问",
          prompt: "请分析这一段的关键点与常见误区。",
        });
        await this.host.saveSettings();
        this.display();
      })
    );
  }

  private renderSummaryCacheSection(containerEl: HTMLElement): void {
    containerEl.createEl("h3", { text: "6. 项目记忆摘要缓存" });

    const stats = this.host.summaryCache.getStats();
    const activePath = this.app.workspace.getActiveFile()?.path || "";
    const currentProject = resolveProjectForPath(activePath, this.host.settings);

    const statusSetting = new Setting(containerEl)
      .setName(
        `当前缓存：${stats.noteCount} 篇笔记摘要 · ${stats.projectCount} 个项目总览`
      )
      .setDesc(`当前目标项目：「${currentProject.name}」`);

    statusSetting.addButton((btn) =>
      btn.setButtonText("一键更新当前项目摘要").onClick(async () => {
        if (this.summaryAbort) {
          this.summaryAbort.abort();
          return;
        }
        const { total, pending } =
          await this.host.summaryService.countPendingNotes(currentProject);
        if (pending === 0) {
          new Notice(
            `项目「${currentProject.name}」全部 ${total} 篇笔记摘要均为最新！`
          );
          return;
        }
        const ctrl = new AbortController();
        this.summaryAbort = ctrl;
        btn.setButtonText("中断更新...");
        const notice = new Notice(
          `开始更新 ${pending}/${total} 篇笔记摘要...`,
          0
        );
        try {
          await this.host.summaryService.buildProjectSummaries(
            currentProject,
            (done, tot, curPath) => {
              notice.setMessage(
                `BlockMind 摘要构建 (${done}/${tot}): ${curPath}`
              );
            },
            ctrl.signal
          );
          notice.hide();
          new Notice(`项目「${currentProject.name}」摘要已全部更新完成。`);
          this.display();
        } catch (err) {
          notice.hide();
          new Notice(
            `摘要更新中断: ${err instanceof Error ? err.message : String(err)}`
          );
        } finally {
          if (this.summaryAbort === ctrl) {
            this.summaryAbort = null;
          }
          btn.setButtonText("一键更新当前项目摘要");
        }
      })
    );

    statusSetting.addButton((btn) =>
      btn.setButtonText("重建 BM25 索引").onClick(async () => {
        if (this.isRebuildingBm25) return;
        this.isRebuildingBm25 = true;
        btn.setDisabled(true);
        btn.setButtonText("重建中...");
        try {
          await this.host.rebuildProjectIndex();
          new Notice("已完成全库 BM25 索引重建。");
        } finally {
          this.isRebuildingBm25 = false;
          btn.setDisabled(false);
          btn.setButtonText("重建 BM25 索引");
        }
      })
    );

    statusSetting.addButton((btn) =>
      btn.setButtonText("清空摘要缓存").onClick(async () => {
        if (Date.now() > this.clearConfirmUntil) {
          this.clearConfirmUntil = Date.now() + 3000;
          btn.setButtonText("再点一次确认清空");
          setTimeout(() => {
            if (Date.now() > this.clearConfirmUntil) {
              btn.setButtonText("清空摘要缓存");
            }
          }, 3050);
          return;
        }
        this.clearConfirmUntil = 0;
        await this.host.summaryCache.clearAll();
        new Notice("已清空项目摘要缓存。");
        this.display();
      })
    );
  }

  private renderKnowledgeAndBridgeSection(containerEl: HTMLElement): void {
    const profile = this.host.settings.learningProfile;
    const activePath = this.app.workspace.getActiveFile()?.path || "";
    const currentProject = resolveProjectForPath(activePath, this.host.settings);
    const cardCount = this.host.knowledgeStore.getCardsForProject(
      currentProject.id
    ).length;

    containerEl.createEl("h3", {
      text: "7. Mini Agent 蒸馏库、以旧带新与分项目定制",
    });

    new Setting(containerEl)
      .setName("自动后台增量蒸馏")
      .setDesc(
        "AI 回复后使用摘要小模型异步提炼并合并该段落的核心问题、结论、概念与易错点，不阻塞对话。"
      )
      .addToggle((t) =>
        t.setValue(profile.enableAutoDistill).onChange(async (val) => {
          profile.enableAutoDistill = val;
          await this.host.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("新提问默认开启以旧带新")
      .setDesc(
        "问新问题时自动检索本项目已蒸馏的相关旧知并注入单段后缀（不破坏阶段前缀缓存，可在单段卡片内关闭）。"
      )
      .addToggle((t) =>
        t.setValue(profile.enableBridgeByDefault).onChange(async (val) => {
          profile.enableBridgeByDefault = val;
          await this.host.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("以旧带新教学风格预设")
      .setDesc("控制检索到关联旧知后，Mini Agent 如何将旧知识串入新问题解答中。")
      .addDropdown((dd) => {
        (Object.keys(TEACHING_STYLE_LABELS) as TeachingStylePreset[]).forEach(
          (key) => {
            dd.addOption(key, TEACHING_STYLE_LABELS[key]);
          }
        );
        dd.setValue(profile.teachingStyle);
        dd.onChange(async (val) => {
          profile.teachingStyle = val as TeachingStylePreset;
          await this.host.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("蒸馏提炼侧重点")
      .setDesc("指导后台蒸馏优先保留哪类知识要点（可在项目 `.blockmind.json` 单独覆盖）。")
      .addTextArea((ta) =>
        ta.setValue(profile.distillFocus).onChange(async (val) => {
          profile.distillFocus =
            val.trim() || "核心原理、公式推导、关键代码符号与易错点";
          await this.host.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("自定义串联提示词（可选）")
      .setDesc("附加在以旧带新指令末尾的一句个性化教学要求。")
      .addText((text) =>
        text
          .setPlaceholder("例如：多对比 PyTorch API 与底层 CUDA 实现差异")
          .setValue(profile.customBridgeInstruction || "")
          .onChange(async (val) => {
            profile.customBridgeInstruction = val.trim() || undefined;
            await this.host.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("每次最多召回旧卡数")
      .addSlider((s) =>
        s
          .setLimits(1, 8, 1)
          .setDynamicTooltip()
          .setValue(profile.recallTopK)
          .onChange(async (val) => {
            profile.recallTopK = val;
            await this.host.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("旧知注入预算上限 (Tokens)")
      .setDesc("硬限制每次以旧带新注入的精炼卡片总量（150-1500），节省开销。")
      .addText((text) => {
        text
          .setValue(String(profile.maxBridgeTokens))
          .onChange(async (val) => {
            const num = Number(val);
            if (
              !Number.isNaN(num) &&
              Number.isFinite(num) &&
              num >= 150 &&
              num <= 1500
            ) {
              profile.maxBridgeTokens = Math.round(num);
              await this.host.saveSettings();
            }
          });
        text.inputEl.onblur = () => {
          const num = Number(text.getValue());
          if (
            Number.isNaN(num) ||
            !Number.isFinite(num) ||
            num < 150 ||
            num > 1500
          ) {
            text.setValue(String(profile.maxBridgeTokens));
            new Notice("旧知注入预算须在 150-1500 Tokens 之间，已恢复。");
          }
        };
      });

    new Setting(containerEl)
      .setName("薄弱旧卡优先加权")
      .setDesc("对「待消化 / 一知半解」的历史知识卡提高召回权重（1.0 为不加权）。")
      .addSlider((s) =>
        s
          .setLimits(1.0, 2.5, 0.05)
          .setDynamicTooltip()
          .setValue(profile.weakCardBoost)
          .onChange(async (val) => {
            profile.weakCardBoost = Number(val.toFixed(2));
            await this.host.saveSettings();
          })
      );

    const emb = profile.embedding ?? {
      enabled: false,
      providerId: "openai",
      model: "text-embedding-3-small",
    };
    profile.embedding = emb;

    new Setting(containerEl)
      .setName("启用可选语义向量检索 (Embedding)")
      .setDesc(
        "开启后升级为「词法 + 概念图谱 + 向量」三路 RRF 融合检索；关闭则保持零成本纯本地混合检索。"
      )
      .addToggle((t) =>
        t.setValue(emb.enabled).onChange(async (val) => {
          emb.enabled = val;
          await this.host.saveSettings();
          this.display();
        })
      );

    if (emb.enabled) {
      const embedProviders = this.host.settings.providers.filter(
        (p) => p.kind !== "anthropic"
      );
      new Setting(containerEl)
        .setName("Embedding 接口与模型")
        .setDesc("支持 OpenAI、本地 Ollama (/v1/embeddings)、Gemini 等兼容接口。")
        .addDropdown((dd) => {
          for (const p of embedProviders) {
            dd.addOption(p.id, `${p.name} (${p.kind})`);
          }
          dd.setValue(emb.providerId);
          dd.onChange(async (val) => {
            emb.providerId = val;
            await this.host.saveSettings();
          });
        })
        .addText((text) =>
          text
            .setPlaceholder("text-embedding-3-small")
            .setValue(emb.model)
            .onChange(async (val) => {
              emb.model = val.trim();
              await this.host.saveSettings();
            })
        )
        .addButton((btn) =>
          btn.setButtonText("测试 Embedding").onClick(async () => {
            const prov = this.host.settings.providers.find(
              (p) => p.id === emb.providerId
            );
            if (!prov) {
              new Notice("未找到所选 Embedding 提供商。");
              return;
            }
            btn.setDisabled(true);
            btn.setButtonText("测试中...");
            try {
              const fallbackPost: EmbeddingFallbackPost = async (
                url,
                headers,
                body
              ) => {
                const r = await requestUrl({
                  url,
                  method: "POST",
                  headers,
                  body,
                  throw: false,
                });
                return { status: r.status, text: r.text || "" };
              };
              const res = await testEmbeddingConnection(
                prov,
                emb.model,
                fallbackPost
              );
              new Notice(
                res.ok
                  ? `Embedding 连通成功（维度: ${res.dims}）。`
                  : `Embedding 测试失败: ${res.error}`,
                6000
              );
            } catch (err) {
              new Notice(
                `Embedding 测试失败: ${err instanceof Error ? err.message : String(err)}`,
                6000
              );
            } finally {
              btn.setDisabled(false);
              btn.setButtonText("测试 Embedding");
            }
          })
        );
    }

    new Setting(containerEl)
      .setName(`当前项目知识库（${currentProject.name} · ${cardCount} 张卡）`)
      .setDesc(
        "支持用 `.blockmind.json` 按项目单独覆盖蒸馏重点与教学风格，或将历史问答一键回溯入库。"
      )
      .addButton((btn) =>
        btn.setButtonText("批量蒸馏当前项目历史").onClick(async () => {
          if (this.isBackfilling) {
            new Notice("正在批量蒸馏中，请稍候。");
            return;
          }
          this.isBackfilling = true;
          btn.setDisabled(true);
          const threads = this.host.threadManager
            .getAllThreads()
            .filter((t) => t.projectId === currentProject.id);
          const notice = new Notice("正在整理当前项目历史问答...", 0);
          try {
            const res = await this.host.distillService.backfillProjectThreads(
              currentProject,
              threads,
              (done, total) => {
                notice.setMessage(
                  `BlockMind 历史蒸馏 (${done}/${total})`
                );
              }
            );
            notice.hide();
            new Notice(
              `项目「${currentProject.name}」历史蒸馏完成：新增/更新 ${res.createdOrUpdated} 张知识卡。`
            );
            this.display();
          } catch (err) {
            notice.hide();
            new Notice(
              `批量蒸馏中断: ${err instanceof Error ? err.message : String(err)}`
            );
          } finally {
            this.isBackfilling = false;
            btn.setDisabled(false);
          }
        })
      )
      .addButton((btn) =>
        btn.setButtonText("编辑项目画像 (.blockmind.json)").onClick(async () => {
          const profilePath = getProjectProfilePath(currentProject);
          const effective = await readProjectLearningProfile(
            this.app,
            currentProject,
            this.host.settings
          );
          new ProjectProfileEditModal(
            this.app,
            currentProject,
            profilePath,
            effective,
            async (override) => {
              const savedPath = await saveProjectProfileOverride(
                this.app,
                currentProject,
                override
              );
              new Notice(`项目学习画像已保存到 ${savedPath}`);
            }
          ).open();
        })
      );
  }
}
