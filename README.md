# Kairos

一个自演化的个人 agent。像人一样长期驻留、记住事情、和你磨合，能自己造工具、改工作方式。

不是聊天机器人，不是工具集，不是多角色团队。**是一个人。**

---

## 它长什么样

```
界面（移动端优先的 Web）
  ↓
引擎 kairos（本仓库）：记忆、整合、会话
  ↓
心核 mind/self/：身份、宪法、语气、焦点
  ↓
外脑 mind/：卡片 + 日志 + 索引（文件，非 RAG，git 版本化）
  ↓
身体 DSH：常驻 SDK（原生图片、结构化事件）；headless 兜底
```

- **单一对话线**：你对它只有一段永远连续的对话，没有 session 列表。
- **单一记忆**：子 agent 只是手；长期记忆只有一套，由主脑写入。
- **文件式外脑**：目录 + Markdown 卡片 + JSONL 日志。`rg` 能搜到，`git` 能回滚，换机器能整树搬走。
- **自动代谢**：对话后自动整合成档案，不是每条消息摘要；类型系统边做边定。
- **自我改造**：改工具 / 改流程 / 改本体，测试通过即自动生效，但留回滚点。

## 快速开始

```sh
# 依赖：Node >= 24（原生跑 .ts，无需构建）
npm install

./bin/kairos init                 # 初始化实例到 ~/.kairos
$EDITOR ~/.kairos/vault/secrets.env   # 写 DEEPSEEK_API_KEY
./bin/kairos doctor               # 自检

./bin/kairos ask "你还记得我是谁吗"    # 一个回合：注入记忆 → DSH → 回答
./bin/kairos chat                 # 连续对话（同一条 thread，退出时自动整合）
./bin/kairos note "第一句话"       # 记一笔
./bin/kairos consolidate          # 日志 → 卡片 → 纪要 → git commit
./bin/kairos context --query "第一句话"   # 看模型会拿到的上下文

# 代谢与自演化
./bin/kairos tick                 # 到点就跑：日简报 / 周复盘 / 备份
./bin/kairos eval                 # 对当前的自己跑全套体检
./bin/kairos evolve -m "改了什么" --restart   # 体检通过 → 提交 → tag → 重启
./bin/kairos rollback <tag> --yes # 回滚身体
./bin/kairos usage                # token 用量与预算
./bin/kairos prune                # 清理旧 DSH 会话
```

安装成全局命令：`ln -s "$PWD/bin/kairos" /usr/local/bin/kairos`

## 目录

| 路径 | 说明 |
|---|---|
| `src/` | 记忆内核与引擎（Node 24 直接执行 TypeScript） |
| `mind-template/` | 新实例的心核种子 |
| `docs/00-术语与需求.md` | 需求基线（改动留痕） |
| `docs/01-架构.md` | 五层分离、路线图 |
| `docs/02-记忆系统.md` | 卡片规范、召回流、整合协议 |
| `docs/03-界面.md` | Web 网关、多模态桥、运维 |
| `docs/04-代谢与自演化.md` | 简报/复盘/备份/定时器、eval/evolve/rollback |
| `docs/05-自进化实测.md` | R4 实测：同一任务 5 轮的工具调用与耗时对比 |
| `~/.kairos/` | 运行实例（私有，不进本仓库）：mind、vault、workspace、dsh |

## 状态

- [x] **M0** 契约 + 骨架 + 记忆内核（init / note / recall / context / consolidate / index / lint / git）
- [x] **M1** DSH 身体接入：单一对话线（`thread.json`）、记忆注入、工具留痕、自动整合（CLI 版）
- [x] **M2** 移动端 Web：对话流、图片上传、记忆与待办视图 → 见 [界面文档](docs/03-界面.md)
- [x] **M2.1** 身体切到常驻 SDK：原生图片块、回合 1–3s；headless 保留为兜底
- [x] **M3** 代谢：日简报、周复盘、备份、每小时 tick、自演化闸门 → 见 [代谢与自演化](docs/04-代谢与自演化.md)
- [x] **M4** 产物预览（产物页：图片/HTML/Markdown/文件）+ 简报进对话流
- [ ] **M5** 飞书通道（可选）、推 GitHub 远端、记忆专用设备迁移

## 名字

**Kairos**（καιρός）：恰当的时机。一个记得住、会在恰当时候出现的东西。
