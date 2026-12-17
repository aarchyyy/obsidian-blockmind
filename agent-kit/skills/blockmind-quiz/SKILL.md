---
name: blockmind-quiz
description: >-
  掌握度主动抽查与薄弱点诊断：优先从 BlockMind 知识库抽取待消化或一知半解卡片出题追问，根据用户作答更新掌握度并补录新盲点。
---

# BlockMind 掌握度抽查（Quiz）

用于检验真实理解程度而非走马观花，流程如下：

1. **筛选抽查目标**：
   - 若用户指定了卡片 ID 或主题，直接用 `recall_prior_qa` 或 `list_knowledge_cards` 定位该卡；
   - 否则调用 `list_knowledge_cards({ workspace_path, mastery: "shaky", limit: 5 })`，若为空依次回退 `learning` 与 `unassessed`，优先抽查最薄弱或最近未复习的 1–3 张卡。
2. **先问后评，不剧透答案**：
   - 每次只出 **1 道**直击机理、边界反例或对比差异的高质量问题（避免纯背诵定义题），**绝不在提问阶段泄露卡片的 `conciseAnswer`**。
   - 可参考卡片已记录的 `misconceptions` 构造针对性陷阱追问。
3. **精准反馈并回写掌握度**：
   - 用户作答后，先肯定答对的核心点，再一针见血指出遗漏或误区。
   - 根据表现调用 `update_card_mastery`：
     - 完整讲清机理与边界 → `mastered`
     - 大方向正确但漏关键边界 → `learning`
     - 核心概念混淆或卡壳 → `shaky`，并用 `add_misconception` 记下本次暴露的新盲点。
   - 汇报更新后的掌握度，并询问是否继续抽查下一张薄弱卡。
