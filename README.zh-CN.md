<div align="center">

# BlockMind

**为 Obsidian 打造的段落级独立 AI 学习伴侣 —— 支持分级阶段记忆、提示词前缀缓存分叉、蒸馏知识卡、以旧带新检索、Jupyter Notebook 与本地 SQLite MCP 服务。**

[![GitHub Release](https://img.shields.io/github/v/release/aarchyyy/obsidian-blockmind?style=flat-square&color=7C3AED)](https://github.com/aarchyyy/obsidian-blockmind/releases)
[![CI](https://github.com/aarchyyy/obsidian-blockmind/actions/workflows/ci.yml/badge.svg)](https://github.com/aarchyyy/obsidian-blockmind/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/aarchyyy/obsidian-blockmind?style=flat-square)](./LICENSE)
[![Obsidian](https://img.shields.io/badge/Obsidian-%3E%3D1.5.0-7C3AED?style=flat-square)](https://obsidian.md)

[English](./README.md) · [简体中文](./README.zh-CN.md)

</div>

---

## 为什么做 BlockMind？

在精读长篇技术笔记、论文或实验 Notebook 时，你往往只想针对**某一条公式、某一个列表项或某一个代码单元格**深挖追问——既不想让整篇笔记沦为冗长的聊天记录，也不希望 A 段落的闲聊污染 B 段落的推理上下文；同时，你还希望零散问答能沉淀成可复用的项目知识图谱，在后续提问时自动“以旧带新”，并能被外部编程/研究 Agent 通过 MCP 共享调用。

**BlockMind** 在 Markdown 块（`paragraph`、`list-item`、`heading`、`code`、`math`、`blockquote`、`callout`、`table`）和 Jupyter Notebook（`.ipynb`）单元格下方挂载可折叠的独立对话卡片；同一阶段下的段落共享字节完全一致的 **Stage-Base 稳定前缀**以持续命中 **Prompt Prefix Caching**；问答后自动将核心结论蒸馏为可读 Markdown 知识卡并同步至本地 SQLite + FTS5 引擎。

---

## 核心特性

- **段落级独立对话与惰性锚定**
  - 鼠标悬停或点击段落 / Notebook 单元格即可唤出零高度占位的悬浮 `+ Chat` 输入框；在真正发出第一条问题前，**绝不修改原笔记**。
  - 发送后自动注入紧凑的 `^ai-xxxxxx` 块锚点（`.ipynb` 使用基于源码的 `cell-<id>` 锚点，表格注入自动留空行不破坏渲染）；即使误删 `^id` 或移动/微调段落，也能通过文本指纹与三元组相似度恢复并提示模型变更差异。
- **Stage-Base Prefix Forking（原生适配前缀缓存）**
  - 每轮提示词拆分为确定性的 `stablePrefix`（系统指令、`_ai_memory.md`、项目骨架、前序章节摘要与当前阶段上下文）与后置 `forkSuffix`（动态以旧带新召回 `turnContextMessage`、当前锚定块、变更提示及该段落独立裁剪历史），兼顾前缀缓存命中与跨段落防污染。
  - 支持四种记忆模式：`auto`（长文档超过 `stageDegradeThresholdTokens` 时自动降级为阶段摘要）、`project`、`stage`、`section`。
- **蒸馏知识库与“以旧带新”混合检索**
  - 问答后自动后台蒸馏（或通过命令 `backfill-project-knowledge` 批量回溯）为 `blockmind-card/v1` 格式的 Markdown 知识卡，保存在 `_ai_threads/_knowledge/`；采用 `content_hash` 仲裁，完整保留用户手改正文与自定义小节。
  - **三路混合召回（Hybrid Retrieval）**：结合词汇 `BM25 / FTS5`、有向概念依赖图谱（`prerequisite` / `extends` / `contrasts` / `applies`）与可选向量检索 RRF（支持 `weakCardBoost` 薄弱卡加权），在提问时自动衔接旧知。
- **项目级定制学习配置档（`.blockmind.json`）**
  - 在设置页内置可视化配置弹窗（`ProjectProfileEditModal`），支持 5 种教学风格预设（`以旧带新`、`费曼直觉类比`、`底层机制与公式推导`、`答辩评委追问`、`苏格拉底启发`）、自定义 `distillFocus`、召回条数/预算、薄弱卡加权与可选 Embedding 模型。
- **本地 SQLite MCP 服务（`blockmind-mcp`）与 Antigravity / Codex 双端套件**
  - 基于 Node.js `>= 22.13` 原生 `node:sqlite` + FTS5 + Float32 BLOB 构建，支持全局个人库（默认 `~/.blockmind/vault` 或绑定已有 Obsidian Vault）与项目本地模式双层路由，日常读写采用增量 `mtimeMs + size` 同步，避免多进程 SQLite 写锁争用。
  - 暴露 **9 个模型工具**（`recall_prior_qa`、`trace_concept_chain`、`distill_qa`、`list_knowledge_cards`、`update_card_mastery`、`get_project_profile`、`sync_vault`、`configure_learning_profile`、`open_workbench`）与 **4 个 App 专用工具**（`visibility: ["app"]`，零 Prompt Token 开销），驱动单文件自包含的 **Antigravity 三合一侧栏工作台**（知识卡库 · 交互式 SVG 概念图谱 · 两级配置与预设）。
  - 提供开箱即用的 **Antigravity Plugin**（`dist/plugin-antigravity/`）与 **Codex Kit**（`dist/codex-kit/`）分发包，内置 5 个双端共享技能（`blockmind-{study,quiz,distill,review,config}`）、5 套场景预设（`general`、`codebase`、`paper`、`defense`、`feynman`）与低打扰 `AGENTS.md` 规则。
- **多协议流式调度、双模型分配与 5 个只读查库工具**
  - 内置 **OpenAI**（兼容 `o*`/`gpt-5` 的 `max_completion_tokens`）、**DeepSeek**（多轮工具调用透传 `reasoning_content`）、**Anthropic Claude**（增量历史缓存断点）、**Google Gemini**（`x-goog-api-key` 与 `thoughtSignature`）及本地 **Ollama**。
  - 主力问答与后台摘要/蒸馏/压缩支持独立配模型（摘要模型未填 Key 时自动回退主力模型），内置 5 个严格只读项目工具：`list_project_files`、`search_project_notes`、`read_note_section`、`recall_prior_qa`、`trace_concept_chain`。
- **主动学习与四标签复习侧边栏**
  - 支持段内分支与跨段落分叉（`⑂`）、掌握度抽查（`未评估` / `待消化` / `一知半解` / `已掌握`）、`@` 跨对话引用与划词追问、沉淀回笔记 / `_ai_memory.md`；右侧复习侧边栏集成「固定视图」「本篇目录」「全局检索」与「知识库（含项目筛选与孤儿重绑）」。

---

## 系统架构

```mermaid
flowchart TB
    subgraph Views["Obsidian 视图集成层"]
        LP["Live Preview<br/>(CodeMirror 6)"]
        RV["Reading View<br/>(后处理器)"]
        NB["Jupyter Notebook<br/>(.ipynb 单元格桥接)"]
        SB["复习侧边栏<br/>(固定 · 目录 · 检索 · 知识库)"]
    end

    subgraph Core["锚点与线程状态层"]
        BP["blockParser 与<br/>notebookParser"]
        BAE["blockAnchorEngine<br/>(^ai-xxxxxx · 指纹恢复)"]
        TM["ThreadManager<br/>(分支 · 并发锁 · 流式状态)"]
        SS["SidecarStore<br/>(_ai_threads/*.md)"]
    end

    subgraph Knowledge["蒸馏知识库与混合检索层"]
        DS["DistillService 与<br/>cardFormat (.md 卡片)"]
        KS["KnowledgeStore 与<br/>HybridRetriever (BM25 + 图谱 + RRF)"]
        PF["ProfileResolver<br/>(.blockmind.json)"]
    end

    subgraph MemoryLLM["分层记忆与大模型编排层"]
        PR["projectResolver 与<br/>SummaryService"]
        CA["ContextAssembler<br/>(stablePrefix + turnContext + forkSuffix)"]
        OR["ChatOrchestrator 与<br/>5 个只读项目工具"]
        PRV["OpenAI · DeepSeek · Claude<br/>Gemini · Ollama"]
    end

    subgraph MCP["外部 Agent MCP 桥接 (Node >= 22.13)"]
        MS["blockmind-mcp.mjs<br/>(Content-Length / NDJSON)"]
        SQ["SqliteKnowledgeStore<br/>(node:sqlite FTS5 + BLOB)"]
        VS["vaultSync<br/>(_ai_threads/_knowledge/ ↔ SQLite)"]
    end

    Views --> TM
    LP & RV & NB --> BP
    TM <--> BAE & SS
    TM --> DS & OR
    DS <--> KS & PF
    OR --> CA --> PR & KS & PF
    OR <--> PRV
    MS --> SQ <--> VS
    VS <-.-> DS
```

---

## 安装方式

### 方式一：通过 BRAT 安装（推荐）

1. 在 Obsidian 中安装并启用 [BRAT](https://github.com/TfTHacker/obsidian42-brat) 社区插件。
2. 打开 **设置 → BRAT → Add Beta plugin**。
3. 输入仓库地址 `aarchyyy/obsidian-blockmind` 并添加。
4. 在 **设置 → 第三方插件** 中启用 **BlockMind**。

### 方式二：从 GitHub Releases 手动安装

1. 前往 [Releases 页面](https://github.com/aarchyyy/obsidian-blockmind/releases/latest) 下载 `main.js`、`manifest.json` 和 `styles.css`。
2. 在你的库目录创建 `<Vault>/.obsidian/plugins/obsidian-blockmind/`，将上述三个文件放入其中。
3. 重启或刷新 Obsidian，在第三方插件中启用 **BlockMind**。

### 方式三：从源码构建

需要 **Node.js `>= 22.13.0`**（用于构建与测试 SQLite MCP 服务）：

```bash
git clone https://github.com/aarchyyy/obsidian-blockmind.git
cd obsidian-blockmind
npm install
npm run build
npm run link-vault -- "/path/to/your/ObsidianVault"
```

如需直接拷贝而非软链接，可追加 `--copy` 参数。

---

## 本地 SQLite MCP 服务与 Antigravity / Codex 双端集成

BlockMind 同时提供独立 stdio MCP 服务（`blockmind-mcp.mjs`）以及 **Antigravity 插件包**（含三合一 MCP App 侧栏工作台）和 **Codex 安装套件**（可从 [GitHub Releases](https://github.com/aarchyyy/obsidian-blockmind/releases/latest) 下载或源码一键安装）：

```bash
# 本地构建并一键安装到 Antigravity / Codex / 双端（需要 Node.js >= 22.13）
npm run install:antigravity
npm run install:codex
npm run install:all

# 可选：绑定已有 Obsidian Vault，实现 Obsidian + Antigravity + Codex 三端共享同一知识库
node scripts/install-local.mjs --target all --copy --vault "/path/to/your/ObsidianVault"
```

也可在任意 MCP 客户端中手动注册 `blockmind-mcp.mjs`：

```json
{
  "mcpServers": {
    "blockmind": {
      "command": "node",
      "args": [
        "/path/to/blockmind-mcp.mjs",
        "--vault",
        "/path/to/your/ObsidianVault"
      ]
    }
  }
}
```

- **两级配置与 5 套预设**：按 `DEFAULT → 预设 (general|codebase|paper|defense|feynman) → ~/.blockmind/config.json → <项目>/.blockmind.json` 分层合并，绑定 Obsidian Vault 时自动读取插件 `data.json`。
- **MCP 工具**：9 个模型工具（`recall_prior_qa`、`trace_concept_chain`、`distill_qa`、`list_knowledge_cards`、`update_card_mastery`、`get_project_profile`、`sync_vault`、`configure_learning_profile`、`open_workbench`）与 4 个 App 专用工具（`app_workbench_state`、`app_get_card`、`app_mutate_card`、`app_save_config`）。

---

## 快速上手

1. 打开 **设置 → BlockMind**，为 OpenAI、DeepSeek、Anthropic、Gemini 填写 API Key，或配置本地 Ollama（`http://127.0.0.1:11434/v1`）。
2. 点击 **测试连通** 验证接口可用性，并在顶部指定 **主力问答模型** 与 **摘要与压缩小模型**。
3. 打开任意 `.md` 或 `.ipynb` 笔记，将光标停留在某段或悬停于其右侧，点击 **`+ Chat`**（或执行命令 **`在当前段落 / Notebook 单元格下添加对话`**）。
4. 可按需在项目根目录创建 `_ai_memory.md`，或在设置页点击编辑 **`.blockmind.json`**，定制项目教学风格、蒸馏侧重点与以旧带新策略。

---

## 命令与快捷键

### Obsidian 命令与右键菜单

| 命令 / 入口 | 说明 |
| --- | --- |
| 左侧 Ribbon 星火图标 / `open-blockmind-sidebar` | 打开右侧 BlockMind 学习复习侧边栏 |
| `ask-ai-at-cursor-block` | 在当前光标所在段落或 Notebook 单元格下打开/聚焦对话 |
| `mastery-check-at-cursor-block` | 对当前段落或 Notebook 单元格发起掌握度抽查 |
| `expand-all-threads-in-note` | 展开当前笔记的所有段落对话 |
| `collapse-all-threads-in-note` | 折叠当前笔记的所有段落对话 |
| `backfill-project-knowledge` | 批量蒸馏当前项目历史问答入知识库 |
| 编辑器右键菜单（`✦ 在此段落向 AI 提问 (BlockMind)`） | 向当前段落提问（若存在划词选区则自动附带引用） |

### 对话卡片与弹窗快捷键

| 快捷键 | 行为 |
| --- | --- |
| `Enter` | 发送消息（输入法组合键 `isComposing` 期间不会误发） |
| `Shift + Enter` | 换行 |
| `Tab`（输入框为空时） | 快速填入第一个预制 Prompt（如 `通俗讲透`） |
| `Escape` | 关闭未发送的临时输入框或折叠当前卡片 |
| `Cmd/Ctrl + Enter`（沉淀 / 记忆写入弹窗内） | 确认并写入笔记或 `_ai_memory.md` |

---

## 记忆模式与项目边界

| 记忆模式 | `stablePrefix` 注入范围 | 适用场景 |
| --- | --- | --- |
| `auto` *（默认）* | 笔记小于 `stageDegradeThresholdTokens`（默认 `12000` tokens）时注入全文；超长笔记自动降级为前序章节摘要 + 当前章节 | 兼顾常规笔记与长篇论文/笔记本 |
| `project` | `_ai_memory.md` + 全项目骨架摘要 + 当前笔记全文 | 需要跨文档串联理解的综合提问 |
| `stage` | `_ai_memory.md` + 前序阶段压缩摘要 + 当前顶层章节 | 长文档按阶段递进学习 |
| `section` | `_ai_memory.md` + 仅当前章节 | 聚焦局部细节的快速问答 |

项目边界可在设置中选择 **整个 Vault**、**按顶层文件夹划分** 或 **自定义项目文件夹列表**，并支持配置忽略目录（默认 `.trash`、`templates`），同时自动排除 `_ai_threads/`、`.obsidian/` 与任意深度的 `.ipynb_checkpoints/`。

---

## 目录结构

```text
obsidian-blockmind/
├── agent-kit/         # 5 个双端共享 Skills、低打扰 AGENTS.md 与 Antigravity 插件清单/图标
├── src/
│   ├── anchor/        # Markdown 块解析、指纹相似度匹配与惰性 ^ai-xxxxxx 锚定
│   ├── app/           # 单文件自包含三合一 MCP App 工作台（知识卡 · SVG 图谱 · 配置）
│   ├── core/          # ThreadManager 状态机、并发锁、分支与流式生命周期
│   ├── editor/        # Live Preview (CodeMirror 6)、Reading View 与 .ipynb 桥接
│   ├── knowledge/     # 蒸馏知识卡、自动/批量蒸馏、分层 .blockmind.json 配置与混合检索
│   ├── llm/           # ChatOrchestrator、5 个只读查库工具、传输层与多模型适配
│   ├── mcp/           # Node >= 22.13 SQLite + FTS5 stdio MCP 服务、双层路由、Vault 同步与 App 资源
│   ├── memory/        # ContextAssembler (Stage-Base Prefix Forking)、项目划分与摘要服务
│   ├── notebook/      # Jupyter .ipynb 解析与输出提取
│   ├── retrieval/     # 中英文 + 代码标识符混合分词与 BM25 检索索引
│   ├── storage/       # 可读 Markdown 侧车无损序列化与索引 (_ai_threads/)
│   ├── types/         # 核心类型定义与默认设置
│   ├── ui/            # ThreadCardView、4 标签复习侧边栏、设置页与交互弹窗
│   ├── utils/         # 纯 JS SHA-256、CommonMark 围栏状态机、路径与 Token 工具
│   └── main.ts        # Obsidian 插件入口
├── tests/             # Vitest 单元测试（17 个套件、74 条用例）与 Obsidian Mock
├── scripts/           # link-vault.mjs、version-bump.mjs、build-kits.mjs 与 install-local.mjs
├── esbuild.config.mjs # Obsidian 插件构建配置（零静态 Node 内置依赖，兼容移动端）
├── esbuild.mcp.mjs    # 独立 MCP 服务构建配置
├── esbuild.app.mjs    # 单文件自包含 MCP App HTML 构建配置
├── manifest.json      # Obsidian 插件清单
├── versions.json      # Obsidian 版本兼容映射
└── styles.css         # 适配 Obsidian 明暗主题的样式表
```

---

## 开发与测试

```bash
npm run dev         # 启动 esbuild 监听构建 main.js
npm run typecheck   # 运行 TypeScript 严格类型检查
npm test            # 运行全部 Vitest 单元测试
npm run build       # 类型检查 + 生产插件构建 + dist/blockmind-mcp.mjs
npm run build:mcp   # 仅构建 dist/blockmind-mcp.mjs
npm run build:app   # 构建单文件 MCP App 工作台 (dist/workbench.html)
npm run build:kits  # 构建 Antigravity 插件与 Codex 分发包
```

参与贡献、版本发布标签规范与安全模型说明请参见 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [SECURITY.md](./SECURITY.md)。

---

## 开源协议

[MIT](./LICENSE) © 2026 Archy
