# 打断不重置会话（实施记录）

## 背景

dsh SDK 协议没有 `prompt-cancel`；原先网关的 `/api/interrupt` 只能杀 dsh 子进程，代价是模型上下文重置。

## 方案

在 dsh SDK profile 中加载一个本地插件 `tools/kairos-cancel.mjs`：

- 监听 `127.0.0.1:4191`；
- `POST /cancel` 对 `ctx.agents.list()` 中所有 `running` agent 调用：
  `agent.cancel({ kind: 'user' }, { keepInbox: true })`；
- 不 dispose、不杀进程，所以 dsh 会话和上下文保留。

网关 `/api/interrupt` 改为请求该本地端点，而不是 kill 子进程；取消插件不可用时返回 503，不回退到杀进程。

## 部署步骤（尚未执行）

1. 把 `tools/kairos-cancel.mjs` 放到 dsh 能读到的路径；
2. 在 **sdk profile** 的 patch 中插入插件（不要放全局 patch，避免其他 profile 端口冲突）：

```yaml
- insert:
    - id: kairos-cancel
      name: /root/revolutional-deepseek/tools/kairos-cancel.mjs
      config:
        port: 4191
```

3. 重启 `kairos-gateway`，确认 dsh stderr 无插件加载错误；
4. 验证：发起长 turn → `POST /api/interrupt` → `live` 仍为 true、`busy` 变 false；下一轮能引用上一轮内容。

## 验证（Pro6000 隔离环境）

- 长 turn（`sleep 40`）→ interrupt → `live:true, busy:false`；
- 下一轮问「我刚才让你用 bash 执行什么？」→ 回答 `sleep 40`；
- 未修改生产 profile，未部署到生产。
