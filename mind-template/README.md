# 记忆层

这是 {{name}} 的记忆树，唯一真相源。

- 文件是真相，`_index/` 是派生物（可删，`kairos index` 重建）。
- `log/` 只增不改。卡片可以改，但要在 `## 更新记录` 里留痕。
- 写路径：日志 →（`kairos consolidate`）→ 卡片 + 纪要 + 索引 + git 提交。
- 读路径：`kairos context` / `kairos recall`；也可以直接 `rg` 这个目录。
- 类型系统在 `_schema.yml`；类型可以演化，但改动要留 migration note。
- 密钥不在树里，在实例的 `vault/`。

目录：

| 目录 | 放什么 |
|---|---|
| `self/` | 身份层：身份、规则、语气、焦点、教训 |
| `people/` | 人，一人一卡 |
| `projects/` | 有终点的项目 |
| `areas/` | 长期职责与领域 |
| `entities/` | 机器、仓库、账号、模型、地点 |
| `events/` | 发生过的事 |
| `notes/` | 想法与碎片 |
| `tools/` `workflows/` | 自己造的工具与流程 |
| `inbox/` | 待问/待办 |
| `log/` | 原始日志与整理纪要 |
