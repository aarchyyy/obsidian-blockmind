export interface GraphNodeData {
  id: string;
  projectId: string;
  label: string;
  mastery: "unassessed" | "learning" | "shaky" | "mastered";
  concepts: string[];
  updatedAt: string;
}

export interface GraphEdgeData {
  source: string;
  target: string;
  relation: "prerequisite" | "extends" | "contrasts" | "applies" | "shared-concept";
  reason?: string;
}

const REL_TEXT: Record<GraphEdgeData["relation"], string> = {
  prerequisite: "前置",
  extends: "延伸",
  contrasts: "对比",
  applies: "应用",
  "shared-concept": "同概念",
};

const MASTERY_COLOR: Record<GraphNodeData["mastery"], { fill: string; stroke: string }> = {
  shaky: { fill: "var(--bm-shaky-bg)", stroke: "var(--bm-shaky)" },
  learning: { fill: "var(--bm-learning-bg)", stroke: "var(--bm-learning)" },
  mastered: { fill: "var(--bm-mastered-bg)", stroke: "var(--bm-mastered)" },
  unassessed: { fill: "var(--bm-muted-bg)", stroke: "var(--bm-muted)" },
};

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function estimatePillWidth(label: string): number {
  let units = 0;
  for (const ch of label) {
    units += ch.charCodeAt(0) > 0x2e80 ? 11.2 : 6.8;
  }
  return Math.max(92, Math.min(182, Math.round(units + 24)));
}

/**
 * Clips a segment from `from` toward `to` so it stops cleanly on the border of `from`'s box.
 */
function clipFromBox(
  from: { x: number; y: number; w: number; h: number },
  to: { x: number; y: number },
  pad = 4
): { x: number; y: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) < 1e-3 && Math.abs(dy) < 1e-3) {
    return { x: from.x, y: from.y };
  }
  const halfW = from.w / 2 + pad;
  const halfH = from.h / 2 + pad;
  const tx = Math.abs(dx) > 1e-3 ? halfW / Math.abs(dx) : Infinity;
  const ty = Math.abs(dy) > 1e-3 ? halfH / Math.abs(dy) : Infinity;
  const t = Math.min(tx, ty, 0.45);
  return {
    x: from.x + dx * t,
    y: from.y + dy * t,
  };
}

/**
 * Deterministic lightweight force-relaxed layout + pure SVG renderer (zero runtime deps).
 */
