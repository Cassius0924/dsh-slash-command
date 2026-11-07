import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Opt-in: DSH_HOST_CHECKOUT=/opt/deepseek-harness node --test test/host-runtime.mjs
// Uses the checkout's existing built packages; no services, files or deployments are created.
const checkout = process.env.DSH_HOST_CHECKOUT

test('real host preserves session identity and supports command-injected agent scopes', { skip: !checkout }, async () => {
  const root = resolve(checkout)
  const load = path => import(pathToFileURL(join(root, path)).href)
  const { Context } = await load('vendor/cordis/lib/index.js')
  const { default: CommandRuntime } = await load('packages/interaction/commands/lib/index.js')
  const { default: SessionStore, SessionId } = await load('packages/core/session/lib/index.js')
  const { createScope } = await load('packages/core/scope/lib/index.js')
  const ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(CommandRuntime)
    const session = ctx.sessions.create(SessionId('slash-command-runtime-test'))
    const agent = { id: session.id, session }
    let scope
    await ctx.plugin(Object.assign(inner => { scope = createScope(inner, agent) }, { inject: ['commands'] }))
    agent.ctx = scope.ctx
    let invocation
    const child = await agent.ctx.plugin({ inject: ['commands'], apply(inner) {
      inner.commands.register({ name: 'probe', description: 'probe', handler(value) {
        invocation = value
        return { kind: 'success', text: 'ok', pluginMetadata: { type: 'exec' } }
      } })
    } })
    assert.ok(ctx.commands.find(agent, 'probe'))
    assert.equal(ctx.commands.find({ id: 'other' }, 'probe'), undefined)
    const execution = await ctx.commands.execute(agent, '/probe arg', [], new AbortController().signal)
    assert.equal(invocation.agent.session.id, 'slash-command-runtime-test')
    assert.equal(invocation.commandId, execution.commandId)
    assert.match(execution.commandId, /^cmd-[a-f0-9]{8}-\d+$/)
    assert.deepEqual(execution.result, { kind: 'success', text: 'ok' })
    const events = session.snapshotEvents().filter(event => event.type === 'command/run' || event.type === 'command/done')
    assert.deepEqual(Object.keys(events[0].data).sort(), ['args', 'commandId', 'name', 'source'])
    assert.deepEqual(Object.keys(events[1].data).sort(), ['commandId', 'kind', 'text'])
    await child.dispose()
    assert.equal(ctx.commands.find(agent, 'probe'), undefined)
  } finally { await ctx.fiber.dispose() }
})
