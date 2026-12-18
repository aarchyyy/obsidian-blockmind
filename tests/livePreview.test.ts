import { Text } from "@codemirror/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseMarkdownBlocks } from "../src/anchor/blockParser";
import {
  AddThreadPillWidget,
  resolveLineFromPointer,
  shouldClearHoverOnMouseLeave,
} from "../src/editor/livePreviewExtension";
import type { ThreadManager } from "../src/core/threadManager";
import type { EditorView } from "@codemirror/view";

function makeFakeElement(parent: FakeEl | null = null): FakeEl {
  return {
    parentElement: parent,
    contains(node: FakeEl | null) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
  };
}

interface FakeEl {
  parentElement: FakeEl | null;
  contains(node: FakeEl | null): boolean;
}

describe("resolveLineFromPointer", () => {
  const doc = Text.of([
    "# Heading",
    "",
    "> Callout quote",
    "",
    "| Col A | Col B |",
    "| --- | --- |",
    "| 1 | 2 |",
  ]);

  it("uses posAtCoords when it returns a valid offset", () => {
    const contentDOM = makeFakeElement();
    const view = {
      state: { doc },
      contentDOM: contentDOM as unknown as HTMLElement,
      posAtCoords: vi.fn(() => doc.line(3).from + 2),
      posAtDOM: vi.fn(() => 0),
    };

    const line = resolveLineFromPointer(view, 10, 20, null);
    expect(line).toBe(2);
    expect(view.posAtDOM).not.toHaveBeenCalled();
  });

  it("falls back to walking up posAtDOM when posAtCoords returns null (e.g. Live Preview table widget)", () => {
    const contentDOM = makeFakeElement();
    const tableWidget = makeFakeElement(contentDOM);
    const cellSpan = makeFakeElement(tableWidget);
    const view = {
      state: { doc },
      contentDOM: contentDOM as unknown as HTMLElement,
      posAtCoords: vi.fn(() => null),
      posAtDOM: vi.fn((el: unknown) => {
        if (el === cellSpan) throw new Error("not directly mapped");
        if (el === tableWidget) return doc.line(5).from;
        throw new Error("unmapped");
      }),
    };

    const line = resolveLineFromPointer(
      view,
      100,
      200,
      cellSpan as unknown as HTMLElement
    );
    expect(line).toBe(4);
    expect(view.posAtDOM).toHaveBeenCalledTimes(2);
  });

  it("clamps out-of-range offsets safely and handles throwing posAtCoords", () => {
    const contentDOM = makeFakeElement();
    const widget = makeFakeElement(contentDOM);
    const view = {
      state: { doc },
      contentDOM: contentDOM as unknown as HTMLElement,
      posAtCoords: vi.fn(() => {
        throw new Error("layout transient error");
      }),
      posAtDOM: vi.fn(() => doc.length + 50),
    };

    const line = resolveLineFromPointer(
      view,
      0,
      0,
      widget as unknown as HTMLElement
    );
    expect(line).toBe(doc.lines - 1);
  });

  it("returns null when both posAtCoords and target are unavailable", () => {
    const contentDOM = makeFakeElement();
    const outsideEl = makeFakeElement();
    const view = {
      state: { doc },
      contentDOM: contentDOM as unknown as HTMLElement,
      posAtCoords: vi.fn(() => null),
      posAtDOM: vi.fn(() => 0),
    };

    expect(
      resolveLineFromPointer(view, 0, 0, outsideEl as unknown as HTMLElement)
    ).toBeNull();
    expect(resolveLineFromPointer(view, 0, 0, null)).toBeNull();
  });
});

