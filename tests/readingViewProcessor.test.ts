import { afterEach, describe, expect, it, vi } from "vitest";
import { parseMarkdownBlocks } from "../src/anchor/blockParser";
import {
  ReadingBlockChild,
  collectTopLevelNonListDomBlocks,
  pairNonListBlocksToDom,
  selectBlocksForSection,
} from "../src/editor/readingViewProcessor";
import { DEFAULT_SETTINGS } from "../src/types/models";
import type { ThreadManager } from "../src/core/threadManager";
import type { App } from "obsidian";

/**
 * Minimal in-memory DOM element mock sufficient for testing ReadingBlockChild
 * and Reading View DOM pairing under vitest's node environment.
 */
class MiniEl {
  tagName: string;
  children: MiniEl[] = [];
  parentElement: MiniEl | null = null;
  isConnected = false;
  type = "";
  title = "";
  innerHTML = "";
  private _text = "";
  private attrs = new Map<string, string>();
  private classes = new Set<string>();
  private listeners = new Map<string, Array<(e: unknown) => void>>();

  classList = {
    contains: (cls: string) => this.classes.has(cls),
    add: (...cls: string[]) => cls.forEach((c) => this.classes.add(c)),
    remove: (...cls: string[]) => cls.forEach((c) => this.classes.delete(c)),
  };

  constructor(tag: string, opts?: { className?: string; text?: string; attrs?: Record<string, string> }) {
    this.tagName = tag.toUpperCase();
    if (opts?.className) this.className = opts.className;
    if (opts?.text !== undefined) this._text = opts.text;
    if (opts?.attrs) {
      for (const [k, v] of Object.entries(opts.attrs)) {
        this.attrs.set(k, v);
      }
    }
  }

  get className(): string {
    return Array.from(this.classes).join(" ");
  }

  set className(val: string) {
    this.classes = new Set(val.split(/\s+/).filter(Boolean));
  }

  get firstElementChild(): MiniEl | null {
    return this.children[0] ?? null;
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join(" ");
  }

  set textContent(v: string) {
    this._text = v;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, val);
  }

  appendChild(child: MiniEl): MiniEl {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  insertBefore(newNode: MiniEl, refNode: MiniEl | null): MiniEl {
    if (newNode.parentElement) newNode.remove();
    newNode.parentElement = this;
    const idx = refNode ? this.children.indexOf(refNode) : -1;
    if (idx >= 0) {
      this.children.splice(idx, 0, newNode);
    } else {
      this.children.push(newNode);
    }
    return newNode;
  }

  insertAdjacentElement(pos: "afterend", el: MiniEl): MiniEl | null {
    if (pos !== "afterend" || !this.parentElement) return null;
    if (el.parentElement) el.remove();
    el.parentElement = this.parentElement;
    const siblings = this.parentElement.children;
    const idx = siblings.indexOf(this);
    if (idx >= 0) {
      siblings.splice(idx + 1, 0, el);
    } else {
      siblings.push(el);
    }
    return el;
  }

  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  contains(node: MiniEl | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matchesSingle(part: string): boolean {
    const trimmed = part.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith(".")) {
      return this.classes.has(trimmed.slice(1));
    }
    if (trimmed.includes("[")) {
      const m = trimmed.match(/^([a-z0-9-]+)?\[([^=\]]+)(?:=['"]?([^'"\]]+)['"]?)?\]$/i);
      if (!m) return false;
      const [, tag, attr, val] = m;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      if (!this.attrs.has(attr)) return false;
      if (val !== undefined && this.attrs.get(attr) !== val) return false;
      return true;
    }
    return this.tagName === trimmed.toUpperCase();
  }

  closest(selector: string): MiniEl | null {
    const parts = selector.split(",").map((s) => s.trim());
    let cur: MiniEl | null = this;
    while (cur) {
      if (parts.some((p) => cur!.matchesSingle(p))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MiniEl[] {
    const parts = selector.split(",").map((s) => s.trim());
    const out: MiniEl[] = [];
    const scopeDirectParts = parts
      .filter((p) => p.startsWith(":scope >"))
      .map((p) => p.replace(/^:scope\s*>\s*/, "").trim());
    const deepParts = parts.filter((p) => !p.startsWith(":scope >"));

    if (scopeDirectParts.length > 0) {
      for (const ch of this.children) {
        if (scopeDirectParts.some((p) => ch.matchesSingle(p))) {
          out.push(ch);
        }
      }
    }

    if (deepParts.length > 0) {
      const walk = (node: MiniEl) => {
        for (const ch of node.children) {
          if (deepParts.some((p) => ch.matchesSingle(p))) {
            out.push(ch);
          }
          walk(ch);
        }
      };
      walk(this);
    }

    return out;
  }

  querySelector(selector: string): MiniEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  cloneNode(deep = false): MiniEl {
    const copy = new MiniEl(this.tagName, {
      className: this.className,
      text: this._text,
    });
    for (const [k, v] of this.attrs.entries()) copy.attrs.set(k, v);
    if (deep) {
      for (const ch of this.children) {
        copy.appendChild(ch.cloneNode(true));
      }
    }
    return copy;
  }

  addEventListener(type: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((f) => f !== fn)
    );
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({
        target: this,
        relatedTarget: null,
        preventDefault() {},
        stopPropagation() {},
        ...event,
      });
    }
  }

  hasListener(type: string): boolean {
    return (this.listeners.get(type)?.length ?? 0) > 0;
  }
}

