---
name: blockmind-config
description: >-
  定制 BlockMind 个人全局默认或当前项目学习配置：一键切换场景预设（源码精读/论文推导/答辩演练/费曼速通）、自定义卡片模板小节、绑定 Obsidian Vault 路径或切换全局/本地存储模式。
---

# BlockMind 学习配置与定制向导（Config）

用于快速定制轻量化学习体验，无需手写 JSON：

1. **查看当前生效配置**：
   - 先调用 `get_project_profile({ workspace_path })`，向用户简洁展示当前：
     - 存储模式（全局个人库 vs 项目本地）与实际知识库路径；
     - 生效的场景预设（`general` / `codebase` / `paper` / `defense` / `feynman` / `custom`）与教学风格；
     - 当前 `cardTemplate.extraSections` 卡片模板结构。
2. **按用户意图精确修改**：
   - **切场景预设**：调用 `configure_learning_profile({ scope, workspace_path, preset })`。
   - **自定义卡片模板**：构造 `card_template: { extraSections: [{ heading, prompt, required }], customDistillPrompt, defaultTags }` 传入 `configure_learning_profile`。
   - **绑定现有 Obsidian Vault**：调用 `configure_learning_profile({ scope: "global", vault_path: "/abs/path/to/ObsidianVault" })`，随后执行一次 `sync_vault({ force: true })` 验证互通卡片数量。
   - **切换项目本地存储（随 Git 仓库走）**：调用 `configure_learning_profile({ scope: "project", workspace_path, storage: "local" })`。
3. **可视化快捷入口**：
   - 在 Antigravity 中，若用户偏好图形界面调整，可直接调用 `open_workbench({ workspace_path, tab: "config" })` 打开定制配置面板。