describe("shouldClearHoverOnMouseLeave", () => {
  function fakeTarget(matchedSelectors: string[]): HTMLElement {
    return {
      closest(sel: string) {
        const parts = sel.split(",").map((s) => s.trim());
        return parts.some((p) => matchedSelectors.includes(p))
          ? ({} as HTMLElement)
          : null;
      },
    } as unknown as HTMLElement;
  }

  it("keeps + Chat visible when leaving to null (DevTools / native context menu)", () => {
    expect(shouldClearHoverOnMouseLeave(null)).toBe(false);
  });

  it("keeps + Chat visible when moving into Obsidian menu or BlockMind widgets", () => {
    expect(shouldClearHoverOnMouseLeave(fakeTarget([".menu"]))).toBe(false);
    expect(
      shouldClearHoverOnMouseLeave(fakeTarget([".blockmind-add-bar"]))
    ).toBe(false);
    expect(
      shouldClearHoverOnMouseLeave(fakeTarget([".blockmind-widget-root"]))
    ).toBe(false);
  });

  it("allows clearing when moving to an unrelated workspace element", () => {
    expect(shouldClearHoverOnMouseLeave(fakeTarget([".workspace-leaf"]))).toBe(
      true
    );
  });
});

describe("AddThreadPillWidget", () => {
  const origDocument = globalThis.document;

  afterEach(() => {
    (globalThis as unknown as { document: unknown }).document = origDocument;
  });

  it("renders zero-jitter cm add bar and opens ephemeral composer with live block and selection quote", () => {
    const created: Array<{
      tag: string;
      className: string;
      type: string;
      title: string;
      innerHTML: string;
      contentEditable: string;
      children: unknown[];
      listeners: Map<string, Array<(e: unknown) => void>>;
      setAttribute: ReturnType<typeof vi.fn>;
      appendChild: (c: unknown) => unknown;
      addEventListener: (t: string, fn: (e: unknown) => void) => void;
    }> = [];

    (globalThis as unknown as { document: unknown }).document = {
      createElement: (tag: string) => {
        const el = {
          tag,
          className: "",
          type: "",
          title: "",
          innerHTML: "",
          contentEditable: "",
          children: [] as unknown[],
          listeners: new Map<string, Array<(e: unknown) => void>>(),
          setAttribute: vi.fn(),
          appendChild(c: unknown) {
            this.children.push(c);
            return c;
          },
          addEventListener(t: string, fn: (e: unknown) => void) {
            const arr = this.listeners.get(t) ?? [];
            arr.push(fn);
            this.listeners.set(t, arr);
          },
        };
        created.push(el);
        return el;
      },
    };

    const docText = "# Intro\n\nKV Cache saves recomputing historical keys.";
    const doc = Text.of(docText.split("\n"));
    const blocks = parseMarkdownBlocks(docText);
    const paraBlock = blocks[1];
    const openEphemeralComposer = vi.fn();
    const tm = { openEphemeralComposer } as unknown as ThreadManager;

    const widget = new AddThreadPillWidget(
      tm,
      "Day0.md",
      paraBlock.startLine,
      (d) => parseMarkdownBlocks(d.toString()),
      paraBlock,
      `add#Day0.md#${paraBlock.startLine}`
    );

    const view = {
      state: {
        doc,
        selection: {
          main: {
            empty: false,
            from: doc.line(3).from,
            to: doc.line(3).from + 8,
          },
        },
      },
    } as unknown as EditorView;

    const host = widget.toDOM(view) as unknown as (typeof created)[0];
    expect(host.className).toBe("blockmind-add-bar blockmind-cm-add-bar");
    expect(host.children).toHaveLength(1);

    const btn = host.children[0] as (typeof created)[0];
    expect(btn.className).toBe("blockmind-add-btn");
    expect(btn.innerHTML).toContain("Chat");

    const clickHandlers = btn.listeners.get("click") ?? [];
    expect(clickHandlers).toHaveLength(1);
    clickHandlers[0]({ preventDefault() {}, stopPropagation() {} });

    expect(openEphemeralComposer).toHaveBeenCalledTimes(1);
    expect(openEphemeralComposer).toHaveBeenCalledWith(
      "Day0.md",
      expect.objectContaining({
        type: "paragraph",
        startLine: paraBlock.startLine,
      }),
      { initialQuote: "KV Cache" }
    );
  });
});