const origDocument = globalThis.document;
const origWindow = globalThis.window;

function installMiniDomGlobals(): void {
  (globalThis as unknown as { document: unknown }).document = {
    createElement: (tag: string) => new MiniEl(tag),
  };
  (globalThis as unknown as { window: unknown }).window = {
    getSelection: () => ({ toString: () => "" }),
  };
}

afterEach(() => {
  (globalThis as unknown as { document: unknown }).document = origDocument;
  (globalThis as unknown as { window: unknown }).window = origWindow;
});

describe("selectBlocksForSection", () => {
  const sampleDoc = [
    "# Title",
    "",
    "> Intro quote line",
    "",
    "---",
    "",
    "### 1. Matrix Multiplication",
    "Imagine an LLM as a huge table of weights.",
    "- One MAC = 2 FLOPs.",
    "- Single input is GEMV; batch input is GEMM.",
    "",
    "| Col A | Col B |",
    "| :--- | :--- |",
    "| FP16 | 2 B |",
    "",
    "^ai-tbl001",
    "",
    "> [!note] Callout title",
    "> Callout body line 1",
    "> Callout body line 2",
  ].join("\n");

  const blocks = parseMarkdownBlocks(sampleDoc);

  it("returns heading, paragraph, and list items together for a compact mixed section", () => {
    const selected = selectBlocksForSection(blocks, 6, 9);
    expect(selected.map((b) => b.type)).toEqual([
      "heading",
      "paragraph",
      "list-item",
      "list-item",
    ]);
  });

  it("matches table even when trailing ^ai-id extends anchorLine past sectionInfo.lineEnd", () => {
    // Table lines are 11..13, ^ai-tbl001 is on line 15, Obsidian may report 11..12 or 11..13
    const exact = selectBlocksForSection(blocks, 11, 13);
    const shortEnd = selectBlocksForSection(blocks, 11, 12);
    expect(exact).toHaveLength(1);
    expect(exact[0].type).toBe("table");
    expect(exact[0].blockId).toBe("ai-tbl001");
    expect(shortEnd).toHaveLength(1);
    expect(shortEnd[0].type).toBe("table");
  });

  it("tolerates off-by-1 lineStart when container text matches (callout/wrapper edge case)", () => {
    // Callout starts at line 17, ends at line 19; simulate Obsidian reporting 18..19
    const selected = selectBlocksForSection(
      blocks,
      18,
      19,
      "Callout body line 1 Callout body line 2"
    );
    expect(selected).toHaveLength(1);
    expect(selected[0].type).toBe("callout");
  });

  it("returns empty for horizontal rule sections without stealing adjacent blocks", () => {
    const selected = selectBlocksForSection(blocks, 4, 4, "");
    expect(selected).toEqual([]);
  });

  it("never double-claims a multi-line block across disjoint sections", () => {
    // Callout is 17..19: section [17, 17] claims it via primary, section [19, 19] must NOT claim it
    const first = selectBlocksForSection(blocks, 17, 17);
    const tail = selectBlocksForSection(blocks, 19, 19, "Callout body line 2");
    expect(first).toHaveLength(1);
    expect(tail).toEqual([]);
  });
});

