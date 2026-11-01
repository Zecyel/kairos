#!/usr/bin/env bash
# Harness v2 验收：T1–T8（07-harness-v2-impl.md）
# 用 /tmp/kairos-test + 端口 4190 + 本地 mock DSH，不触碰生产 workspace / state。
set -uo pipefail

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
WS=${KAIROS_TEST_WORKSPACE:-/tmp/kairos-test}
PORT=${KAIROS_TEST_PORT:-4190}
BASE="http://127.0.0.1:$PORT"
TOKEN=""
GW_PID=""
PASS=0
FAIL=0

case "$WS" in
  /tmp/kairos-test|/tmp/kairos-test.*) ;;
  *) echo "refusing to clean non-test workspace: $WS" >&2; exit 2 ;;
esac

pass() { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$1"; }
check_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected [$2], got [$3])"; fi; }
have_text() { if grep -Fq -- "$2" "$3" 2>/dev/null; then pass "$1"; else fail "$1 (missing [$2] in $3)"; fi; }
have_not_text() { if grep -Fq -- "$2" "$3" 2>/dev/null; then fail "$1 (unexpected [$2] in $3)"; else pass "$1"; fi; }

stop_gateway() {
  if [ -n "$GW_PID" ] && kill -0 "$GW_PID" 2>/dev/null; then
    kill -TERM "$GW_PID" 2>/dev/null || true
    for _ in $(seq 1 60); do kill -0 "$GW_PID" 2>/dev/null || break; sleep 0.1; done
    kill -KILL "$GW_PID" 2>/dev/null || true
  fi
  GW_PID=""
  pkill -f "$WS/mock-dsh.mjs" 2>/dev/null || true
}
trap stop_gateway EXIT

wait_health() {
  for _ in $(seq 1 100); do
    if curl -sf "$BASE/api/health" >/dev/null 2>&1; then return 0; fi
    sleep 0.1
  done
  return 1
}

start_gateway() {
  KAIROS_WORKSPACE="$WS" \
  KAIROS_GATEWAY_PORT="$PORT" \
  KAIROS_DSH_HOME="$WS/dsh" \
  KAIROS_DSH_BIN="$WS/mock-dsh.mjs" \
  KAIROS_VAULT="$WS/vault.env" \
  node "$ROOT_DIR/app/gateway.mjs" >>"$WS/gateway.out" 2>&1 &
  GW_PID=$!
  if ! wait_health; then
    echo "gateway failed to start; see $WS/gateway.out" >&2
    tail -40 "$WS/gateway.out" >&2 || true
    exit 1
  fi
  TOKEN=$(tr -d '[:space:]' < "$WS/state/inject.token")
  if [ -z "$TOKEN" ]; then echo "inject.token missing" >&2; exit 1; fi
}

# 清空事件相关状态（token 也重建），保证每个用例独立。
fresh() {
  stop_gateway
  rm -f "$WS/state/events.jsonl" "$WS/state/events.offset" "$WS/state/inject.token" \
        "$WS/state/inject.log" "$WS/state/boot.md" "$WS/state/mock-prompts.jsonl" \
        "$WS/state/mock-turn-ms" "$WS/state/mock-subagent-trigger" "$WS/state/chat.jsonl"
  start_gateway
}

restart_keep() {
  stop_gateway
  start_gateway
}

post_inject() {
  local token="$1" body="$2"
  if [ -n "$token" ]; then
    curl -sS -o "$WS/resp.json" -w '%{http_code}' -X POST "$BASE/api/inject" \
      -H "X-Kairos-Token: $token" -H 'Content-Type: application/json' --data-binary "$body"
  else
    curl -sS -o "$WS/resp.json" -w '%{http_code}' -X POST "$BASE/api/inject" \
      -H 'Content-Type: application/json' --data-binary "$body"
  fi
}

json_text() {
  node -e 'process.stdout.write(JSON.stringify({ text: process.argv[1] }))' "$1"
}

api_turn() {
  curl -sS -X POST "$BASE/api/turn" -H 'Content-Type: application/json' \
    --data-binary "$(json_text "$1")" > "$WS/turn.out"
}

prompt_count() { if [ -f "$WS/state/mock-prompts.jsonl" ]; then wc -l < "$WS/state/mock-prompts.jsonl" | tr -d ' '; else echo 0; fi; }
last_prompt() { tail -n 1 "$WS/state/mock-prompts.jsonl" > "$WS/last-prompt.json" 2>/dev/null || : > "$WS/last-prompt.json"; }

wait_for_text() {
  local file="$1" needle="$2"
  for _ in $(seq 1 150); do
    if grep -Fq -- "$needle" "$file" 2>/dev/null; then return 0; fi
    sleep 0.1
  done
  return 1
}

wait_busy() {
  for _ in $(seq 1 100); do
    if curl -s "$BASE/api/state" 2>/dev/null | grep -q '"busy":true'; then return 0; fi
    sleep 0.1
  done
  return 1
}

