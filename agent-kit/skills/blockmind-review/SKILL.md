---
name: blockmind-review
description: >-
  知识图谱与薄弱项复盘：追踪概念前置依赖与后续延伸链，汇总待巩固盲区并规划复习路线；在 Antigravity 端可一键唤起可视化概念图谱工作台。
---

# BlockMind 概念链与薄弱项复盘（Review）

帮助用户从全局视角看清知识脉络与盲区：

1. **盘点状态与追踪依赖链**：
   - 若用户指定了某个概念或卡片 ID，调用 `trace_concept_chain({ query_or_card_id, workspace_path, depth: 2 })`；
   - 若用户做阶段性总复盘，调用 `list_knowledge_cards({ workspace_path, limit: 30 })` 汇总 `shaky` / `learning` / `unassessed` / `mastered` 分布，并对最关键的薄弱节点调用 `trace_concept_chain`。
2. **输出可执行复盘路线**：
   - 按“前置缺口 → 当前卡点 → 延伸应用”的顺序给出清晰复习路径，突出反复踩坑的 `misconceptions`。
   - 若当前宿主支持 MCP App（如 Antigravity）且用户希望直观查看图谱，顺手调用 `open_workbench({ workspace_path, tab: "graph" })` 打开侧栏可视化工作台。
3. **衔接下一步行动**：
   - 给出 1–2 个最省力的下一步建议（例如立刻对最前置的 `shaky` 节点发起一次 `blockmind-quiz` 抽查）。