describe("collectTopLevelNonListDomBlocks & pairNonListBlocksToDom", () => {
  it("pairs heading and paragraph in a mixed <h3> + <p> + <ul> section while skipping <ul>", () => {
    const md = [
      "### 1. Matrix Multiplication",
      "Imagine an LLM as a huge table of weights.",
      "- One MAC = 2 FLOPs.",
    ].join("\n");
    const blocks = parseMarkdownBlocks(md);
    const nonListBlocks = blocks.filter((b) => b.type !== "list-item");

    const container = new MiniEl("div");
    const h3 = container.appendChild(
      new MiniEl("h3", { text: "1. Matrix Multiplication" })
    );
    const p = container.appendChild(
      new MiniEl("p", { text: "Imagine an LLM as a huge table of weights." })
    );
    const ul = container.appendChild(new MiniEl("ul"));
    ul.appendChild(new MiniEl("li", { text: "One MAC = 2 FLOPs." }));

    const domBlocks = collectTopLevelNonListDomBlocks(
      container as unknown as HTMLElement
    );
    expect(domBlocks.map((d) => d.kind)).toEqual(["heading", "paragraph"]);

    const paired = pairNonListBlocksToDom(nonListBlocks, domBlocks);
    expect(paired).toHaveLength(2);
    expect(paired[0].block.type).toBe("heading");
    expect(paired[0].domEl).toBe(h3);
    expect(paired[1].block.type).toBe("paragraph");
    expect(paired[1].domEl).toBe(p);
  });

  it("detects wrapped tables (.table-wrapper > table) and callouts while ignoring BlockMind hosts", () => {
    const container = new MiniEl("div");
    const tableWrap = container.appendChild(
      new MiniEl("div", { className: "table-wrapper" })
    );
    tableWrap.appendChild(new MiniEl("table", { text: "FP16 2B" }));
    const callout = container.appendChild(
      new MiniEl("div", {
        className: "callout",
        attrs: { "data-callout": "note" },
        text: "Note body",
      })
    );
    container.appendChild(new MiniEl("div", { className: "blockmind-rv-host" }));
    container.appendChild(
      new MiniEl("div", { className: "blockmind-rv-add-wrap blockmind-add-bar" })
    );

    const domBlocks = collectTopLevelNonListDomBlocks(
      container as unknown as HTMLElement
    );
    expect(domBlocks.map((d) => d.kind)).toEqual(["table", "callout"]);
    expect(domBlocks[0].el).toBe(tableWrap);
    expect(domBlocks[1].el).toBe(callout);
  });
});

