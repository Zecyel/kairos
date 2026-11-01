# Harness v2 实现规格

本文是给实现方（DSH）的施工图。设计背景见 `artifacts/kairos-harness-v2-2026-11-01.md`。
原则：**只加机制，不加策略；不改 DSH；不碰模型行为。**

---

## 0. 范围

改三个文件：

- `app/gateway.mjs`：事件日志、注入接口、启动注入、busy 丢弃修复。
- `AGENTS.md`（工作区 `/root/.kairos/workspace/AGENTS.md`）：加一段任务账本与子 agent 约定（≤8 行）。
- 新增 `tools/test-inject.sh`：验收脚本。

不改：`web2/`、`docs/00-06`、DSH 本体、`memory/` 内容、任何正在跑的会话数据。

---

## 1. M1 事件日志与注入接口

### 1.1 数据

- `STATE_DIR/events.jsonl`：追加写，每行一个 JSON：
  ```json
  {"ts":"2026-11-01T04:30:00.000Z","source":"cron","key":"heartbeat-123","text":"...","wake":false}
  ```
- `STATE_DIR/events.offset`：一个整数（字节偏移），记录“已注入到哪”。
- `STATE_DIR/inject.token`：随机 32 字节 hex，0600；不存在时网关启动生成。脚本从这里读。
- `STATE_DIR/inject.log`：每次注入一行：`ts source key bytes delivered|queued`。

### 1.2 接口

`POST /api/inject`，必须带 `X-Kairos-Token`，否则 401。

请求体：

```json
{"source":"cron|webhook|feishu|qq|job|other", "key":"可选，≤64", "text":"≤4000", "wake":true}
```

- `source` 缺省 `external`，截断 40。
- `key` 空字符串表示不去重。
- `text` 为空返回 400。
- `wake` 缺省 `false`。

行为：

1. 读 offset 之后的所有行，若存在同 `key`（key 非空）→ 返回 `200 {"ok":true,"duplicate":true}`，不追加。
2. 追加一行；追加后 `fsync` 不强制。
3. 若 `wake && !busy && !systemTurnRunning` → 调用 `pumpEvents()` 立刻起一轮。
4. 返回 `202 {"ok":true,"queued":true}`。

### 1.3 注入时机

新增 `drainUnreadEvents(limit = 10)`：

- 从 offset 读到 EOF，逐行解析；取前 `limit` 条，剩余留给下一轮。
- 拼成一段系统注记：
  ```
  （环境事件 · 3 条）
  [1] source=cron key=heartbeat-123 time=04:30
  <text>
  [2] ...
  ```
- 把 offset 推进到已消费的最后一行末尾（用 `Buffer.byteLength` 精确计算）。
- 每个事件在 `inject.log` 记一行。

调用点：

- 用户 turn 开始时：`drainUnreadEvents()` 的结果**前置**到用户消息前（作为系统注记，不冒充用户）。
- `wake` 触发的一轮：把注记作为该轮的输入。

### 1.4 启动

`SdkSession.start()` 成功后：

1. 把 `events.offset` 设为 `events.jsonl` 当前大小（不重放旧事件）。
2. 若 `STATE_DIR/boot.md` 存在且非空：读前 4000 字符，`enqueueSystemNote()` 一条，内容原样，前缀 `（启动状态）`。
3. 启动注入不触发额外 turn：它走 `systemNoteQueue`，空闲时自然发一轮；若不想在启动时打扰，可以只写入 transcript 并在下个用户 turn 前置。

> 选择：启动时**不主动起 turn**，只把它排到下一次用户消息前。这样重启不会自己说话。

### 1.5 修复 busy 丢弃

`onSubagentFinished()` 里删掉 `if (busy) return`。子任务完成一律：

- 写入 transcript（已有）；
- `enqueueSystemNote()`（已有，队列会等）；
- 不需要额外的 `finishedSubagents` 早退逻辑（保留去重即可，但不要因为 busy 丢）。

---

## 2. M3 任务账本（约定，不是代码）

在 `AGENTS.md` 加 ≤8 行：

```
## 长任务
- 开始：写 state/tasks/<id>.json，字段 {id, goal, status: running|done|failed, artifacts: [], updated_at, notes}
- 更新：状态变化时改 status/updated_at；不要删旧文件。
- 完成：status=done + artifacts 路径；失败写 notes。
- 重启后：先读 state/tasks/*.json，按 updated_at 倒序，恢复 running 的。
```

## 3. M4 子 agent 约定（AGENTS.md，≤5 行）

```
## 子 agent
- 独立上下文；产物写 artifacts/<task-id>/。
- 返回：做了什么 / 结论 / 值得记住的三条 / 没做完的。
- 不写 memory/，不直接回复用户。
```

---

## 4. 验收（必须全过）

测试环境：`KAIROS_WORKSPACE=/tmp/kairos-test KAIROS_GATEWAY_PORT=4190 node app/gateway.mjs`，不碰生产 state。

| # | 操作 | 期望 |
|---|---|---|
| T1 | 无 token POST | 401 |
| T2 | `wake=false`，空闲 | 202；不新增 turn；下条用户消息里出现该事件 |
| T3 | `wake=true`，空闲 | 起一轮，回复里引用该事件 |
| T4 | 同 key 连发两次 | 第二次 `duplicate:true`，只注入一次 |
| T5 | 忙时 `wake=true` | 202；当前 turn 结束后，下一轮注入 |
| T6 | 后台子任务在忙时完成 | 不丢；下一轮出现完成通知 |
| T7 | 重启 | `boot.md` 出现在下一条用户消息前；不重放旧事件 |
| T8 | 连发 11 条 | 第一轮注入 10 条，第 11 条留到下一轮 |
| T9 | 生产回归 | 普通用户消息、流式输出、上传、记忆接口不受影响 |

`tools/test-inject.sh` 覆盖 T1–T8；T9 手工。

---

## 5. 上线与回滚

1. 备份：`cp app/gateway.mjs app/gateway.mjs.bak-$(date +%Y%m%d-%H%M%S)`；`cp -a /root/.kairos/workspace/state /root/.kairos/workspace/state.bak-$(date +%Y%m%d-%H%M%S)`。
2. 写 `state/boot.md`（≤4000 字）：当前在做什么、卡在哪、下一步。**必须在重启前写**，因为重启会断开当前会话。
3. 部署不要直接 restart：用一个 detached 脚本等网关空闲再重启，避免切断正在进行的会话。

   ```bash
   nohup bash -c '
     for i in $(seq 1 120); do
       if curl -s http://127.0.0.1:4180/api/state | grep -q "\"busy\":false"; then break; fi
       sleep 5
     done
     systemctl restart kairos-gateway
   ' >/tmp/kairos-deploy.log 2>&1 &
   ```

   等 3 秒后 `curl -s localhost:4180/api/health` 应返回 `{"ok":true,...}`。
4. 注入一条测试事件，确认 202；查 `state/inject.log`。
5. 失败：恢复 `gateway.mjs` 备份，`systemctl restart kairos-gateway`，把失败写进 `state/incidents.log`。

**注意**：重启会杀掉当前正在进行的会话（包括发这条任务的那个）。写完 boot.md 再重启；重启后由 boot.md 接上。

---

## 6. 非目标（明确不做）

- 不做优先级、TTL、合并窗口；
- 不做 watchdog、评估集、resume、UI 改动、多渠道；
- 不改 DSH 本体；
- 不把任何规则写进 `memory/` 或提示词。
