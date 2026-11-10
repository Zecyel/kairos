// Local dsh plugin: expose a tiny localhost cancel endpoint that calls the
// public Agent cancel API, so an interrupt aborts the active turn without
// disposing the SDK process or losing session context.
import { createServer } from 'node:http'

export const name = 'kairos-cancel'
export const inject = ['agents']

export function apply(ctx, config = {}) {
  const port = Number(config.port || process.env.KAIROS_CANCEL_PORT || 4191)
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/cancel') {
      let cancelled = 0
      try {
        for (const agent of ctx.agents.list()) {
          if (agent.status === 'running') {
            agent.cancel({ kind: 'user' }, { keepInbox: true })
            cancelled += 1
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, cancelled }))
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }))
      }
      return
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, agents: ctx.agents.list().length }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  server.listen(port, '127.0.0.1', () => {
    try { ctx.logger?.info?.(`kairos-cancel listening on 127.0.0.1:${port}`) } catch { /* ignore */ }
  })
  ctx.effect(() => () => server.close())
}