count_occurrences() {
  local file="$1" needle="$2"
  grep -Fo -- "$needle" "$file" 2>/dev/null | wc -l | tr -d ' '
}

# ---------- 环境 ----------
rm -rf "$WS"
mkdir -p "$WS/state" "$WS/uploads" "$WS/dsh"
printf 'DEEPSEEK_API_KEY=test-mock-key\n' > "$WS/vault.env"

cat > "$WS/mock-dsh.mjs" <<'MOCK'
#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync, readFileSync, existsSync, unlinkSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const WORKSPACE = process.env.KAIROS_WORKSPACE || process.cwd()
const STATE = join(WORKSPACE, 'state')
const PROMPTS = join(STATE, 'mock-prompts.jsonl')
const TURN_MS_FILE = join(STATE, 'mock-turn-ms')
const SUBAGENT_TRIGGER = join(STATE, 'mock-subagent-trigger')
mkdirSync(STATE, { recursive: true })

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
const promptText = (blocks) => (blocks || [])
  .map((b) => (b && b.type === 'text' ? String(b.text || '') : ''))
  .filter(Boolean).join('\n')
const turnMs = () => {
  try {
    const n = Number(readFileSync(TURN_MS_FILE, 'utf8'))
    return Number.isFinite(n) && n > 0 ? n : 150
  } catch { return 150 }
}

let queue = Promise.resolve()
createInterface({ input: process.stdin }).on('line', (line) => {
  const text = line.trim()
  if (!text) return
  let msg
  try { msg = JSON.parse(text) } catch { return }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    setTimeout(() => process.exit(0), 20)
    return
  }
  if (msg.method !== 'session/prompt') return

  const prompt = promptText((msg.params || {}).contentBlocks)
  appendFileSync(PROMPTS, JSON.stringify({ ts: new Date().toISOString(), text: prompt }) + '\n')
  send({ jsonrpc: '2.0', id: msg.id, result: {} })

  const delay = turnMs()
  queue = queue.then(async () => {
    const head = Math.min(250, Math.max(50, Math.floor(delay / 4)))
    await new Promise((r) => setTimeout(r, head))
    if (existsSync(SUBAGENT_TRIGGER)) {
      try { unlinkSync(SUBAGENT_TRIGGER) } catch { /* ignore */ }
      send({ jsonrpc: '2.0', method: 'subagent.finished', params: {
        agentId: 'mock-agent-t6', status: 'ok',
        lastAssistantMessage: [{ type: 'text', text: 'T6-SUBAGENT-RESULT' }],
      } })
    }
    await new Promise((r) => setTimeout(r, Math.max(0, delay - head)))
    send({ jsonrpc: '2.0', method: 'session.event', params: { event: {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'echo: ' + prompt }] }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
    } } })
    send({ jsonrpc: '2.0', method: 'session.event', params: { event: {
      type: 'turn/end', data: { reason: { kind: 'completed' } },
    } } })
    send({ jsonrpc: '2.0', method: 'session.status', params: { status: 'idle' } })
  }).catch(() => {})
})
MOCK
chmod +x "$WS/mock-dsh.mjs"

start_gateway

# ---------- T1 ----------
code=$(post_inject "" '{"source":"cron","text":"T1-NO-TOKEN"}')
check_eq "T1 无 token 返回 401" "401" "$code"
code=$(post_inject "wrong-token" '{"source":"cron","text":"T1-WRONG-TOKEN"}')
check_eq "T1 错误 token 返回 401" "401" "$code"

# ---------- T2 ----------
fresh
before=$(prompt_count)
code=$(post_inject "$TOKEN" '{"source":"cron","key":"t2-key","text":"T2-EVENT-MARKER","wake":false}')
check_eq "T2 wake=false 返回 202" "202" "$code"
sleep 0.6
check_eq "T2 wake=false 不新增 turn" "$before" "$(prompt_count)"
api_turn "T2-USER-MARKER"
last_prompt
have_text "T2 下一条用户消息含事件" "T2-EVENT-MARKER" "$WS/last-prompt.json"
have_text "T2 事件作为系统注记前置" "（环境事件 · 1 条）" "$WS/last-prompt.json"

# ---------- T3 ----------
fresh
before=$(prompt_count)
code=$(post_inject "$TOKEN" '{"source":"webhook","key":"t3-key","text":"T3-EVENT-MARKER","wake":true}')
check_eq "T3 wake=true 返回 202" "202" "$code"
if wait_for_text "$WS/state/mock-prompts.jsonl" "T3-EVENT-MARKER"; then
  pass "T3 事件触发新 turn"
else
  fail "T3 事件未触发新 turn"
fi
if wait_for_text "$WS/state/chat.jsonl" "T3-EVENT-MARKER"; then
  pass "T3 回复引用事件"
else
  fail "T3 回复未引用事件"
fi
after=$(prompt_count)
if [ "$after" -gt "$before" ]; then pass "T3 turn 数增加"; else fail "T3 turn 数未增加"; fi

