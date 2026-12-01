import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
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

test('real host scope teardown preserves another session’s approved workspace commands', { skip: !checkout }, async t => {
  const root = resolve(checkout)
  const url = path => pathToFileURL(join(root, path)).href
  const { Context } = await import(url('vendor/cordis/lib/index.js'))
  const { default: CommandRuntime } = await import(url('packages/interaction/commands/lib/index.js'))
  const { default: SessionStore, SessionId } = await import(url('packages/core/session/lib/index.js'))
  const { createScope, scopeTarget } = await import(url('packages/core/scope/lib/index.js'))
  const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, write: false, platform: 'node', format: 'esm', plugins: [{
    name: 'host-runtime', setup(builder) {
      builder.onResolve({ filter: /^@deepseek-ai\/dsh-llm$/ }, () => ({ path: url('packages/llm/llm/lib/index.js'), external: true }))
    },
  }] })
  const plugin = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)
  const dir = await mkdtemp(join(tmpdir(), 'dsh-slash-runtime-'))
  const prior = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    if (prior === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prior
    await rm(dir, { recursive: true, force: true })
  })
  await mkdir(join(dir, '.dsh'))
  await writeFile(join(dir, '.dsh', 'slash-commands.json'), JSON.stringify({ commands: [{ name: 'local', description: 'local', type: 'prompt', prompt: 'hello' }] }))
  await ctx.plugin(SessionStore)
  await ctx.plugin(CommandRuntime)
  const agents = new Map()
  const routes = new Map()
  ctx.provide('agents', agents)
  ctx.provide('workingDirectory', { ensure: async () => dir })
  ctx.provide('connection', { fetch: { register: route => routes.set(route.path, route.fetch) } })
  await ctx.plugin(plugin)
  const request = (path, body) => routes.get(`/api/dsh-slash-command/${path.split('?')[0]}`)(new Request(`http://localhost/api/dsh-slash-command/${path}`, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))
  const create = async id => {
    const session = ctx.sessions.create(SessionId(id))
    const agent = { id: session.id, session, steer() {} }
    const scope = createScope(ctx, agent)
    await scope.ctx.fiber
    agent.ctx = scope.ctx
    agents.set(id, agent)
    const { revision } = await (await request(`project?sessionId=${id}`)).json()
    assert.equal((await request('project/enable', { sessionId: id, revision })).status, 200)
    return { agent, scope }
  }
  const one = await create('slash-command-one')
  const two = await create('slash-command-two')
  assert.ok(ctx.commands.find(one.agent, 'local'))
  assert.ok(ctx.commands.find(two.agent, 'local'))
  await one.scope.dispose()
  agents.delete(one.agent.id)
  ctx.emit(scopeTarget(one.agent, one.agent), 'agent/disposed', { agent: one.agent })
  await request('read')
  assert.equal(ctx.commands.find(one.agent, 'local'), undefined)
  assert.ok(ctx.commands.find(two.agent, 'local'))
})