describe("ReadingBlockChild end-to-end mounting", () => {
  function createStubApp(): App {
    return {
      vault: {
        getAbstractFileByPath: () => null,
        cachedRead: vi.fn(async () => ""),
      },
    } as unknown as App;
  }

  function createStubThreadManager() {
    const openEphemeralComposer = vi.fn();
    const tm = {
      ephemeralComposer: null,
      on: vi.fn(() => () => {}),
      getThreadsForSource: vi.fn(() => []),
      openEphemeralComposer,
    } as unknown as ThreadManager & {
      openEphemeralComposer: ReturnType<typeof vi.fn>;
    };
    return tm;
  }

  it("mounts hover triggers on detached containerEl (isConnected === false) for mixed <h3> + <p> + <ul>", async () => {
    installMiniDomGlobals();
    const md = [
      "### 1. AI 模型本质上在算什么？",
      "把大模型想象成一个巨大的数字表格。",
      "- 一次乘加运算 = 2 FLOPs。",
      "- 单个输入叫 GEMV，批量输入叫 GEMM。",
    ].join("\n");

    const container = new MiniEl("div");
    container.isConnected = false; // Simulate Obsidian detached MarkdownPostProcessor container
    const h3 = container.appendChild(
      new MiniEl("h3", { text: "1. AI 模型本质上在算什么？" })
    );
    const p = container.appendChild(
      new MiniEl("p", { text: "把大模型想象成一个巨大的数字表格。" })
    );
    const ul = container.appendChild(new MiniEl("ul"));
    const li1 = ul.appendChild(
      new MiniEl("li", { text: "一次乘加运算 = 2 FLOPs。" })
    );
    const li2 = ul.appendChild(
      new MiniEl("li", { text: "单个输入叫 GEMV，批量输入叫 GEMM。" })
    );

    const tm = createStubThreadManager();
    const child = new ReadingBlockChild(
      container as unknown as HTMLElement,
      createStubApp(),
      tm,
      () => DEFAULT_SETTINGS,
      "Day0.md",
      0,
      3,
      md,
      new Map()
    );

    await child.mountAll();

    // All 4 blocks must receive hover listeners!
    expect(h3.hasListener("mouseenter")).toBe(true);
    expect(p.hasListener("mouseenter")).toBe(true);
    expect(li1.hasListener("mouseover")).toBe(true);
    expect(li2.hasListener("mouseover")).toBe(true);

    // Hovering <p> inserts .blockmind-rv-add-wrap right after <p> and clicking opens composer for paragraph
    p.dispatch("mouseenter");
    const pIdx = container.children.indexOf(p);
    const hoverWrap = container.children[pIdx + 1];
    expect(hoverWrap?.classList.contains("blockmind-rv-add-wrap")).toBe(true);
    const btn = hoverWrap.querySelector("button");
    expect(btn).not.toBeNull();
    btn!.dispatch("click");
    expect(tm.openEphemeralComposer).toHaveBeenCalledTimes(1);
    expect(tm.openEphemeralComposer.mock.calls[0][1].type).toBe("paragraph");

    // Hovering li1 inserts .blockmind-rv-add-wrap-li inside li1
    li1.dispatch("mouseover", { target: li1 });
    const liWrap = li1.querySelector(".blockmind-rv-add-wrap-li");
    expect(liWrap).not.toBeNull();

    child.onunload();
  });

  it("mounts hover trigger on containerEl for standalone wrapped tables so + Chat sits outside .table-wrapper", async () => {
    installMiniDomGlobals();
    const md = [
      "| 专业词 | 生活大白话比喻 |",
      "| :--- | :--- |",
      "| 算力 vs 带宽 | 切菜速度 vs 货车宽度 |",
    ].join("\n");

    const container = new MiniEl("div");
    container.isConnected = false;
    const tableWrapper = container.appendChild(
      new MiniEl("div", { className: "table-wrapper" })
    );
    tableWrapper.appendChild(
      new MiniEl("table", { text: "专业词 生活大白话比喻 算力 vs 带宽" })
    );

    const tm = createStubThreadManager();
    const child = new ReadingBlockChild(
      container as unknown as HTMLElement,
      createStubApp(),
      tm,
      () => DEFAULT_SETTINGS,
      "Day0.md",
      0,
      2,
      md,
      new Map()
    );

    await child.mountAll();

    // Hover bound on containerEl so table wrapper replacement cannot detach it
    expect(container.hasListener("mouseenter")).toBe(true);
    container.dispatch("mouseenter");

    // + Chat wrapper appended to containerEl (sibling after .table-wrapper, NOT inside it)
    expect(tableWrapper.querySelector(".blockmind-rv-add-wrap")).toBeNull();
    const wrap = container.children[container.children.length - 1];
    expect(wrap.classList.contains("blockmind-rv-add-wrap")).toBe(true);

    child.onunload();
  });

  it("handles nested lists and places anchor marker before nested sub-list", async () => {
    installMiniDomGlobals();
    const md = ["- Parent item", "  - Child item"].join("\n");

    const container = new MiniEl("div");
    const ul = container.appendChild(new MiniEl("ul"));
    const parentLi = ul.appendChild(new MiniEl("li", { text: "Parent item" }));
    const subUl = parentLi.appendChild(new MiniEl("ul"));
    const childLi = subUl.appendChild(new MiniEl("li", { text: "Child item" }));

    const tm = createStubThreadManager();
    const child = new ReadingBlockChild(
      container as unknown as HTMLElement,
      createStubApp(),
      tm,
      () => DEFAULT_SETTINGS,
      "Nested.md",
      0,
      1,
      md,
      new Map()
    );

    await child.mountAll();

    expect(parentLi.hasListener("mouseover")).toBe(true);
    expect(childLi.hasListener("mouseover")).toBe(true);
    // Anchor marker in parentLi must appear BEFORE nested <ul>
    const markerIdx = parentLi.children.findIndex((c) =>
      c.classList.contains("blockmind-rv-anchor-marker")
    );
    const subUlIdx = parentLi.children.indexOf(subUl);
    expect(markerIdx).toBeGreaterThanOrEqual(0);
    expect(markerIdx).toBeLessThan(subUlIdx);

    child.onunload();
  });

  it("does not mis-classify list items inside a callout as standalone list-item blocks", async () => {
    installMiniDomGlobals();
    const md = ["> [!tip] Summary", "> - Point A", "> - Point B"].join("\n");

    const container = new MiniEl("div");
    const callout = container.appendChild(
      new MiniEl("div", {
        className: "callout",
        attrs: { "data-callout": "tip" },
      })
    );
    const ul = callout.appendChild(new MiniEl("ul"));
    const liA = ul.appendChild(new MiniEl("li", { text: "Point A" }));

    const tm = createStubThreadManager();
    const child = new ReadingBlockChild(
      container as unknown as HTMLElement,
      createStubApp(),
      tm,
      () => DEFAULT_SETTINGS,
      "Callout.md",
      0,
      2,
      md,
      new Map()
    );

    await child.mountAll();

    expect(container.hasListener("mouseenter")).toBe(true);
    expect(liA.hasListener("mouseover")).toBe(false);

    child.onunload();
  });
});
