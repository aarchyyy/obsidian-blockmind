import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import {
  GraphEdgeData,
  GraphNodeData,
  renderConceptGraphSvg,
} from "./graphRenderer";

type Mastery = "unassessed" | "learning" | "shaky" | "mastered";

interface CardSummary {
  cardId: string;
  projectId: string;
  coreQuestion: string;
  conciseAnswer: string;
  concepts: string[];
  misconceptions: string[];
  links: Array<{ targetCardId: string; relation: string; reason?: string }>;
  mastery: Mastery;
  customSections: string;
  sourcePath: string;
  updatedAt: string;
}

interface PresetInfo {
  id: string;
  label: string;
  description: string;
  profile: Record<string, unknown>;
}

interface WorkbenchState {
  initialTab?: "cards" | "graph" | "config";
  focusCardId?: string | null;
  scope: {
    mode: "fixed" | "global" | "local";
    vaultDir: string;
    dbPath: string;
    projectId: string;
    workspaceProjectId?: string | null;
    workspaceDir: string | null;
    isObsidianVault: boolean;
  };
  stats: { total: number; weak: number; vectors: number };
  masteryCounts?: Record<Mastery, number>;
  projects: Array<{
    projectId: string;
    total: number;
    weak: number;
    mastered: number;
    unassessed: number;
    updatedAt: string;
  }>;
  cards: CardSummary[];
  graph: { nodes: GraphNodeData[]; edges: GraphEdgeData[] };
  config: {
    homeDir: string;
    vaultPath: string;
    defaultStorageMode: "global" | "local";
    globalProfile: Record<string, unknown>;
    projectProfile: Record<string, unknown> | null;
    effectiveProfile: Record<string, unknown>;
    projectProfilePath: string | null;
  };
  presets: PresetInfo[];
  teachingStyles: Record<string, string>;
}

const MASTERY_LABELS: Record<Mastery, string> = {
  shaky: "待消化",
  learning: "一知半解",
  unassessed: "未评估",
  mastered: "已掌握",
};

const RELATION_TEXT: Record<string, string> = {
  prerequisite: "前置",
  extends: "延伸",
  contrasts: "对比",
  applies: "应用",
};

const app = new App({ name: "BlockMind Workbench", version: "0.3.0" }, {});

let state: WorkbenchState | null = null;
let activeTab: "cards" | "graph" | "config" = "cards";
let selectedCardId: string | null = null;
let selectedGraphNodeId: string | null = null;
let filterProjectId = "*";
let filterMastery: Mastery | "all" = "all";
let searchQuery = "";
let pendingDeleteId: string | null = null;
let editingCardId: string | null = null;
let showNewCardForm = false;
let configScope: "global" | "project" = "global";
let customProjectDir = "";
let draftProfile: Record<string, unknown> = {};
let draftVaultPath = "";
let draftDefaultStorage: "global" | "local" = "global";
let canMessage = false;
let canUpdateContext = false;
let toastTimer: number | null = null;

function esc(val: unknown): string {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(msg: string): void {
  const existing = document.getElementById("bm-toast");
  if (existing) existing.remove();
  const el = document.createElement("div");
  el.id = "bm-toast";
  el.className = "toast";
  el.textContent = msg;
  document.body.appendChild(el);
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.remove(), 2800);
}

function syncDraftFromState(): void {
  if (!state) return;
  draftVaultPath = state.config.vaultPath || "";
  draftDefaultStorage = state.config.defaultStorageMode || "global";
  if (state.scope.workspaceDir && !customProjectDir) {
    customProjectDir = state.scope.workspaceDir;
  }
  const base =
    configScope === "project" && state.config.projectProfile
      ? { ...state.config.effectiveProfile, ...state.config.projectProfile }
      : { ...state.config.effectiveProfile, ...state.config.globalProfile };
  draftProfile = JSON.parse(JSON.stringify(base));
}

function applyIncomingState(next: WorkbenchState, preserveSelection = true): void {
  state = next;
  if (next.initialTab && !preserveSelection) {
    activeTab = next.initialTab;
  }
  if (next.focusCardId) {
    selectedCardId = next.focusCardId;
    selectedGraphNodeId = next.focusCardId;
  }
  if (next.scope.projectId && !preserveSelection) {
    filterProjectId = next.scope.projectId;
  }
  if (
    !selectedCardId ||
    !next.cards.some((c) => c.cardId === selectedCardId)
  ) {
    selectedCardId = next.cards[0]?.cardId || null;
    editingCardId = null;
    pendingDeleteId = null;
  }
  if (
    !selectedGraphNodeId ||
    !next.graph.nodes.some((n) => n.id === selectedGraphNodeId)
  ) {
    selectedGraphNodeId = selectedCardId || next.graph.nodes[0]?.id || null;
  }
  if (next.scope.workspaceDir && !preserveSelection) {
    configScope = "project";
    customProjectDir = next.scope.workspaceDir;
  }
  syncDraftFromState();
  render();
}

