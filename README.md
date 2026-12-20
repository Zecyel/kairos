# Kairos

**License: MITNC-1.0 (MIT + No Claude).** 除 Anthropic, PBC 及其关联方外，允许使用、修改、分发和商用；详见 [LICENSE](LICENSE)。

长期运行的个人 agent：一条持续会话、一份文件记忆、可扩展的技能、自己的界面。

实现上，Kairos 是 **DeepSeek Harness（dsh）的一个组合（profile）**，不是另一个 agent 框架：
agent 循环、工具、会话、压缩、子 agent、缓存都由 dsh 提供；Kairos 只拥有记忆层、身份规则、界面与任务配置。

## 状态

- **v1 已退役**（2026-10-19）：旧网关、定时任务、旧记忆全部下线，`/app/` 已重定向到新页面。
- **v2 harness 在跑**：`DSH_HOME=/root/.kairos/dsh`，`kairos-host.service`（127.0.0.1:4181）；记忆层已重置为空（只留规则与技能约定）。
- **界面**：`https://kairos.zecyel.xyz` 已接真实会话（`kairos-gateway`，同源 `/api`）；记忆/产物来自真实 workspace。

## 术语

harness 层 · 会话（session）· 记忆层 · 技能（skills）· 界面层 · 任务层。
不使用类比词（外脑/心核/本体/身体/后台任务代称等）。

## 目录

| 路径 | 说明 |
|---|---|
| `src/` | v1 实现（迁移中，大部分将删除） |
| `web/` | v1 独立前端（过渡，待按新设计重写） |
| `mind-template/` | v1 记忆模板（v2 将替换为 `AGENTS.md` + `memory/` + `skills/`） |
| `docs/` | 决策、设计、实测 |
| `~/.kairos/` | 运行实例（不在本仓库）：配置、`vault/`、工作区、记忆 |

## 文档

- [术语与需求](docs/00-术语与需求.md)
- [架构 v2](docs/01-架构.md)
- [记忆层设计](docs/02-记忆系统.md)
- [界面层](docs/03-界面.md)
- [后台任务与自我改进（v1 记录）](docs/04-后台任务与自我改进.md)
- [自我改进实测](docs/05-自我改进实测.md)
- [迁移方案](docs/06-迁移方案.md)

## 访问

```
https://kairos.zecyel.xyz
```

Basic Auth，用户名 `zecyel`，密码在实例的 `~/.kairos/vault/webpass`（不进仓库）。
链路：cloudflared → nginx `127.0.0.1:10001` → Kairos Web（4180）；与 DSH 的 10000 端口隔离。

## 开发（v1）

```sh
npm install
npm test                 # 记忆层测试
npm run index:memory     # 重建记忆层索引（kairos-index）
npm run check:memory     # 校验索引：漏条目/死链/超预算
./bin/kairos doctor      # 环境自检
./bin/kairos backup      # 记忆与产品仓打 bundle
```

需要 Node >= 24、`gh`（已登录）、cloudflared。

## 仓库

private。`~/.kairos/mind` 永远不推送到 GitHub。
