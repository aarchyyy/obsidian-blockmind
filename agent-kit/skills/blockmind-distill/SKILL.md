---
name: blockmind-distill
description: >-
  将刚结束的学习问答、论文推导或源码剖析蒸馏沉淀为可读 Markdown 知识卡（blockmind-card/v1），并自动挂载概念依赖链接与自定义模板小节。
---

# BlockMind 知识蒸馏沉淀（Distill）

将有价值的对话提炼成长期可复用的结构化知识卡：

1. **对齐项目模板与查找关联旧卡**：
   - 调用 `get_project_profile({ workspace_path })`，读取 `distillFocus` 与 `cardTemplate`（尤其是 `extraSections` 与 `customDistillPrompt`）。
   - 调用 `recall_prior_qa({ query, workspace_path, top_k: 4 })`，检查：
     - 是否已有高度重合的旧卡（若有，传入其 `card_id` 原地迭代更新，避免产生重复碎卡）；
     - 哪些已有卡片可作为新卡的 `prerequisite` / `extends` / `contrasts` / `applies` 概念链接目标。
2. **高质量提炼字段**：
   - `core_question`：凝练成一个脱离本次聊天上下文也能一眼看懂的核心问题。
   - `concise_answer`：2–5 句直指本质的精炼结论（含关键条件、复杂度或源码不变量）。
   - `concepts`：2–6 个稳定概念或关键代码符号名（避免泛泛词）。
   - `misconceptions`：1–3 条真实易错点或反直觉边界。
   - `custom_sections`：若 `cardTemplate.extraSections` 非空，严格按模板标题生成对应 Markdown 小节内容。
3. **落盘并反馈**：
   - 调用 `distill_qa` 保存卡片（写入 Markdown 文件并同步 SQLite FTS5）。
   - 用 3 行以内简要回报：卡片 ID、归属项目/存储模式、已建立的概念链接数。
