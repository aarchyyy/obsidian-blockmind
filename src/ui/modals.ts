import { App, FuzzySuggestModal, Modal, Notice } from "obsidian";
import { TEACHING_STYLE_LABELS } from "../knowledge/profileSchema";
import type {
  KnowledgeCard,
  MasteryStatus,
  ProjectLearningProfile,
  ProjectScope,
  TeachingStylePreset,
  ThreadDocument,
  ThreadMessage,
  ThreadReference,
} from "../types/models";

/**
 * Preview & formatting modal before distilling an AI explanation back into the source Markdown note.
 */
export class DistillPreviewModal extends Modal {
  private style: "sub-bullet" | "callout";
  private content: string;

  constructor(
    app: App,
    initialContent: string,
    private onConfirm: (
      editedContent: string,
      style: "sub-bullet" | "callout"
    ) => Promise<void>,
    private isNotebook = false
  ) {
    super(app);
    this.content = initialContent;
    this.style = isNotebook ? "callout" : "sub-bullet";
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("blockmind-modal");

    contentEl.createEl("h3", { text: "沉淀学习结论回原笔记" });
    contentEl.createEl("p", {
      text: this.isNotebook
        ? "将在当前 Notebook 单元格正下方插入一个新的 Markdown 沉淀单元格（可先精简润色）："
        : "将在锚定段落正下方插入以下内容（可先精简润色）：",
      cls: "blockmind-modal-desc",
    });

    const styleRow = contentEl.createDiv({ cls: "blockmind-modal-row" });
    styleRow.createSpan({ text: "插入格式：" });
    const selectEl = styleRow.createEl("select", { cls: "dropdown" });
    if (this.isNotebook) {
      const optCallout = selectEl.createEl("option", {
        value: "callout",
        text: "可折叠 Callout 单元格 (> [!note]- ...)",
      });
      selectEl.createEl("option", {
        value: "sub-bullet",
        text: "普通 Markdown 单元格",
      });
      optCallout.selected = true;
    } else {
      const optBullet = selectEl.createEl("option", {
        value: "sub-bullet",
        text: "缩进子列表 (- AI 沉淀：...)",
      });
      selectEl.createEl("option", {
        value: "callout",
        text: "可折叠 Callout (> [!note]- ...)",
      });
      optBullet.selected = true;
    }
    selectEl.onchange = () => {
      this.style = selectEl.value as "sub-bullet" | "callout";
    };

    const textarea = contentEl.createEl("textarea", {
      cls: "blockmind-modal-textarea",
    });
    textarea.value = this.content;
    textarea.rows = 8;
    textarea.oninput = () => {
      this.content = textarea.value;
    };

    const footer = contentEl.createDiv({ cls: "blockmind-modal-footer" });
    const cancelBtn = footer.createEl("button", { text: "取消" });
    cancelBtn.onclick = () => this.close();

    const submitBtn = footer.createEl("button", {
      text: "确认写入笔记",
      cls: "mod-cta",
    });
    const doSubmit = async () => {
      if (!this.content.trim()) {
        new Notice("内容不能为空。");
        return;
      }
      submitBtn.disabled = true;
      try {
        await this.onConfirm(this.content.trim(), this.style);
        this.close();
      } catch (err) {
        new Notice(
          `写入笔记失败：${err instanceof Error ? err.message : String(err)}`
        );
      } finally {
        submitBtn.disabled = false;
      }
    };
    submitBtn.onclick = () => void doSubmit();
    textarea.onkeydown = (e) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key === "Enter" &&
        !e.isComposing &&
        e.keyCode !== 229
      ) {
        e.preventDefault();
        void doSubmit();
      }
    };
    requestAnimationFrame(() => textarea.focus());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/**
 * Editable modal before appending a terminology note or preference to `_ai_memory.md`.
 */
export class MemoryAppendModal extends Modal {
  private entryText: string;