async function refreshState(): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: "app_workbench_state",
      arguments: {
        ...(state?.scope.workspaceDir
          ? { workspace_path: state.scope.workspaceDir }
          : {}),
        project_id: filterProjectId,
        mastery: filterMastery,
        query: searchQuery,
      },
    });
    const sc = (res as { structuredContent?: WorkbenchState }).structuredContent;
    if (sc) applyIncomingState(sc, true);
  } catch (err) {
    showToast(`刷新失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function updateCardMastery(cardId: string, mastery: Mastery): Promise<void> {
  try {
    await app.callServerTool({
      name: "app_mutate_card",
      arguments: {
        action: "update",
        card_id: cardId,
        mastery,
        ...(state?.scope.workspaceDir
          ? { workspace_path: state.scope.workspaceDir }
          : {}),
      },
    });
    showToast(`已标记为「${MASTERY_LABELS[mastery]}」`);
    await refreshState();
  } catch (err) {
    showToast(`更新失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function saveEditedCard(cardId: string): Promise<void> {
  const qEl = document.getElementById("edit-card-q") as HTMLInputElement | null;
  const aEl = document.getElementById("edit-card-a") as HTMLTextAreaElement | null;
  const cEl = document.getElementById("edit-card-c") as HTMLInputElement | null;
  const mEl = document.getElementById("edit-card-m") as HTMLTextAreaElement | null;
  const sEl = document.getElementById("edit-card-s") as HTMLTextAreaElement | null;
  const coreQuestion = qEl?.value.trim() || "";
  const conciseAnswer = aEl?.value.trim() || "";
  if (!coreQuestion || !conciseAnswer) {
    showToast("核心问题与精炼结论均不能为空");
    return;
  }
  const concepts = (cEl?.value || "")
    .split(/[,，]/)
    .map((x) => x.trim())
    .filter(Boolean);
  const misconceptions = (mEl?.value || "")
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  const customSections = sEl?.value.trim() || "";

  try {
    const res = await app.callServerTool({
      name: "app_mutate_card",
      arguments: {
        action: "update",
        card_id: cardId,
        core_question: coreQuestion,
        concise_answer: conciseAnswer,
        concepts,
        misconceptions,
        custom_sections: customSections,
        ...(state?.scope.workspaceDir
          ? { workspace_path: state.scope.workspaceDir }
          : {}),
      },
    });
    if ((res as { isError?: boolean }).isError) {
      showToast("保存失败");
      return;
    }
    editingCardId = null;
    showToast("卡片已保存并同步");
    await refreshState();
  } catch (err) {
    showToast(`保存失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function createQuickCard(): Promise<void> {
  const qEl = document.getElementById("new-card-q") as HTMLInputElement | null;
  const aEl = document.getElementById("new-card-a") as HTMLTextAreaElement | null;
  const cEl = document.getElementById("new-card-c") as HTMLInputElement | null;
  const mEl = document.getElementById("new-card-m") as HTMLTextAreaElement | null;
  const coreQuestion = qEl?.value.trim() || "";
  const conciseAnswer = aEl?.value.trim() || "";
  if (!coreQuestion || !conciseAnswer) {
    showToast("请填写核心问题与精炼结论");
    return;
  }
  const concepts = (cEl?.value || "")
    .split(/[,，]/)
    .map((x) => x.trim())
    .filter(Boolean);
  const misconceptions = (mEl?.value || "")
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);

  try {
    const res = await app.callServerTool({
      name: "distill_qa",
      arguments: {
        core_question: coreQuestion,
        concise_answer: conciseAnswer,
        concepts,
        misconceptions,
        mastery: "learning",
        ...(filterProjectId && filterProjectId !== "*"
          ? { project_id: filterProjectId }
          : {}),
        ...(state?.scope.workspaceDir
          ? { workspace_path: state.scope.workspaceDir }
          : {}),
      },
    });
    const sc = (res as { structuredContent?: { card?: { cardId?: string } } })
      .structuredContent;
    showNewCardForm = false;
    if (sc?.card?.cardId) selectedCardId = sc.card.cardId;
    showToast("已新建知识卡");
    await refreshState();
  } catch (err) {
    showToast(`新建失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function deleteCard(cardId: string): Promise<void> {
  try {
    await app.callServerTool({
      name: "app_mutate_card",
      arguments: {
        action: "delete",
        card_id: cardId,
        ...(state?.scope.workspaceDir
          ? { workspace_path: state.scope.workspaceDir }
          : {}),
      },
    });
    showToast("已删除知识卡");
    pendingDeleteId = null;
    editingCardId = null;
    selectedCardId = null;
    await refreshState();
  } catch (err) {
    showToast(`删除失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function attachCardToContext(card: CardSummary): Promise<void> {
  if (!canUpdateContext) return;
  const text = [
    `[BlockMind 知识卡 ${card.cardId} | 项目: ${card.projectId} | 掌握度: ${MASTERY_LABELS[card.mastery]}]`,
    `核心问题: ${card.coreQuestion}`,
    `精炼结论: ${card.conciseAnswer}`,
    card.concepts.length ? `关键概念: ${card.concepts.join(", ")}` : "",
    card.misconceptions.length
      ? `历史易错点: ${card.misconceptions.join("; ")}`
      : "",
    card.customSections ? `\n${card.customSections}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  await app.updateModelContext({
    content: [
      {
        type: "text",
        text,
        _meta: {
          "com.google.antigravity/ui": {
            label: `知识卡: ${card.coreQuestion.slice(0, 24)}`,
          },
        },
      } as unknown as { type: "text"; text: string },
    ],
  });
  showToast("已注入到下一条对话上下文");
}

async function sendPromptToChat(text: string): Promise<void> {
  if (!canMessage) return;
  await app.sendMessage({
    role: "user",
    content: [{ type: "text", text }],
  });
  showToast("已发送到当前对话");
}

async function saveConfig(): Promise<void> {
  const targetWorkspace =
    configScope === "project"
      ? (customProjectDir.trim() || state?.scope.workspaceDir || "")
      : state?.scope.workspaceDir || "";
  if (configScope === "project" && !targetWorkspace) {
    showToast("请先填写目标项目目录路径");
    return;
  }
  try {
    const res = await app.callServerTool({
      name: "app_save_config",
      arguments: {
        scope: configScope,
        ...(targetWorkspace ? { workspace_path: targetWorkspace } : {}),
        ...(configScope === "global"
          ? {
              vault_path: draftVaultPath,
              default_storage_mode: draftDefaultStorage,
            }
          : {}),
        profile: draftProfile,
      },
    });
    const out = res as { isError?: boolean; content?: Array<{ text?: string }> };
    if (out.isError) {
      showToast(out.content?.[0]?.text || "保存失败");
      return;
    }
    showToast(
      configScope === "global"
        ? "已保存全局学习配置"
        : "已保存项目 .blockmind.json"
    );
    await refreshState();
  } catch (err) {
    showToast(`保存失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function renderCardsTab(st: WorkbenchState): string {
  const selected =
    st.cards.find((c) => c.cardId === selectedCardId) || st.cards[0] || null;
  const counts = st.masteryCounts || {
    shaky: 0,
    learning: 0,
    unassessed: 0,
    mastered: 0,
  };
  const totalAcrossAll = st.projects.reduce((s, p) => s + p.total, 0);
  const masteryOptions: Array<{ key: Mastery | "all"; label: string }> = [
    { key: "all", label: `全部 (${st.stats.total})` },
    { key: "shaky", label: `待消化 (${counts.shaky})` },
    { key: "learning", label: `一知半解 (${counts.learning})` },
    { key: "unassessed", label: `未评估 (${counts.unassessed})` },
    { key: "mastered", label: `已掌握 (${counts.mastered})` },
  ];

  const hasFilters = Boolean(searchQuery) || filterMastery !== "all";
  const emptyAction =
    hasFilters
      ? `<div style="margin-top:8px"><button class="btn" id="bm-clear-filters-btn">清空搜索与筛选</button></div>`
      : filterProjectId !== "*" && totalAcrossAll > 0
        ? `<div style="margin-top:8px"><button class="btn btn-primary" id="bm-switch-all-projects">查看全部项目 (${totalAcrossAll} 张卡)</button></div>`
        : "";

  const listHtml =
    st.cards.length === 0
      ? `<div class="empty-state">当前视图暂无知识卡。可点击右上角「+ 新建卡片」或在对话中用 <code>blockmind-distill</code> 沉淀。${emptyAction}</div>`
      : st.cards
          .map(
            (c) => `
          <div class="card-item ${selected?.cardId === c.cardId ? "is-selected" : ""}" data-select-card="${esc(c.cardId)}">
            <div class="card-head">
              <div class="card-q">${esc(c.coreQuestion)}</div>
              <span class="mastery-tag m-${esc(c.mastery)}">${MASTERY_LABELS[c.mastery]}</span>
            </div>
            <div class="chips">
              <span class="chip">${esc(c.projectId)}</span>
              ${c.concepts
                .slice(0, 4)
                .map((con) => `<span class="chip">${esc(con)}</span>`)
                .join("")}
            </div>
          </div>`
          )
          .join("");

  let detailHtml = `<div class="empty-state">选择左侧知识卡查看详情，或点击「+ 新建卡片」手动添加</div>`;
  if (showNewCardForm) {
    detailHtml = `
      <div class="detail-panel">
        <div class="card-head">
          <div class="card-q" style="font-size:14px">新建知识卡</div>
          <span class="badge">${esc(filterProjectId === "*" ? "vault" : filterProjectId)}</span>
        </div>
        <div class="field" style="margin-top:8px">
          <label>核心问题 *</label>
          <input id="new-card-q" type="text" placeholder="例：为什么 SQLite WAL 模式能减少读写阻塞？" />
        </div>
        <div class="field">
          <label>精炼结论 *</label>
          <textarea id="new-card-a" rows="3" placeholder="2-4 句讲清核心机理与关键边界..."></textarea>
        </div>
        <div class="field">
          <label>关键概念（逗号分隔）</label>
          <input id="new-card-c" type="text" placeholder="SQLite, WAL, 并发读写" />
        </div>
        <div class="field">
          <label>易错点（每行一条，可选）</label>
          <textarea id="new-card-m" rows="2" placeholder="误以为 WAL 支持多写并发"></textarea>
        </div>
        <div class="action-bar">
          <button class="btn btn-primary" id="new-card-submit">保存卡片</button>
          <button class="btn" id="new-card-cancel">取消</button>
        </div>
      </div>`;
  } else if (selected && editingCardId === selected.cardId) {
    detailHtml = `
      <div class="detail-panel">
        <div class="card-head">
          <div class="card-q" style="font-size:14px">编辑知识卡</div>
          <span class="badge">${esc(selected.cardId)}</span>
        </div>
        <div class="field" style="margin-top:8px">
          <label>核心问题</label>
          <input id="edit-card-q" type="text" value="${esc(selected.coreQuestion)}" />
        </div>
        <div class="field">
          <label>精炼结论</label>
          <textarea id="edit-card-a" rows="4">${esc(selected.conciseAnswer)}</textarea>
        </div>
        <div class="field">
          <label>关键概念（逗号分隔）</label>
          <input id="edit-card-c" type="text" value="${esc(selected.concepts.join(", "))}" />
        </div>
        <div class="field">
          <label>易错与盲点（每行一条）</label>
          <textarea id="edit-card-m" rows="3">${esc(selected.misconceptions.join("\n"))}</textarea>
        </div>
        <div class="field">
          <label>自定义模板小节 (Markdown)</label>
          <textarea id="edit-card-s" rows="3">${esc(selected.customSections)}</textarea>
        </div>
        <div class="action-bar">
          <button class="btn btn-primary" data-save-edit="${esc(selected.cardId)}">保存修改</button>
          <button class="btn" id="cancel-edit-btn">取消</button>
        </div>
      </div>`;
  } else if (selected) {
    const deleteControls =
      pendingDeleteId === selected.cardId
        ? `<button class="btn btn-danger" data-confirm-delete="${esc(selected.cardId)}">确认永久删除</button>
           <button class="btn" id="cancel-delete-btn">取消</button>`
        : `<button class="btn btn-danger" data-arm-delete="${esc(selected.cardId)}">删除</button>`;

    detailHtml = `
      <div class="detail-panel">
        <div class="card-head">
          <div class="card-q" style="font-size:14px">${esc(selected.coreQuestion)}</div>
          <span class="badge">${esc(selected.cardId)}</span>
        </div>

        <div class="detail-section">
          <div class="detail-label">掌握度</div>
          <div class="pill-row" style="margin-bottom:0">
            ${(["shaky", "learning", "unassessed", "mastered"] as Mastery[])
              .map(
                (m) =>
                  `<button class="pill ${selected.mastery === m ? "is-active" : ""}" data-set-mastery="${m}" data-card-id="${esc(selected.cardId)}">${MASTERY_LABELS[m]}</button>`
              )
              .join("")}
          </div>
        </div>

        <div class="detail-section">
          <div class="detail-label">精炼结论</div>
          <div class="detail-body">${esc(selected.conciseAnswer)}</div>
        </div>

        ${
          selected.concepts.length > 0
            ? `<div class="detail-section">
                <div class="detail-label">关键概念</div>
                <div class="chips">${selected.concepts.map((c) => `<span class="chip">${esc(c)}</span>`).join("")}</div>
              </div>`
            : ""
        }

        ${
          selected.misconceptions.length > 0
            ? `<div class="detail-section">
                <div class="detail-label">易错与盲点</div>
                <ul style="margin:4px 0 0 18px;padding:0">
                  ${selected.misconceptions.map((m) => `<li>${esc(m)}</li>`).join("")}
                </ul>
              </div>`
            : ""
        }

        ${
          selected.links.length > 0
            ? `<div class="detail-section">
                <div class="detail-label">关联旧知</div>
                <div class="chips">
                  ${selected.links
                    .map(
                      (l) =>
                        `<button class="pill" data-select-card="${esc(l.targetCardId)}" title="${esc(l.reason || l.targetCardId)}">[${esc(RELATION_TEXT[l.relation] || l.relation)}] ${esc(l.targetCardId)}</button>`
                    )
                    .join("")}
                </div>
              </div>`
            : ""
        }

        ${
          selected.customSections
            ? `<div class="detail-section">
                <div class="detail-label">自定义模板小节</div>
                <div class="detail-body">${esc(selected.customSections)}</div>
              </div>`
            : ""
        }

        <div class="action-bar">
          ${
            canUpdateContext
              ? `<button class="btn btn-primary" data-attach-card="${esc(selected.cardId)}">注入当前对话</button>`
              : ""
          }
          ${
            canMessage
              ? `<button class="btn" data-quiz-card="${esc(selected.cardId)}">发起掌握度抽查</button>
                 <button class="btn" data-bridge-card="${esc(selected.cardId)}">以旧带新深挖</button>`
              : ""
          }
          <button class="btn" data-start-edit="${esc(selected.cardId)}">编辑</button>
          ${deleteControls}
        </div>
      </div>`;
  }

  return `
    <div class="toolbar">
      <input id="bm-search" class="search-input" type="text" placeholder="搜索问题、结论、概念或易错点..." value="${esc(searchQuery)}" />
      <button class="btn" id="bm-search-btn">筛选</button>
      ${hasFilters ? `<button class="btn" id="bm-clear-filters-btn">清空</button>` : ""}
      <button class="btn btn-primary" id="bm-new-card-btn">+ 新建卡片</button>
    </div>
    <div class="pill-row">
      ${masteryOptions
        .map(
          (o) =>
            `<button class="pill ${filterMastery === o.key ? "is-active" : ""}" data-filter-mastery="${o.key}">${esc(o.label)}</button>`
        )
        .join("")}
    </div>
    <div class="split">
      <div class="card-list">${listHtml}</div>
      <div>${detailHtml}</div>
    </div>`;
}

function renderGraphTab(st: WorkbenchState): string {
  const svg = renderConceptGraphSvg(
    st.graph.nodes,
    st.graph.edges,
    selectedGraphNodeId
  );
  const focused = st.cards.find((c) => c.cardId === selectedGraphNodeId) || null;
  const inspector = focused
    ? `
      <div class="graph-inspector">
        <div class="card-head">
          <strong>${esc(focused.coreQuestion)}</strong>
          <span class="mastery-tag m-${esc(focused.mastery)}">${MASTERY_LABELS[focused.mastery]}</span>
        </div>
        <div style="margin-top:6px;color:var(--bm-text-2)">${esc(focused.conciseAnswer.slice(0, 180))}</div>
        <div class="action-bar">
          <button class="btn" data-jump-card="${esc(focused.cardId)}">查看完整卡片</button>
          ${
            canMessage
              ? `<button class="btn btn-primary" data-review-chain="${esc(focused.cardId)}">按此概念链复盘</button>`
              : ""
          }
        </div>
      </div>`
    : "";

  return `
    <div class="pill-row">
      <span class="mastery-tag m-shaky">● 待消化</span>
      <span class="mastery-tag m-learning">● 一知半解</span>
      <span class="mastery-tag m-unassessed">● 未评估</span>
      <span class="mastery-tag m-mastered">● 已掌握</span>
      <span class="badge">节点 ${st.graph.nodes.length} · 边 ${st.graph.edges.length}</span>
    </div>
    <div class="graph-wrap">${svg}</div>
    ${inspector}`;
}

function renderConfigTab(st: WorkbenchState): string {
  const activePreset = String(draftProfile.preset || "general");
  const activeStyle = String(draftProfile.teachingStyle || "bridge-first");
  const cardTpl = (draftProfile.cardTemplate as {
    extraSections?: Array<{ heading: string; prompt: string; required?: boolean }>;
    customDistillPrompt?: string;
    defaultTags?: string[];
  }) || { extraSections: [] };
  const extraSections = Array.isArray(cardTpl.extraSections)
    ? cardTpl.extraSections
    : [];
  const defaultTagsText = Array.isArray(cardTpl.defaultTags)
    ? cardTpl.defaultTags.join(", ")
    : "";

  return `
    <div class="pill-row">
      <button class="pill ${configScope === "global" ? "is-active" : ""}" data-config-scope="global">个人全局默认 (~/.blockmind)</button>
      <button class="pill ${configScope === "project" ? "is-active" : ""}" data-config-scope="project">项目覆写 (.blockmind.json)</button>
      <span class="badge">当前生效库: ${esc(st.scope.vaultDir)}</span>
    </div>

    <div class="detail-label">场景预设（一键切换教学与卡片模板）</div>
    <div class="preset-grid">
      ${st.presets
        .map(
          (p) => `
        <button class="preset-card ${activePreset === p.id ? "is-active" : ""}" data-apply-preset="${esc(p.id)}">
          <div class="preset-title">${esc(p.label)}</div>
          <div class="preset-desc">${esc(p.description)}</div>
        </button>`
        )
        .join("")}
    </div>

    ${
      configScope === "global"
        ? `
      <div class="form-grid">
        <div class="field">
          <label>全局知识库路径（可填已有 Obsidian Vault 路径实现双向互通）</label>
          <input id="cfg-vault-path" type="text" value="${esc(draftVaultPath)}" />
        </div>
        <div class="field">
          <label>默认存储策略</label>
          <select id="cfg-default-storage">
            <option value="global" ${draftDefaultStorage === "global" ? "selected" : ""}>全局知识库（推荐，不污染 Git）</option>
            <option value="local" ${draftDefaultStorage === "local" ? "selected" : ""}>项目本地目录</option>
          </select>
        </div>
      </div>`
        : `
      <div class="form-grid">
        <div class="field">
          <label>目标项目根目录路径（写入该目录的 .blockmind.json）</label>
          <input id="cfg-project-dir" type="text" placeholder="/path/to/your/project" value="${esc(customProjectDir)}" />
        </div>
        <div class="field">
          <label>本项目存储模式</label>
          <select id="cfg-project-storage">
            <option value="global" ${draftProfile.storage !== "local" ? "selected" : ""}>跟随全局库（按项目分组，支持跨项目召回）</option>
            <option value="local" ${draftProfile.storage === "local" ? "selected" : ""}>项目本地存储（_ai_threads/_knowledge）</option>
          </select>
        </div>
      </div>`
    }

    <div class="form-grid">
      <div class="field">
        <label>教学风格</label>
        <select id="cfg-style">
          ${Object.entries(st.teachingStyles)
            .map(
              ([k, label]) =>
                `<option value="${esc(k)}" ${activeStyle === k ? "selected" : ""}>${esc(label)}</option>`
            )
            .join("")}
        </select>
      </div>
      <div class="field">
        <label>召回条数 (recallTopK: 1-8)</label>
        <input id="cfg-topk" type="number" min="1" max="8" value="${esc(draftProfile.recallTopK ?? 4)}" />
      </div>
      <div class="field">
        <label>薄弱卡加权 (weakCardBoost: 1.0-2.5)</label>
        <input id="cfg-weak-boost" type="number" step="0.05" min="1" max="2.5" value="${esc(draftProfile.weakCardBoost ?? 1.35)}" />
      </div>
    </div>

    <div class="field">
      <label>蒸馏侧重点 (distillFocus)</label>
      <input id="cfg-distill-focus" type="text" value="${esc(draftProfile.distillFocus || "")}" />
    </div>

    <div class="field">
      <label>补充衔接指令 (customBridgeInstruction，留空则清除)</label>
      <textarea id="cfg-bridge-inst" rows="2">${esc(draftProfile.customBridgeInstruction || "")}</textarea>
    </div>

    <div class="form-grid">
      <div class="field">
        <label>自定义蒸馏指令 (cardTemplate.customDistillPrompt)</label>
        <input id="cfg-distill-prompt" type="text" placeholder="可选：额外要求蒸馏时如何提炼" value="${esc(cardTpl.customDistillPrompt || "")}" />
      </div>
      <div class="field">
        <label>默认概念标签（逗号分隔，自动附加到新卡）</label>
        <input id="cfg-default-tags" type="text" placeholder="如：DistributedSystems, Raft" value="${esc(defaultTagsText)}" />
      </div>
    </div>

    <div class="checkbox-row">
      <input id="cfg-auto-bridge" type="checkbox" ${draftProfile.autoBridge !== false ? "checked" : ""} />
      <label for="cfg-auto-bridge">学习语境下自动召回旧卡以旧带新（日常编码静默不触发）</label>
    </div>
    <div class="checkbox-row">
      <input id="cfg-auto-suggest" type="checkbox" ${draftProfile.autoSuggestDistill !== false ? "checked" : ""} />
      <label for="cfg-auto-suggest">深入讲解结束后轻提示沉淀为知识卡</label>
    </div>

    <div class="detail-section">
      <div class="detail-label" style="display:flex;justify-content:space-between;align-items:center">
        <span>自定义知识卡附加小节模板</span>
        <button class="btn" id="cfg-add-section">+ 新增小节</button>
      </div>
      ${
        extraSections.length === 0
          ? `<div style="color:var(--bm-text-3);font-size:12px;margin:6px 0">当前无附加小节，仅保留标准 4 段结构（核心问题 / 精炼结论 / 关键概念 / 易错点）。</div>`
          : extraSections
              .map(
                (sec, idx) => `
              <div class="section-row">
                <input type="text" data-sec-heading="${idx}" placeholder="## 小节标题" value="${esc(sec.heading)}" />
                <input type="text" data-sec-prompt="${idx}" placeholder="告诉 Agent 这一节要总结什么..." value="${esc(sec.prompt)}" />
                <button class="btn btn-danger" data-sec-remove="${idx}">删</button>
              </div>`
              )
              .join("")
      }
    </div>

    <div class="action-bar">
      <button class="btn btn-primary" id="cfg-save-btn">保存配置</button>
    </div>`;
}

function render(): void {
  const root = document.getElementById("root");
  if (!root) return;
  if (!state) {
    root.innerHTML = `<div class="shell"><div class="content"><div class="empty-state">正在连接 BlockMind 知识引擎...</div></div></div>`;
    return;
  }

  const st = state;
  const modeLabel =
    st.scope.mode === "local"
      ? st.scope.isObsidianVault
        ? "Obsidian 本地库"
        : "项目本地库"
      : st.scope.isObsidianVault
        ? "全局 · Obsidian 互通"
        : "全局个人库";

  // Ensure active workspace project is always selectable in dropdown even with 0 cards
  const projectOptions = [...st.projects];
  if (
    st.scope.workspaceProjectId &&
    !projectOptions.some((p) => p.projectId === st.scope.workspaceProjectId)
  ) {
    projectOptions.unshift({
      projectId: st.scope.workspaceProjectId,
      total: 0,
      weak: 0,
      mastered: 0,
      unassessed: 0,
      updatedAt: "",
    });
  }

  const bodyHtml =
    activeTab === "cards"
      ? renderCardsTab(st)
      : activeTab === "graph"
        ? renderGraphTab(st)
        : renderConfigTab(st);

  root.innerHTML = `
    <div class="shell">
      <div class="topbar">
        <div class="brand">
          <span class="brand-dot"></span>
          <span>BlockMind</span>
          <span class="badge">${esc(modeLabel)}</span>
        </div>
        <div class="topbar-controls">
          <select id="bm-project-select" title="按项目筛选">
            <option value="*" ${filterProjectId === "*" ? "selected" : ""}>全部项目 (${st.projects.reduce((s, p) => s + p.total, 0)})</option>
            ${projectOptions
              .map(
                (p) =>
                  `<option value="${esc(p.projectId)}" ${filterProjectId === p.projectId ? "selected" : ""}>${esc(p.projectId)} (${p.total}${p.projectId === st.scope.workspaceProjectId ? " · 当前" : ""})</option>`
              )
              .join("")}
          </select>
          <button class="btn" id="bm-refresh-btn">同步刷新</button>
        </div>
      </div>
      <div class="tabs">
        <button class="tab-btn ${activeTab === "cards" ? "is-active" : ""}" data-tab="cards">知识卡库 (${st.stats.total})</button>
        <button class="tab-btn ${activeTab === "graph" ? "is-active" : ""}" data-tab="graph">概念图谱</button>
        <button class="tab-btn ${activeTab === "config" ? "is-active" : ""}" data-tab="config">定制配置</button>
      </div>
      <div class="content">${bodyHtml}</div>
    </div>`;

  bindEvents();
}

function captureConfigInputs(): void {
  const vaultInput = document.getElementById("cfg-vault-path") as HTMLInputElement | null;
  if (vaultInput) draftVaultPath = vaultInput.value.trim();
  const defStorage = document.getElementById("cfg-default-storage") as HTMLSelectElement | null;
  if (defStorage) draftDefaultStorage = defStorage.value === "local" ? "local" : "global";
  const projDirInput = document.getElementById("cfg-project-dir") as HTMLInputElement | null;
  if (projDirInput) customProjectDir = projDirInput.value.trim();
  const projStorage = document.getElementById("cfg-project-storage") as HTMLSelectElement | null;
  if (projStorage) draftProfile.storage = projStorage.value === "local" ? "local" : "global";
  const styleEl = document.getElementById("cfg-style") as HTMLSelectElement | null;
  if (styleEl) draftProfile.teachingStyle = styleEl.value;
  const topkEl = document.getElementById("cfg-topk") as HTMLInputElement | null;
  if (topkEl) draftProfile.recallTopK = Number(topkEl.value) || 4;
  const boostEl = document.getElementById("cfg-weak-boost") as HTMLInputElement | null;
  if (boostEl) draftProfile.weakCardBoost = Number(boostEl.value) || 1.35;
  const focusEl = document.getElementById("cfg-distill-focus") as HTMLInputElement | null;
  if (focusEl) draftProfile.distillFocus = focusEl.value.trim();
  const bridgeEl = document.getElementById("cfg-bridge-inst") as HTMLTextAreaElement | null;
  if (bridgeEl) {
    const val = bridgeEl.value.trim();
    if (val) draftProfile.customBridgeInstruction = val;
    else delete draftProfile.customBridgeInstruction;
  }
  const autoBridgeEl = document.getElementById("cfg-auto-bridge") as HTMLInputElement | null;
  if (autoBridgeEl) draftProfile.autoBridge = autoBridgeEl.checked;
  const autoSugEl = document.getElementById("cfg-auto-suggest") as HTMLInputElement | null;
  if (autoSugEl) draftProfile.autoSuggestDistill = autoSugEl.checked;

  const tpl = {
    ...((draftProfile.cardTemplate as Record<string, unknown>) || {}),
  };
  const promptEl = document.getElementById("cfg-distill-prompt") as HTMLInputElement | null;
  if (promptEl) {
    const val = promptEl.value.trim();
    if (val) tpl.customDistillPrompt = val;
    else delete tpl.customDistillPrompt;
  }
  const tagsEl = document.getElementById("cfg-default-tags") as HTMLInputElement | null;
  if (tagsEl) {
    const tags = tagsEl.value
      .split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (tags.length > 0) tpl.defaultTags = tags;
    else delete tpl.defaultTags;
  }

  const headings = document.querySelectorAll<HTMLInputElement>("[data-sec-heading]");
  const sections: Array<{ heading: string; prompt: string }> = [];
  headings.forEach((hEl) => {
    const idx = hEl.dataset.secHeading!;
    const pEl = document.querySelector<HTMLInputElement>(`[data-sec-prompt="${idx}"]`);
    const heading = hEl.value.trim();
    if (heading) {
      sections.push({ heading, prompt: pEl?.value.trim() || "" });
    }
  });
  tpl.extraSections = sections;
  draftProfile.cardTemplate = tpl;
}

function bindEvents(): void {
  document.querySelectorAll<HTMLElement>("[data-tab]").forEach((btn) => {
    btn.onclick = () => {
      if (activeTab === "config") captureConfigInputs();
      activeTab = btn.dataset.tab as "cards" | "graph" | "config";
      pendingDeleteId = null;
      render();
    };
  });

  const projSel = document.getElementById("bm-project-select") as HTMLSelectElement | null;
  if (projSel) {
    projSel.onchange = () => {
      filterProjectId = projSel.value;
      void refreshState();
    };
  }

  const refreshBtn = document.getElementById("bm-refresh-btn");
  if (refreshBtn) refreshBtn.onclick = () => void refreshState();

  const searchInput = document.getElementById("bm-search") as HTMLInputElement | null;
  const searchBtn = document.getElementById("bm-search-btn");
  if (searchInput && searchBtn) {
    const runSearch = () => {
      searchQuery = searchInput.value.trim();
      void refreshState();
    };
    searchBtn.onclick = runSearch;
    searchInput.onkeydown = (e) => {
      if (e.key === "Enter") runSearch();
    };
  }

  const clearFiltersBtn = document.getElementById("bm-clear-filters-btn");
  if (clearFiltersBtn) {
    clearFiltersBtn.onclick = () => {
      searchQuery = "";
      filterMastery = "all";
      void refreshState();
    };
  }

  const switchAllBtn = document.getElementById("bm-switch-all-projects");
  if (switchAllBtn) {
    switchAllBtn.onclick = () => {
      filterProjectId = "*";
      void refreshState();
    };
  }

  const newCardBtn = document.getElementById("bm-new-card-btn");
  if (newCardBtn) {
    newCardBtn.onclick = () => {
      showNewCardForm = true;
      editingCardId = null;
      pendingDeleteId = null;
      render();
    };
  }
  const newCancel = document.getElementById("new-card-cancel");
  if (newCancel) {
    newCancel.onclick = () => {
      showNewCardForm = false;
      render();
    };
  }
  const newSubmit = document.getElementById("new-card-submit");
  if (newSubmit) newSubmit.onclick = () => void createQuickCard();

  document.querySelectorAll<HTMLElement>("[data-filter-mastery]").forEach((el) => {
    el.onclick = () => {
      filterMastery = el.dataset.filterMastery as Mastery | "all";
      void refreshState();
    };
  });

  document.querySelectorAll<HTMLElement>("[data-select-card]").forEach((el) => {
    el.onclick = () => {
      selectedCardId = el.dataset.selectCard || null;
      showNewCardForm = false;
      editingCardId = null;
      pendingDeleteId = null;
      render();
    };
  });

  document.querySelectorAll<HTMLElement>("[data-set-mastery]").forEach((el) => {
    el.onclick = () => {
      const cid = el.dataset.cardId!;
      const m = el.dataset.setMastery as Mastery;
      void updateCardMastery(cid, m);
    };
  });

  document.querySelectorAll<HTMLElement>("[data-start-edit]").forEach((el) => {
    el.onclick = () => {
      editingCardId = el.dataset.startEdit || null;
      pendingDeleteId = null;
      render();
    };
  });
  const cancelEdit = document.getElementById("cancel-edit-btn");
  if (cancelEdit) {
    cancelEdit.onclick = () => {
      editingCardId = null;
      render();
    };
  }
  document.querySelectorAll<HTMLElement>("[data-save-edit]").forEach((el) => {
    el.onclick = () => void saveEditedCard(el.dataset.saveEdit!);
  });

  document.querySelectorAll<HTMLElement>("[data-attach-card]").forEach((el) => {
    el.onclick = () => {
      const card = state?.cards.find((c) => c.cardId === el.dataset.attachCard);
      if (card) void attachCardToContext(card);
    };
  });

  document.querySelectorAll<HTMLElement>("[data-quiz-card]").forEach((el) => {
    el.onclick = () => {
      const card = state?.cards.find((c) => c.cardId === el.dataset.quizCard);
      if (card) {
        void sendPromptToChat(
          `请使用 blockmind-quiz 技能，针对知识卡 [${card.cardId}]「${card.coreQuestion}」对我进行一次掌握度抽查。`
        );
      }
    };
  });

  document.querySelectorAll<HTMLElement>("[data-bridge-card]").forEach((el) => {
    el.onclick = () => {
      const card = state?.cards.find((c) => c.cardId === el.dataset.bridgeCard);
      if (card) {
        void sendPromptToChat(
          `请使用 blockmind-study 技能，基于知识卡 [${card.cardId}]「${card.coreQuestion}」帮我以旧带新深入剖析并延伸相邻概念。`
        );
      }
    };
  });

  document.querySelectorAll<HTMLElement>("[data-arm-delete]").forEach((el) => {
    el.onclick = () => {
      pendingDeleteId = el.dataset.armDelete || null;
      render();
    };
  });
  const cancelDel = document.getElementById("cancel-delete-btn");
  if (cancelDel) {
    cancelDel.onclick = () => {
      pendingDeleteId = null;
      render();
    };
  }
  document.querySelectorAll<HTMLElement>("[data-confirm-delete]").forEach((el) => {
    el.onclick = () => void deleteCard(el.dataset.confirmDelete!);
  });

  document.querySelectorAll<SVGElement>("[data-node-id]").forEach((el) => {
    el.onclick = () => {
      selectedGraphNodeId = el.dataset.nodeId || null;
      render();
    };
  });

  document.querySelectorAll<HTMLElement>("[data-jump-card]").forEach((el) => {
    el.onclick = () => {
      selectedCardId = el.dataset.jumpCard || null;
      activeTab = "cards";
      render();
    };
  });

  document.querySelectorAll<HTMLElement>("[data-review-chain]").forEach((el) => {
    el.onclick = () => {
      const cid = el.dataset.reviewChain!;
      void sendPromptToChat(
        `请使用 blockmind-review 技能，追踪知识卡 [${cid}] 的前置依赖与后续概念链，帮我梳理复盘路线。`
      );
    };
  });

  document.querySelectorAll<HTMLElement>("[data-config-scope]").forEach((el) => {
    el.onclick = () => {
      captureConfigInputs();
      configScope = el.dataset.configScope === "project" ? "project" : "global";
      syncDraftFromState();
      render();
    };
  });

  document.querySelectorAll<HTMLElement>("[data-apply-preset]").forEach((el) => {
    el.onclick = () => {
      const pid = el.dataset.applyPreset!;
      const preset = state?.presets.find((p) => p.id === pid);
      if (preset) {
        draftProfile = { ...draftProfile, ...JSON.parse(JSON.stringify(preset.profile)) };
        render();
      }
    };
  });

  const addSecBtn = document.getElementById("cfg-add-section");
  if (addSecBtn) {
    addSecBtn.onclick = () => {
      captureConfigInputs();
      const tpl = (draftProfile.cardTemplate as {
        extraSections?: Array<{ heading: string; prompt: string }>;
      }) || { extraSections: [] };
      const list = Array.isArray(tpl.extraSections) ? [...tpl.extraSections] : [];
      list.push({ heading: "## 自定义小节", prompt: "补充本小节要点" });
      draftProfile.cardTemplate = { ...tpl, extraSections: list };
      render();
    };
  }

  document.querySelectorAll<HTMLElement>("[data-sec-remove]").forEach((el) => {
    el.onclick = () => {
      captureConfigInputs();
      const idx = Number(el.dataset.secRemove);
      const tpl = (draftProfile.cardTemplate as {
        extraSections?: Array<{ heading: string; prompt: string }>;
      }) || { extraSections: [] };
      const list = Array.isArray(tpl.extraSections) ? [...tpl.extraSections] : [];
      list.splice(idx, 1);
      draftProfile.cardTemplate = { ...tpl, extraSections: list };
      render();
    };
  });

  const saveBtn = document.getElementById("cfg-save-btn");
  if (saveBtn) {
    saveBtn.onclick = () => {
      captureConfigInputs();
      void saveConfig();
    };
  }
}

// Register MCP App handlers BEFORE connect()
app.ontoolinput = () => {
  render();
};

app.ontoolresult = (result) => {
  const sc = (result as { structuredContent?: WorkbenchState }).structuredContent;
  if (sc && sc.scope && Array.isArray(sc.cards)) {
    applyIncomingState(sc, false);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot(): Promise<void> {
  render();
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
    canMessage = Boolean(caps && caps.message);
    canUpdateContext = Boolean(caps && caps.updateModelContext);
    if (!state) {
      await refreshState();
    } else {
      render();
    }
  } catch (err) {
    const root = document.getElementById("root");
    if (root) {
      root.innerHTML = `<div class="shell"><div class="content"><div class="empty-state">MCP App 初始化失败：${esc(err instanceof Error ? err.message : String(err))}</div></div></div>`;
    }
  }
}

void boot();
