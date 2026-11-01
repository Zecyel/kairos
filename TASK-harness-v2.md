# 任务：实现 Kairos harness v2

你要改的是 Kairos 的网关（不是 DSH 本体）。施工图在 `docs/07-harness-v2-impl.md`，设计背景在 `docs/07` 开头引用的 `artifacts/kairos-harness-v2-2026-11-01.md`（如果找不到，就只按 07 做）。

## 硬性要求

1. **先读 `docs/07-harness-v2-impl.md` 全文**，按里面的接口、字段、行为、验收表实现；不要自行扩展功能。
2. **不要碰正在运行的生产实例**，除了最后的部署步骤。测试用：
   ```bash
   KAIROS_WORKSPACE=/tmp/kairos-test KAIROS_GATEWAY_PORT=4190 node app/gateway.mjs
   ```
   测试期间不要写 `/root/.kairos/workspace/state`。
3. **不要改 DSH**、不要改 `web2/`、不要动 `memory/` 内容。
4. 工作区是 git 仓库；改之前先 `git status`，用新分支 `feat/harness-v2`，提交信息写清楚。
5. 测试必须覆盖 07 里的 T1–T8；T9（生产回归）手工核对。
6. 测试全过才部署。部署按 07 §5：备份 → 写 `state/boot.md` → detached 脚本等网关空闲再 `systemctl restart kairos-gateway` → 健康检查 → 注入一条测试事件。
7. 任何一步失败：不要上线，保留现场，把失败原因和回滚命令写进最终报告。

## 交付

- 代码改动（gateway.mjs + AGENTS.md + tools/test-inject.sh）。
- 测试输出（T1–T8 的通过情况）。
- 部署状态：成功/未部署/已回滚，附 `curl /api/health` 与 `state/inject.log` 的最后几行。
- 一段不超过 30 行的总结，写明：改了什么、怎么验证的、有没有偏离 07、下一步建议。

如果 07 里有歧义，选**更简单、更少策略**的那个解释，并在报告里标注你的选择。