  constructor(
    app: App,
    initialText: string,
    private memoryFileName: string,
    private onConfirm: (text: string) => Promise<void>
  ) {
    super(app);
    this.entryText = initialText;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("blockmind-modal");

    contentEl.createEl("h3", { text: `记入项目记忆 (${this.memoryFileName})` });
    contentEl.createEl("p", {
      text: "提炼为一条简明规则或术语解释，后续同项目的所有段落对话都会默认继承它：",
      cls: "blockmind-modal-desc",
    });

    const textarea = contentEl.createEl("textarea", {
      cls: "blockmind-modal-textarea",
    });
    textarea.value = this.entryText;
    textarea.rows = 5;
    textarea.oninput = () => {
      this.entryText = textarea.value;
    };

    const footer = contentEl.createDiv({ cls: "blockmind-modal-footer" });
    const cancelBtn = footer.createEl("button", { text: "取消" });
    cancelBtn.onclick = () => this.close();

    const confirmBtn = footer.createEl("button", {
      text: "追加到项目记忆",
      cls: "mod-cta",
    });
    const doConfirm = async () => {
      if (!this.entryText.trim()) {
        new Notice("记忆内容不能为空。");
        return;
      }
      confirmBtn.disabled = true;
      try {
        await this.onConfirm(this.entryText.trim());
        this.close();
      } catch (err) {
        new Notice(
          `追加项目记忆失败：${err instanceof Error ? err.message : String(err)}`
        );
      } finally {
        confirmBtn.disabled = false;
      }
    };
    confirmBtn.onclick = () => void doConfirm();
    textarea.onkeydown = (e) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key === "Enter" &&
        !e.isComposing &&
        e.keyCode !== 229
      ) {
        e.preventDefault();
        void doConfirm();
      }
    };
    requestAnimationFrame(() => textarea.focus());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

interface ReferencePickItem {
  thread: ThreadDocument;
  message?: ThreadMessage;
  displayTitle: string;
  snippet: string;
}

/**
 * Modal for explicitly attaching historical Q&A snippets (`@引用`) into the current thread.
 */
export class ReferencePickerModal extends FuzzySuggestModal<ReferencePickItem> {
  private items: ReferencePickItem[];

  constructor(
    app: App,
    threads: ThreadDocument[],
    excludeThreadId: string | undefined,
    private onChooseRef: (ref: ThreadReference) => void,
    currentProjectId?: string
  ) {
    super(app);
    this.setPlaceholder("搜索要显式引用的历史段落问答...");
    const sorted = threads
      .filter((t) => t.threadId !== excludeThreadId && t.messages.length > 0)
      .slice()
      .sort((a, b) => {
        if (currentProjectId) {
          const aProj = a.projectId === currentProjectId ? 1 : 0;
          const bProj = b.projectId === currentProjectId ? 1 : 0;
          if (aProj !== bProj) return bProj - aProj;
        }
        const aStar = a.starred ? 1 : 0;
        const bStar = b.starred ? 1 : 0;
        if (aStar !== bStar) return bStar - aStar;
        return b.updatedAt.localeCompare(a.updatedAt);
      });

    this.items = [];
    for (const thread of sorted) {
      const lastAssistant = [...thread.messages]
        .reverse()
        .find((m) => m.role === "assistant");
      const lastUser = [...thread.messages]
        .reverse()
        .find((m) => m.role === "user");
      const snippet = lastAssistant
        ? `问: ${lastUser?.content.slice(0, 100) || ""}\n答: ${lastAssistant.content.slice(0, 320)}`
        : thread.messages.map((m) => m.content).join("\n").slice(0, 320);
      this.items.push({
        thread,
        message: lastAssistant,
        displayTitle: `[${thread.sourcePath}] ${thread.blockExcerpt.slice(0, 60)}`,
        snippet,
      });
    }
  }

  getItems(): ReferencePickItem[] {
    return this.items;
  }

  getItemText(item: ReferencePickItem): string {
    return `${item.displayTitle} ${item.snippet}`;
  }

