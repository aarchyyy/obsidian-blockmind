import { Text } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { resolveLineFromPointer } from "../src/editor/livePreviewExtension";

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