export function renderConceptGraphSvg(
  nodes: GraphNodeData[],
  edges: GraphEdgeData[],
  selectedId: string | null
): string {
  if (nodes.length === 0) {
    return `<div class="empty-state">当前范围还没有知识节点。先在对话中学习并蒸馏几张知识卡吧。</div>`;
  }

  const width = 760;
  const height = Math.max(380, Math.min(580, 230 + nodes.length * 16));
  const cx = width / 2;
  const cy = height / 2;
  const rx = Math.min(width * 0.36, 260);
  const ry = Math.min(height * 0.35, 195);

  const layout = new Map<
    string,
    { x: number; y: number; w: number; h: number; short: string }
  >();
  nodes.forEach((n, idx) => {
    const angle = (2 * Math.PI * idx) / Math.max(1, nodes.length) - Math.PI / 2;
    const short = n.label.length > 18 ? `${n.label.slice(0, 17)}…` : n.label;
    layout.set(n.id, {
      x: cx + rx * Math.cos(angle),
      y: cy + ry * Math.sin(angle),
      w: estimatePillWidth(short),
      h: 30,
      short,
    });
  });

  // 48-step spring-repulsion relaxation for crisp non-overlapping layout
  const kRepel = 11500;
  const kSpring = 0.045;
  const idealDist = 165;
  for (let step = 0; step < 48; step++) {
    const forces = new Map<string, { fx: number; fy: number }>();
    for (const n of nodes) forces.set(n.id, { fx: 0, fy: 0 });

    for (let i = 0; i < nodes.length; i++) {
      const a = layout.get(nodes[i].id)!;
      for (let j = i + 1; j < nodes.length; j++) {
        const b = layout.get(nodes[j].id)!;
        const dx = b.x - a.x || 0.1;
        const dy = b.y - a.y || 0.1;
        const d2 = Math.max(500, dx * dx + dy * dy);
        const d = Math.sqrt(d2);
        const f = kRepel / d2;
        const ux = dx / d;
        const uy = dy / d;
        forces.get(nodes[i].id)!.fx -= ux * f;
        forces.get(nodes[i].id)!.fy -= uy * f;
        forces.get(nodes[j].id)!.fx += ux * f;
        forces.get(nodes[j].id)!.fy += uy * f;
      }
    }

    for (const e of edges) {
      const a = layout.get(e.source);
      const b = layout.get(e.target);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      const f = (d - idealDist) * kSpring;
      const ux = dx / d;
      const uy = dy / d;
      forces.get(e.source)!.fx += ux * f;
      forces.get(e.source)!.fy += uy * f;
      forces.get(e.target)!.fx -= ux * f;
      forces.get(e.target)!.fy -= uy * f;
    }

    for (const n of nodes) {
      const p = layout.get(n.id)!;
      const f = forces.get(n.id)!;
      f.fx += (cx - p.x) * 0.015;
      f.fy += (cy - p.y) * 0.015;
      const padX = p.w / 2 + 16;
      const padY = p.h / 2 + 16;
      p.x = Math.max(padX, Math.min(width - padX, p.x + Math.max(-18, Math.min(18, f.fx * 0.35))));
      p.y = Math.max(padY, Math.min(height - padY, p.y + Math.max(-18, Math.min(18, f.fy * 0.35))));
    }
  }

  const neighborIds = new Set<string>();
  if (selectedId) {
    neighborIds.add(selectedId);
    for (const e of edges) {
      if (e.source === selectedId) neighborIds.add(e.target);
      if (e.target === selectedId) neighborIds.add(e.source);
    }
  }

  const edgeSvg = edges
    .map((e) => {
      const a = layout.get(e.source);
      const b = layout.get(e.target);
      if (!a || !b) return "";
      const isHighlighted =
        !selectedId || e.source === selectedId || e.target === selectedId;
      const isShared = e.relation === "shared-concept";
      const start = clipFromBox(a, b, 3);
      const end = clipFromBox(b, a, isShared ? 3 : 7);
      const mx = (start.x + end.x) / 2;
      const my = (start.y + end.y) / 2;
      const relLabel =
        e.relation === "shared-concept" && e.reason
          ? e.reason.slice(0, 10)
          : REL_TEXT[e.relation];
      return `
        <g class="graph-edge ${isHighlighted ? "is-active" : "is-dim"} ${isShared ? "is-shared" : ""}">
          <line x1="${start.x.toFixed(1)}" y1="${start.y.toFixed(1)}" x2="${end.x.toFixed(1)}" y2="${end.y.toFixed(1)}" ${isShared ? 'stroke-dasharray="4 4"' : 'marker-end="url(#bm-arrow)"'} />
          <text x="${mx.toFixed(1)}" y="${(my - 4).toFixed(1)}" text-anchor="middle">${escapeXml(relLabel)}</text>
        </g>`;
    })
    .join("");

  const nodeSvg = nodes
    .map((n) => {
      const p = layout.get(n.id)!;
      const colors = MASTERY_COLOR[n.mastery] || MASTERY_COLOR.unassessed;
      const isSelected = selectedId === n.id;
      const isDim = Boolean(selectedId && !neighborIds.has(n.id));
      return `
        <g class="graph-node ${isSelected ? "is-selected" : ""} ${isDim ? "is-dim" : ""}" data-node-id="${escapeXml(n.id)}" transform="translate(${p.x.toFixed(1)}, ${p.y.toFixed(1)})">
          <title>${escapeXml(n.label)}</title>
          <rect x="${(-p.w / 2).toFixed(1)}" y="${(-p.h / 2).toFixed(1)}" width="${p.w.toFixed(1)}" height="${p.h}" rx="15" fill="${colors.fill}" stroke="${colors.stroke}" stroke-width="${isSelected ? "2.4" : "1.4"}" />
          <text x="0" y="4" text-anchor="middle">${escapeXml(p.short)}</text>
        </g>`;
    })
    .join("");

  return `
    <svg class="concept-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="概念依赖图谱">
      <defs>
        <marker id="bm-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--color-text-tertiary, #94a3b8)" />
        </marker>
      </defs>
      ${edgeSvg}
      ${nodeSvg}
    </svg>`;
}