  onChooseItem(item: ReferencePickItem): void {
    this.onChooseRef({
      threadId: item.thread.threadId,
      sourcePath: item.thread.sourcePath,
      blockExcerpt: item.thread.blockExcerpt,
      messageId: item.message?.id,
      snippet: item.snippet,
    });
  }
}

/**
 * Modal to choose an existing thread in the same stage/note to fork into a new paragraph.
 */
export class StageForkPickerModal extends FuzzySuggestModal<ThreadDocument> {
  constructor(
    app: App,
    private candidateThreads: ThreadDocument[],
    private onChooseThread: (thread: ThreadDocument) => void
  ) {
    super(app);
    this.setPlaceholder("选择同阶段/本篇中要 Fork 继承的已有对话...");
  }

  getItems(): ThreadDocument[] {
    return this.candidateThreads;
  }

  getItemText(thread: ThreadDocument): string {
    const lastQ = [...thread.messages]
      .reverse()
      .find((m) => m.role === "user")?.content;
    return [
      thread.headingPath.join(" > "),
      thread.blockExcerpt.slice(0, 60),
      lastQ?.slice(0, 80) || "",
    ]
      .filter(Boolean)
      .join(" | ");
  }

  onChooseItem(thread: ThreadDocument): void {
    this.onChooseThread(thread);
  }
}

/**
 * Clean editor modal for inspecting or fine-tuning a distilled KnowledgeCard.
 */
export class KnowledgeCardEditModal extends Modal {
  private draftQuestion: string;
  private draftAnswer: string;
  private draftConcepts: string;
  private draftMisconceptions: string;
  private draftMastery: MasteryStatus;

  constructor(
    app: App,
    private card: KnowledgeCard,
    private onSave: (updated: KnowledgeCard) => Promise<void>
  ) {
    super(app);
    this.draftQuestion = card.coreQuestion;
    this.draftAnswer = card.conciseAnswer;
    this.draftConcepts = card.concepts.join(", ");
    this.draftMisconceptions = card.misconceptions.join("\n");
    this.draftMastery = card.mastery;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("blockmind-modal");

    contentEl.createEl("h3", { text: "编辑知识卡" });

    contentEl.createDiv({ text: "核心问题", cls: "blockmind-modal-desc" });
    const qInput = contentEl.createEl("input", {
      type: "text",
      cls: "blockmind-search-input",
    });
    qInput.value = this.draftQuestion;
    qInput.oninput = () => {
      this.draftQuestion = qInput.value;
    };

    contentEl.createDiv({ text: "精炼结论", cls: "blockmind-modal-desc" });
    const aArea = contentEl.createEl("textarea", {
      cls: "blockmind-modal-textarea",
    });
    aArea.rows = 5;
    aArea.value = this.draftAnswer;
    aArea.oninput = () => {
      this.draftAnswer = aArea.value;
    };

    contentEl.createDiv({
      text: "关键概念（逗号分隔）",
      cls: "blockmind-modal-desc",
    });
    const cInput = contentEl.createEl("input", {
      type: "text",
      cls: "blockmind-search-input",
    });
    cInput.value = this.draftConcepts;
    cInput.oninput = () => {
      this.draftConcepts = cInput.value;
    };

    contentEl.createDiv({
      text: "易错与盲点（每行一条）",
      cls: "blockmind-modal-desc",
    });
    const mArea = contentEl.createEl("textarea", {
      cls: "blockmind-modal-textarea",
    });
    mArea.rows = 3;
    mArea.value = this.draftMisconceptions;
    mArea.oninput = () => {
      this.draftMisconceptions = mArea.value;
    };

    const masteryRow = contentEl.createDiv({ cls: "blockmind-modal-row" });
    masteryRow.createSpan({ text: "掌握度：" });
    const mSelect = masteryRow.createEl("select", { cls: "dropdown" });
    const opts: Array<[MasteryStatus, string]> = [
      ["unassessed", "未评估"],
      ["learning", "待消化"],
      ["shaky", "一知半解"],
      ["mastered", "已掌握"],
    ];
    for (const [val, label] of opts) {
      const o = mSelect.createEl("option", { value: val, text: label });
      if (this.draftMastery === val) o.selected = true;
    }
    mSelect.onchange = () => {
      this.draftMastery = mSelect.value as MasteryStatus;
    };

    const footer = contentEl.createDiv({ cls: "blockmind-modal-footer" });
    const cancelBtn = footer.createEl("button", { text: "取消" });
    cancelBtn.onclick = () => this.close();

    const saveBtn = footer.createEl("button", {
      text: "保存知识卡",
      cls: "mod-cta",
    });
    const doSave = async () => {
      if (!this.draftQuestion.trim() || !this.draftAnswer.trim()) {
        new Notice("核心问题与精炼结论不能为空。");
        return;
      }
      saveBtn.disabled = true;
      try {
        await this.onSave({
          ...this.card,
          coreQuestion: this.draftQuestion.trim(),
          conciseAnswer: this.draftAnswer.trim(),
          concepts: this.draftConcepts
            .split(/[,，]+/)
            .map((s) => s.trim())
            .filter(Boolean),
          misconceptions: this.draftMisconceptions
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
          mastery: this.draftMastery,
        });
        this.close();
      } catch (err) {
        new Notice(
          `保存知识卡失败：${err instanceof Error ? err.message : String(err)}`
        );
      } finally {
        saveBtn.disabled = false;
      }
    };
    saveBtn.onclick = () => void doSave();
    contentEl.onkeydown = (e) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key === "Enter" &&
        !e.isComposing &&
        e.keyCode !== 229
      ) {
        e.preventDefault();
        void doSave();
      }
    };
    requestAnimationFrame(() => aArea.focus());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/**
 * Form modal for creating or editing a project's `.blockmind.json` learning profile.
 */
