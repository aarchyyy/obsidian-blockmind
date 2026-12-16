<div align="center">

# BlockMind

**为 Obsidian 打造的段落级独立 AI 学习伴侣 —— 支持分级阶段记忆、提示词前缀缓存分叉、Jupyter Notebook 单元格对话与 Markdown 侧车复习。**

[![GitHub Release](https://img.shields.io/github/v/release/aarchyyy/obsidian-blockmind?style=flat-square&color=7C3AED)](https://github.com/aarchyyy/obsidian-blockmind/releases)
[![CI](https://github.com/aarchyyy/obsidian-blockmind/actions/workflows/ci.yml/badge.svg)](https://github.com/aarchyyy/obsidian-blockmind/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/aarchyyy/obsidian-blockmind?style=flat-square)](./LICENSE)
[![Obsidian](https://img.shields.io/badge/Obsidian-%3E%3D1.5.0-7C3AED?style=flat-square)](https://obsidian.md)

[English](./README.md) · [简体中文](./README.zh-CN.md)

</div>

---

## 为什么做 BlockMind？

在精读长篇技术笔记、论文或实验 Notebook 时，你往往只想针对**某一条公式、某一个列表项或某一个代码单元格**深挖追问——既不想让整篇笔记沦为冗长的聊天记录，也不希望 A 段落的闲聊污染 B 段落的推理上下文。

**BlockMind** 在 Markdown 块（`paragraph`、`list-item`、`heading`、`code`、`math`、`blockquote`、`callout`、`table`）和 Jupyter Notebook（`.ipynb`）单元格下方挂载可折叠的独立对话卡片；同一阶段下的所有段落共享字节完全一致的 **Stage-Base 稳定前缀**，从而持续命中大模型 **Prompt Prefix Caching**，同时彻底隔离各段落的对话历史。

---

## 核心特性

- **段落级独立对话与惰性锚定**
  - 鼠标悬停或点击段落 / Notebook 单元格即可唤出零侵入的 `+ Chat` 临时输入框；在真正发出第一条问题前，**绝不修改原笔记**。
  - 发送后自动注入紧凑的 `^ai-xxxxxx` 块锚点（`.ipynb` 使用规范化的 `cell-<id>` 锚点）；即使误删 `^id` 或移动/微调段落，也能通过文本指纹与三元组相似度恢复并向模型注入变更 Diff 提示。
- **Stage-Base Prefix Forking（原生适配前缀缓存）**
  - 每轮提示词严格拆分为确定性的 `stablePrefix`（系统指令、`_ai_memory.md`、项目骨架、前序章节摘要与当前阶段上下文）与后置隔离的 `forkSuffix`（当前锚定块、变更提示及该段落独立的裁剪历史）。
  - 支持四种记忆模式：`auto`（长文档超过 `stageDegradeThresholdTokens` 时自动降级为阶段摘要）、`project`、`stage`、`section`。
- **可控项目记忆与防污染隔离**
  - 自动读取项目根目录的 `_ai_memory.md`（文件名可配，类似 `CLAUDE.md`），记录术语表、背景设定与学习偏好。
  - 所有问答以可读、可检索的 YAML Frontmatter + Markdown 侧车文件保存在 `_ai_threads/` 目录；`BM25Index`、摘要服务与 LLM 查库工具均严格排除 `_ai_threads/` 与 `.obsidian/`。
- **多提供商流式输出与双模型调度**
  - 内置 **OpenAI**（及 OpenAI 兼容接口）、**DeepSeek**、**Anthropic Claude**、**Google Gemini** 与本地 **Ollama**，支持任意自定义接口与连通性测试。
  - 支持将“主力问答模型”与“摘要压缩小模型”独立分配，兼顾深度推理质量与长文本摘要成本。
- **只读项目检索工具**
  - 结合中英文双字（Bigram）与代码标识符分词的 `BM25Index`，并对 1-hop 双链关联笔记（`metadataCache.resolvedLinks`）自动加权。
  - 受控轮次工具循环（`list_project_files`、`search_project_notes`、`read_note_section`），并自动折叠旧轮次的原始工具输出以节省上下文预算。
- **主动学习与全库复习工作流**
  - **段内分支 & 跨段落分叉（`⑂`）**：可从任意一条 AI 回答分出新分支，或把同阶段前序段落的结论分叉带入新段落。
  - **掌握度检测（Mastery Check）**：一键出题抽查并评估掌握状态（`未评估` / `待消化` / `一知半解` / `已掌握`）。
  - **`@` 跨对话引用 & 划词追问**：在输入框中通过 `@` 引用其他段落历史结论，或选中正文划词追问。
  - **沉淀回笔记 / 写入记忆**：将提炼后的结论以可折叠 Callout 或缩进子列表（`.ipynb` 为普通 Markdown 块）插回原文，或追加至 `_ai_memory.md`。
  - **右侧学习复习侧边栏**：集成「固定大屏视图（Pinned）」、「本篇问答目录（Outline，支持掌握度筛选）」、「全局检索复习（Search）」与「孤儿线程重绑（Orphan Recovery）」。

---

## 系统架构

```mermaid
flowchart TB
    subgraph Views["Obsidian 视图集成层"]
        LP["Live Preview<br/>(CodeMirror 6 扩展)"]
        RV["Reading View<br/>(Markdown 后处理器)"]
        NB["Jupyter Notebook<br/>(.ipynb 单元格桥接)"]
        SB["复习侧边栏<br/>(固定视图 · 目录 · 全局检索)"]
    end

    subgraph Core["锚点与线程状态层"]
        BP["blockParser 与<br/>notebookParser"]
        BAE["blockAnchorEngine<br/>(^ai-xxxxxx · 指纹恢复)"]
        TM["ThreadManager<br/>(分支 · 并发锁 · 流式状态)"]
        SS["SidecarStore<br/>(_ai_threads/*.md)"]
    end

    subgraph Context["分层记忆与检索层"]
        PR["projectResolver<br/>(_ai_memory.md · 项目边界)"]
        SUM["SummaryService 与<br/>SummaryCacheStore"]
        BM["BM25Index<br/>(CJK + 代码标识符 + 1-hop)"]
        CA["ContextAssembler<br/>(stablePrefix + forkSuffix)"]
    end

    subgraph LLM["编排与模型适配层"]
        OR["ChatOrchestrator 与<br/>只读项目检索工具"]
        PRV["OpenAI · DeepSeek · Claude<br/>Gemini · Ollama"]
    end

    Views --> TM
    LP & RV --> BP
    NB --> BP
    TM <--> BAE
    TM <--> SS
    TM --> OR
    OR --> CA
    CA --> PR & SUM & BM
    OR <--> PRV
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

```bash
git clone https://github.com/aarchyyy/obsidian-blockmind.git
cd obsidian-blockmind
npm install
npm run build
npm run link-vault -- "/path/to/your/ObsidianVault"
```

如需直接拷贝而非软链接，可追加 `--copy` 参数。

---

## 快速上手

1. 打开 **设置 → BlockMind**，为 OpenAI、DeepSeek、Anthropic、Gemini 填写 API Key，或配置本地 Ollama（`http://127.0.0.1:11434/v1`）。
2. 点击 **测试连通** 验证接口可用性，并在顶部指定 **主力问答模型** 与 **摘要与压缩小模型**。
3. 打开任意 `.md` 或 `.ipynb` 笔记，将光标停留在某段或悬停于其右侧，点击 **`+ Chat`**（或执行命令 **`在当前段落 / Notebook 单元格下添加对话`**）。
4. 可按需在项目根目录创建 `_ai_memory.md`，沉淀全局术语表、背景上下文与个人偏好。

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

项目边界可在设置中选择 **整个 Vault**、**按顶层文件夹划分** 或 **自定义项目文件夹列表**，并支持配置忽略目录（默认 `.trash`、`templates`）。

---

## 目录结构

```text
obsidian-blockmind/
├── src/
│   ├── anchor/        # Markdown 块解析、指纹相似度匹配与惰性 ^ai-xxxxxx 锚定
│   ├── core/          # ThreadManager 状态机、并发锁、分支与流式生命周期
│   ├── editor/        # Live Preview (CodeMirror 6)、Reading View 与 .ipynb 桥接
│   ├── llm/           # ChatOrchestrator、只读项目检索工具、网络传输与多模型适配
│   ├── memory/        # ContextAssembler (Stage-Base Prefix Forking)、项目划分与摘要服务
│   ├── notebook/      # Jupyter .ipynb 解析与输出提取
│   ├── retrieval/     # 中英文 + 代码标识符混合分词与 BM25 检索索引
│   ├── storage/       # 可读 Markdown 侧车无损序列化与索引 (_ai_threads/)
│   ├── types/         # 核心类型定义与默认设置
│   ├── ui/            # ThreadCardView、复习侧边栏、设置页与交互弹窗
│   ├── utils/         # 纯 JS SHA-256、CommonMark 围栏状态机、路径与 Token 工具
│   └── main.ts        # Obsidian 插件入口
├── tests/             # Vitest 单元测试与 Obsidian Mock
├── scripts/           # link-vault.mjs 与 version-bump.mjs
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
npm run build       # 类型检查 + 生产构建
```

参与贡献、版本发布标签规范与安全模型说明请参见 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [SECURITY.md](./SECURITY.md)。

---

## 开源协议

[MIT](./LICENSE) © 2026 Archy