# ---------- T4 ----------
fresh
code=$(post_inject "$TOKEN" '{"source":"job","key":"t4-dup","text":"T4-DUP-ONCE","wake":false}')
check_eq "T4 第一次返回 202" "202" "$code"
code=$(post_inject "$TOKEN" '{"source":"job","key":"t4-dup","text":"T4-DUP-ONCE","wake":false}')
check_eq "T4 同 key 第二次返回 200" "200" "$code"
have_text "T4 第二次标记 duplicate" '"duplicate":true' "$WS/resp.json"
api_turn "T4-USER-MARKER"
last_prompt
check_eq "T4 只注入一次" "1" "$(count_occurrences "$WS/last-prompt.json" "T4-DUP-ONCE")"

# ---------- T5 ----------
fresh
echo 1500 > "$WS/state/mock-turn-ms"
api_turn "T5-LONG-MARKER" > "$WS/t5.out" &
T5_PID=$!
if wait_busy; then pass "T5 当前 turn 已忙"; else fail "T5 未能进入 busy"; fi
code=$(post_inject "$TOKEN" '{"source":"feishu","key":"t5-key","text":"T5-EVENT-MARKER","wake":true}')
check_eq "T5 忙时 wake=true 返回 202" "202" "$code"
last_prompt
have_not_text "T5 不打断当前 turn" "T5-EVENT-MARKER" "$WS/last-prompt.json"
wait "$T5_PID" 2>/dev/null || true
sleep 0.6
check_eq "T5 忙时不额外起 turn" "1" "$(prompt_count)"
api_turn "T5-NEXT-USER-MARKER"
last_prompt
have_text "T5 下一轮注入" "T5-EVENT-MARKER" "$WS/last-prompt.json"

# ---------- T6 ----------
fresh
echo 1200 > "$WS/state/mock-turn-ms"
touch "$WS/state/mock-subagent-trigger"
api_turn "T6-USER-MARKER" > "$WS/t6.out" &
T6_PID=$!
if wait_for_text "$WS/state/gateway.log" "subagent finished id=mock-agent-t6"; then
  if grep -F "subagent finished id=mock-agent-t6" "$WS/state/gateway.log" | grep -Fq "busy=true"; then
    pass "T6 子任务在 busy 时完成"
  else
    fail "T6 子任务完成时未处于 busy"
  fi
else
  fail "T6 未收到子任务完成事件"
fi
if wait_for_text "$WS/state/mock-prompts.jsonl" "T6-SUBAGENT-RESULT"; then
  pass "T6 完成后通知进入下一轮"
else
  fail "T6 完成通知丢失"
fi
wait "$T6_PID" 2>/dev/null || true

# ---------- T7 ----------
fresh
code=$(post_inject "$TOKEN" '{"source":"other","key":"t7-old","text":"T7-OLD-EVENT","wake":false}')
check_eq "T7 重启前注入旧事件" "202" "$code"
cat > "$WS/state/boot.md" <<'BOOT'
T7-BOOT-MARKER
当前在跑 harness v2 验收。
BOOT
restart_keep
api_turn "T7-USER-MARKER"
last_prompt
have_text "T7 boot.md 出现在下一条用户消息前" "T7-BOOT-MARKER" "$WS/last-prompt.json"
have_text "T7 boot.md 带启动状态前缀" "（启动状态）" "$WS/last-prompt.json"
have_not_text "T7 不重放旧事件" "T7-OLD-EVENT" "$WS/last-prompt.json"

# ---------- T8 ----------
fresh
for i in $(seq -w 1 11); do
  code=$(post_inject "$TOKEN" "{\"source\":\"job\",\"key\":\"t8-$i\",\"text\":\"T8-EVENT-$i\",\"wake\":false}")
  if [ "$code" != "202" ]; then fail "T8 第 $i 条注入返回 $code"; fi
done
api_turn "T8-USER-1"
last_prompt
have_text "T8 第一轮注入 10 条" "（环境事件 · 10 条）" "$WS/last-prompt.json"
have_text "T8 第一轮含第 10 条" "T8-EVENT-10" "$WS/last-prompt.json"
have_not_text "T8 第 11 条留到下一轮" "T8-EVENT-11" "$WS/last-prompt.json"
api_turn "T8-USER-2"
last_prompt
have_text "T8 第二轮含第 11 条" "T8-EVENT-11" "$WS/last-prompt.json"
have_not_text "T8 第二轮不重复第 1 条" "T8-EVENT-01" "$WS/last-prompt.json"

# ---------- 结果 ----------
echo
echo "T1-T8: $PASS passed, $FAIL failed"
echo "workspace: $WS"
if [ -f "$WS/state/inject.log" ]; then
  echo "inject.log (tail):"
  tail -5 "$WS/state/inject.log"
fi
if [ "$FAIL" -ne 0 ]; then exit 1; fi
exit 0