export class ProjectProfileEditModal extends Modal {
  private draftStyle: TeachingStylePreset;
  private draftDistillFocus: string;
  private draftCustomInstruction: string;
  private draftRecallTopK: string;
  private draftMaxBridgeTokens: string;
  private draftAutoDistill: boolean;
  private draftBridgeByDefault: boolean;

  constructor(
    app: App,
    private project: ProjectScope,
    private profilePath: string,
    effectiveProfile: ProjectLearningProfile,
    private onSave: (override: Partial<ProjectLearningProfile>) => Promise<void>
  ) {
    super(app);
    this.draftStyle = effectiveProfile.teachingStyle;
    this.draftDistillFocus = effectiveProfile.distillFocus;
    this.draftCustomInstruction = effectiveProfile.customBridgeInstruction || "";
    this.draftRecallTopK = String(effectiveProfile.recallTopK);
    this.draftMaxBridgeTokens = String(effectiveProfile.maxBridgeTokens);
    this.draftAutoDistill = effectiveProfile.enableAutoDistill;
    this.draftBridgeByDefault = effectiveProfile.enableBridgeByDefault;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("blockmind-modal");

    contentEl.createEl("h3", { text: `编辑项目学习画像 (${this.project.name})` });
    contentEl.createDiv({
      text: `保存路径：${this.profilePath}`,
      cls: "blockmind-modal-desc",
    });

    const styleRow = contentEl.createDiv({ cls: "blockmind-modal-row" });
    styleRow.createSpan({ text: "教学风格：" });
    const styleSelect = styleRow.createEl("select", { cls: "dropdown" });
    (Object.keys(TEACHING_STYLE_LABELS) as TeachingStylePreset[]).forEach(
      (preset) => {
        const opt = styleSelect.createEl("option", {
          value: preset,
          text: TEACHING_STYLE_LABELS[preset],
        });
        if (this.draftStyle === preset) opt.selected = true;
      }
    );
    styleSelect.onchange = () => {
      this.draftStyle = styleSelect.value as TeachingStylePreset;
    };

    contentEl.createDiv({ text: "蒸馏提炼重心", cls: "blockmind-modal-desc" });
    const focusInput = contentEl.createEl("input", {
      type: "text",
      cls: "blockmind-search-input",
    });
    focusInput.value = this.draftDistillFocus;
    focusInput.oninput = () => {
      this.draftDistillFocus = focusInput.value;
    };

    contentEl.createDiv({
      text: "额外教学约束 / 项目偏好（可选）",
      cls: "blockmind-modal-desc",
    });
    const instArea = contentEl.createEl("textarea", {
      cls: "blockmind-modal-textarea",
    });
    instArea.rows = 3;
    instArea.value = this.draftCustomInstruction;
    instArea.oninput = () => {
      this.draftCustomInstruction = instArea.value;
    };

    const numRow = contentEl.createDiv({ cls: "blockmind-modal-row" });
    numRow.createSpan({ text: "召回卡片数 (1-8)：" });
    const topKInput = numRow.createEl("input", { type: "number" });
    topKInput.style.width = "64px";
    topKInput.value = this.draftRecallTopK;
    topKInput.oninput = () => {
      this.draftRecallTopK = topKInput.value;
    };

    numRow.createSpan({ text: "桥接上限 Tokens (150-1500)：" });
    const tokInput = numRow.createEl("input", { type: "number" });
    tokInput.style.width = "84px";
    tokInput.value = this.draftMaxBridgeTokens;
    tokInput.oninput = () => {
      this.draftMaxBridgeTokens = tokInput.value;
    };

    const toggleRow = contentEl.createDiv({ cls: "blockmind-modal-row" });
    const autoLabel = toggleRow.createEl("label");
    const autoCb = autoLabel.createEl("input", { type: "checkbox" });
    autoCb.checked = this.draftAutoDistill;
    autoCb.onchange = () => {
      this.draftAutoDistill = autoCb.checked;
    };
    autoLabel.appendText(" 问答后自动蒸馏知识卡");

    const bridgeLabel = toggleRow.createEl("label");
    const bridgeCb = bridgeLabel.createEl("input", { type: "checkbox" });
    bridgeCb.checked = this.draftBridgeByDefault;
    bridgeCb.onchange = () => {
      this.draftBridgeByDefault = bridgeCb.checked;
    };
    bridgeLabel.appendText(" 默认开启以旧带新");

    const footer = contentEl.createDiv({ cls: "blockmind-modal-footer" });
    const cancelBtn = footer.createEl("button", { text: "取消" });
    cancelBtn.onclick = () => this.close();

    const saveBtn = footer.createEl("button", {
      text: "保存到 .blockmind.json",
      cls: "mod-cta",
    });
    const doSave = async () => {
      const topK = Number(this.draftRecallTopK);
      const maxTokens = Number(this.draftMaxBridgeTokens);
      const clampedTopK =
        Number.isFinite(topK) && !Number.isNaN(topK)
          ? Math.min(8, Math.max(1, Math.round(topK)))
          : 3;
      const clampedTokens =
        Number.isFinite(maxTokens) && !Number.isNaN(maxTokens)
          ? Math.min(1500, Math.max(150, Math.round(maxTokens)))
          : 420;
      saveBtn.disabled = true;
      try {
        await this.onSave({
          teachingStyle: this.draftStyle,
          distillFocus: this.draftDistillFocus.trim(),
          customBridgeInstruction: this.draftCustomInstruction.trim() || undefined,
          recallTopK: clampedTopK,
          maxBridgeTokens: clampedTokens,
          enableAutoDistill: this.draftAutoDistill,
          enableBridgeByDefault: this.draftBridgeByDefault,
        });
        this.close();
      } catch (err) {
        new Notice(
          `保存学习画像失败：${err instanceof Error ? err.message : String(err)}`
        );
      } finally {
        saveBtn.disabled = false;
      }
    };
    saveBtn.onclick = () => void doSave();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
