---
name: blockmind-study
description: >-
  以旧带新深度学习与源码/论文精读：先读取当前项目或全局学习配置并召回关联历史知识卡，按定制教学风格讲透新知，并在合适时机引导沉淀为新知识卡。
---

# BlockMind 精学与以旧带新（Study）

当用户希望深入学懂一个概念、公式、架构设计或一段陌生源码时，执行本流程：

1. **读取定制配置与召回旧知**（始终传入当前工作区路径 `workspace_path`）：
   - 调用 `get_project_profile({ workspace_path })` 获取生效的场景预设、教学风格（`teachingStyle`）、补充衔接指令（`customBridgeInstruction`）与 `_ai_memory.md`。
   - 调用 `recall_prior_qa({ query, workspace_path })` 检索本项目相关旧卡；若本项目无命中且主题具通用性，可追加一次 `cross_project: true` 跨项目召回。
2. **以旧带新讲解**：
   - 先用 1–2 句点明本次主题与已召回旧卡的关系（前置基础、延伸演进、对比边界或历史易错点），不要机械堆砌卡片原文。
   - 严格按 `teachingStyle`（`bridge-first` / `feynman` / `deep-derivation` / `defense-drill` / `socratic`）组织主体讲解；精读代码时结合当前仓库真实源码与符号，避免空泛说教。
3. **轻量化沉淀收尾**：
   - 若本轮产生了清晰的新认知或纠偏，且配置 `autoSuggestDistill !== false`：
     - 若配置 `enableAutoDistill === true` 且用户已明确表达“记下来/沉淀”，直接按 `blockmind-distill` 流程调用 `distill_qa`；
     - 否则在回答末尾仅附一句简短询问（例如：“需要我把这条核心结论和易错点沉淀为 BlockMind 知识卡吗？”），不强行打断节奏。
