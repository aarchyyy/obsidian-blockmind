import { App, Notice, PluginSettingTab, Setting } from "obsidian";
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
} from "../types/models";

export interface BlockMindPluginHost {
  settings: PluginSettings;
  summaryCache: SummaryCacheStore;
  summaryService: SummaryService;
  saveSettings(): Promise<void>;
  rebuildProjectIndex(): Promise<void>;
  reloadSidecarsAndIndex(): Promise<void>;
}

/**
 * Plugin settings tab covering Providers & dual-model assignment, Project boundaries,
 * Memory budgets, Quick Prompts, Block ID styling, and Summary cache controls.
 */
export class BlockMindSettingTab extends PluginSettingTab {
  private summaryAbort: AbortController | null = null;

  constructor(
    app: App,
    plugin: BlockMindPluginHost & import("obsidian").Plugin
  ) {
    super(app, plugin);
    this.host = plugin;
  }

  private host: BlockMindPluginHost;

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "BlockMind — 段落级独立 AI 学习助手" });

    this.renderModelSelectionSection(containerEl);
    this.renderProvidersSection(containerEl);
    this.renderProjectAndStorageSection(containerEl);
    this.renderMemoryAndBudgetSection(containerEl);
    this.renderQuickPromptsSection(containerEl);
    this.renderSummaryCacheSection(containerEl);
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

      new Setting(box)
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
            const res = await testProviderConnection(provider, testModel);
            btn.setDisabled(false);
            btn.setButtonText("测试连通");
            if (res.ok) {
              new Notice(`✅ ${provider.name} (${testModel}) 连接成功: ${res.reply}`);
            } else {
              new Notice(`❌ ${provider.name} 连接失败: ${res.error}`, 7000);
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
              await this.host.saveSettings();
            });
          text.inputEl.onblur = () => this.display();
        })
        .addDropdown((dd) => {
          dd.addOption("openai-compat", "OpenAI 兼容 (DeepSeek / Ollama 等)");
          dd.addOption("anthropic", "Anthropic Claude");
          dd.addOption("gemini", "Google Gemini");
          dd.setValue(provider.kind);
          dd.onChange(async (val) => {
            provider.kind = val as ProviderKind;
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
            await this.host.saveSettings();
          });
          text.inputEl.onblur = () => this.display();
        });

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
          text.inputEl.onblur = () => this.display();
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
          await this.host.rebuildProjectIndex();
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
    new Setting(containerEl)
      .setName("AI 对话侧车目录")
      .setDesc("所有段落独立问答将以可读 Markdown 存入此目录（记忆索引始终严格排除该目录防污染）。")
      .addText((text) => {
        text
          .setValue(initialThreadFolder)
          .onChange(async (val) => {
            this.host.settings.threadFolder = val.trim() || "_ai_threads";
            await this.host.saveSettings();
          });
        text.inputEl.onblur = () => {
          if (this.host.settings.threadFolder !== initialThreadFolder) {
            initialThreadFolder = this.host.settings.threadFolder;
            void this.host.reloadSidecarsAndIndex();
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
      .setDesc("当当前笔记估算 Token 超过该阈值时，自动模式切换为阶段记忆，节省开销。")
      .addText((text) =>
        text
          .setValue(String(this.host.settings.stageDegradeThresholdTokens))
          .onChange(async (val) => {
            const num = Number(val);
            if (!Number.isNaN(num) && num >= 2000) {
              this.host.settings.stageDegradeThresholdTokens = num;
              await this.host.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("最大上下文总预算 (Tokens)")
      .addText((text) =>
        text
          .setValue(String(this.host.settings.maxContextTokens))
          .onChange(async (val) => {
            const num = Number(val);
            if (!Number.isNaN(num) && num >= 4000) {
              this.host.settings.maxContextTokens = num;
              await this.host.saveSettings();
            }
          })
      );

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
        const { total, pending } =
          await this.host.summaryService.countPendingNotes(currentProject);
        if (pending === 0) {
          new Notice(
            `项目「${currentProject.name}」全部 ${total} 篇笔记摘要均为最新！`
          );
          return;
        }
        this.summaryAbort?.abort();
        this.summaryAbort = new AbortController();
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
            this.summaryAbort.signal
          );
          notice.hide();
          new Notice(`✅ 项目「${currentProject.name}」摘要已全部更新完成。`);
          this.display();
        } catch (err) {
          notice.hide();
          new Notice(
            `摘要更新中断: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })
    );

    statusSetting.addButton((btn) =>
      btn.setButtonText("重建 BM25 索引").onClick(async () => {
        await this.host.rebuildProjectIndex();
        new Notice("已完成全库 BM25 索引重建。");
      })
    );

    statusSetting.addButton((btn) =>
      btn.setButtonText("清空摘要缓存").onClick(async () => {
        await this.host.summaryCache.clearAll();
        new Notice("已清空项目摘要缓存。");
        this.display();
      })
    );
  }
}
