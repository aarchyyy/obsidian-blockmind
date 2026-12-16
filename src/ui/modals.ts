import { App, FuzzySuggestModal, Modal, Notice } from "obsidian";
import type { ThreadDocument, ThreadMessage, ThreadReference } from "../types/models";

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
        text: "缩进子列表 (- 💡 AI 沉淀：...)",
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
      } finally {
        submitBtn.disabled = false;
      }
    };
    submitBtn.onclick = () => void doSubmit();
    textarea.onkeydown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.isComposing) {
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
      if (!this.entryText.trim()) return;
      confirmBtn.disabled = true;
      try {
        await this.onConfirm(this.entryText.trim());
        this.close();
      } finally {
        confirmBtn.disabled = false;
      }
    };
    confirmBtn.onclick = () => void doConfirm();
    textarea.onkeydown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.isComposing) {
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
    return `${thread.headingPath.join(" > ")} | ${thread.blockExcerpt.slice(0, 60)} | ${lastQ?.slice(0, 80) || ""}`;
  }

  onChooseItem(thread: ThreadDocument): void {
    this.onChooseThread(thread);
  }
}
