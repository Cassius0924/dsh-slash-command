import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import fs, { constants, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, open, readFile, rename, writeFile, readdir, rm, stat, symlink } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Bundle the real host entry with only the model-message factory stubbed.
const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, write: false, platform: 'node', format: 'esm', plugins: [{
  name: 'host-fixture', setup(b) {
    b.onResolve({ filter: /^@deepseek-ai\/dsh-llm$/ }, () => ({ path: 'llm', namespace: 'fixture' }))
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const createUserMessage = x => x' }))
  },
}] })
const { apply, inject } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)
const hostBundle = await build({ entryPoints: ['src/host.ts'], bundle: true, write: false, platform: 'node', format: 'esm' })
const { isCommandConflict, SnapshotStore } = await import(`data:text/javascript;base64,${Buffer.from(hostBundle.outputFiles[0].text).toString('base64')}`)
const command = name => ({ name, description: name, type: 'prompt', prompt: 'hello' })
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

async function writeProject(cwd, commands = [command('local')]) {
  const dir = join(cwd, '.dsh')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'slash-commands.json'), JSON.stringify({ commands }))
}

async function fixture(t, initial = [command('old')]) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-slash-test-'))
  assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + '/dsh-slash-test-'))
  const file = join(dir, 'slash-commands.json')
  await writeFile(file, JSON.stringify({ commands: initial }))
  const prior = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  const registered = new Map()
  const scoped = new Map()
  const agents = new Map()
  const routes = new Map()
  const cleanups = []
  const listeners = new Map()
  const emit = (name, payload) => { for (const fn of listeners.get(name) ?? []) fn(payload) }
  const ctx = {
    on(name, fn) { const list = listeners.get(name) ?? []; list.push(fn); listeners.set(name, list) },
    commands: {
      register(def) {
        if (registered.has(def.name)) throw new Error(`command "${def.name}" is already registered`)
        registered.set(def.name, def)
        emit('commands/change')
        return () => { registered.delete(def.name); emit('commands/change') }
      },
      find: (agent, name) => scoped.get(agent)?.get(name) ?? registered.get(name),
    },
    agents: { get: id => agents.get(id) },
    connection: { fetch: { register(route) { routes.set(route.path, route.fetch); return async () => {} } } },
    logger: { warn() {} },
    effect(fn) { cleanups.push(fn()) },
  }
  const dispose = () => { for (const fn of cleanups.splice(0)) fn?.() }
  t.after(async () => {
    dispose()
    if (prior === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prior
    await rm(dir, { recursive: true, force: true })
  })
  apply(new Proxy(ctx, {
    get(target, key, receiver) {
      if (['commands', 'connection', 'workingDirectory', 'agents'].includes(key) && !inject.includes(key)) {
        throw new Error(`cannot get property "${key}" without inject`)
      }
      return Reflect.get(target, key, receiver)
    },
  }))
  const read = async () => (await routes.get('/api/dsh-slash-command/read')()).json()
  const save = (commands, revision) => routes.get('/api/dsh-slash-command/save')(new Request('http://localhost/api/dsh-slash-command/save', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commands, revision }),
  }))
  const request = (path, body) => routes.get(`/api/dsh-slash-command/${path.split('?')[0]}`)(new Request(`http://localhost/api/dsh-slash-command/${path}`, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))
  const agent = (id = 'session-1', cwd = dir) => {
    const agent = { session: { id }, steer() {} }
    const entries = new Map()
    scoped.set(agent, entries)
    agents.set(id, agent)
    agent.cwd = cwd
    ctx.workingDirectory = { ensure: async a => a.cwd ?? dir }
    agent.ctx = { plugin(plugin) {
      const effects = new Set()
      const dispose = async () => { for (const effect of effects) effect(); effects.clear() }
      const scope = Promise.resolve().then(() => plugin.apply({ effect(fn) {
        const nested = []
        const cleanup = () => { for (const effect of nested.reverse()) effect() }
        try {
          for (const effect of fn()) { effects.delete(effect); nested.push(effect) }
        } catch (error) { cleanup(); throw error }
        effects.add(cleanup)
      }, commands: { register(def) {
        if (entries.has(def.name)) throw new Error(`command "${def.name}" is already registered in this scope`)
        entries.set(def.name, def)
        emit('commands/change')
        const unregister = () => {
          if (entries.get(def.name) !== def) return
          entries.delete(def.name)
          emit('commands/change')
        }
        effects.add(unregister)
        return unregister
      } } }))
      scope.dispose = dispose
      return scope
    } }
    return agent
  }
  const detachAgent = agent => {
    agents.delete(agent.session.id)
    emit('agent/disposed', { agent })
  }
  return { dir, file, ctx, registered, scoped, routes, request, agent, detachAgent, read, save, dispose }
}

test('workspace service is declared and shell runs in the session directory', async t => {
  assert.ok(inject.includes('workingDirectory'))
  const f = await fixture(t, [{ name: 'pwd', description: 'pwd', type: 'exec', command: 'pwd' }])
  const agent = {}
  f.ctx.workingDirectory = { ensure: async received => {
    assert.equal(received, agent)
    return f.dir
  } }
  await f.read()
  const result = await f.registered.get('pwd').handler({ agent, rawInput: '', signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.ok(result.text.startsWith(`${f.dir}\ncwd=${f.dir}\nelapsed=`))
  assert.match(result.text, /elapsed=\d+ms$/)
})

test('save requires revision and concurrent writes do not overwrite each other', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  assert.equal((await f.save([], undefined)).status, 428)
  const results = await Promise.all([f.save([command('first')], revision), f.save([command('second')], revision)])
  assert.deepEqual(results.map(r => r.status), [200, 409])
  assert.deepEqual([...f.registered.keys()], ['first'])
  assert.equal((await f.read()).commands[0].name, 'first')
  assert.deepEqual(await readdir(f.dir), ['slash-commands.json'])
})

test('occupied names are skipped while free commands and aliases activate', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  const builtin = { name: 'builtin' }
  f.registered.set('builtin', builtin)
  const response = await f.save([command('new'), { ...command('builtin'), aliases: ['free'] }], revision)
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).conflicts, ['builtin'])
  assert.equal(f.registered.get('builtin'), builtin)
  assert.deepEqual([...f.registered.keys()].sort(), ['builtin', 'free', 'new'])
  assert.deepEqual((await f.read()).activeCommands.map(c => c.name), ['new', 'free'])
  assert.deepEqual(await readdir(f.dir), ['slash-commands.json'])
})

test('unexpected registration failures roll back and preserve disk', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  const original = await readFile(f.file, 'utf8')
  const register = f.ctx.commands.register
  f.ctx.commands.register = def => {
    if (def.name === 'broken') throw new Error('registration failed')
    return register(def)
  }
  assert.equal((await f.save([command('new'), command('broken')], revision)).status, 500)
  assert.deepEqual([...f.registered.keys()], ['old'])
  assert.equal(await readFile(f.file, 'utf8'), original)
})

test('external file edits invalidate the client revision', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  await writeFile(f.file, JSON.stringify({ commands: [command('external')] }))
  assert.equal((await f.save([], revision)).status, 409)
  assert.equal((await f.read()).commands[0].name, 'external')
})

test('a non-regular global config cannot block config requests', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  await f.read()
  await rm(f.file)
  execFileSync('mkfifo', [f.file])
  const fifo = await open(f.file, constants.O_RDWR | constants.O_NONBLOCK)
  const pending = f.read()
  try {
    const loaded = await Promise.race([pending, delay(500)])
    assert.match(loaded?.errors[0].message ?? '', /regular file/)
  } finally {
    f.dispose()
    await fifo.close()
    await pending
  }
})

test('a failed disk commit never runs staged commands or disables enabled projects', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  const { revision } = await f.read()
  await writeProject(f.dir)
  const project = await (await f.request('project?sessionId=session-1')).json()
  await f.request('project/enable', { sessionId: 'session-1', revision: project.revision })
  let steered = false
  let pending
  agent.steer = () => { steered = true }
  const register = f.ctx.commands.register
  f.ctx.commands.register = def => {
    const unregister = register(def)
    if (def.name === 'staged') {
      pending = def.handler({ agent, rawInput: '', signal: new AbortController().signal })
      const temporary = readdirSync(f.dir).find(name => name.endsWith('.tmp'))
      unlinkSync(join(f.dir, temporary))
    }
    return unregister
  }
  assert.equal((await f.save([command('staged')], revision)).status, 500)
  assert.equal((await pending).kind, 'error')
  assert.equal(steered, false)
  assert.deepEqual([...f.registered.keys()], ['old'])
  assert.equal((await f.read()).revision, revision)
  const local = f.ctx.commands.find(agent, 'local')
  assert.equal((await local.handler({ agent, rawInput: '', signal: new AbortController().signal })).kind, 'success')
})

test('an external edit made while staging a save survives and returns a revision conflict', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  const external = JSON.stringify({ commands: [command('external')] })
  const register = f.ctx.commands.register
  f.ctx.commands.register = def => {
    if (def.name === 'staged') writeFileSync(f.file, external)
    return register(def)
  }
  assert.equal((await f.save([command('staged')], revision)).status, 409)
  assert.equal(await readFile(f.file, 'utf8'), external)
  assert.equal(f.registered.has('staged'), false)
})

test('a save cancelled before the disk commit restores the previous commands', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  const controller = new AbortController()
  f.ctx.on('commands/change', () => { if (f.registered.has('staged')) controller.abort() })
  const response = await f.routes.get('/api/dsh-slash-command/save')(new Request('http://localhost/api/dsh-slash-command/save', {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
    body: JSON.stringify({ commands: [command('staged')], revision }),
  }))
  assert.equal(response.status, 400)
  assert.deepEqual([...f.registered.keys()], ['old'])
  assert.equal((await f.read()).revision, revision)
  assert.deepEqual(await readdir(f.dir), ['slash-commands.json'])
})

test('a failed save still invalidates projects when a host observer registers a command', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  const { revision } = await f.read()
  await writeProject(f.dir)
  const project = await (await f.request('project?sessionId=session-1')).json()
  await f.request('project/enable', { sessionId: 'session-1', revision: project.revision })
  const register = f.ctx.commands.register
  f.ctx.on('commands/change', () => {
    if (!f.registered.has('staged') || f.registered.has('local')) return
    register({ ...command('local'), handler: () => ({ kind: 'success', text: 'host' }) })
    const temporary = readdirSync(f.dir).find(name => name.endsWith('.tmp'))
    unlinkSync(join(f.dir, temporary))
  })
  assert.equal((await f.save([command('staged')], revision)).status, 500)
  await f.read()
  const result = await f.ctx.commands.find(agent, 'local').handler({ agent, rawInput: '', signal: new AbortController().signal })
  assert.equal(result.text, 'host')
})

test('disposal during a save unregisters commands whose registration is in progress', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  f.ctx.on('commands/change', () => { if (f.registered.has('staged')) f.dispose() })
  assert.equal((await f.save([command('staged')], revision)).status, 500)
  assert.equal(f.registered.size, 0)
  assert.equal((await f.read()).revision, revision)
})

test('invalid config JSON diagnostics omit the raw input', async t => {
  const f = await fixture(t)
  f.agent()
  const invalid = 'oops-123'
  await writeFile(f.file, invalid)
  await mkdir(join(f.dir, '.dsh'))
  await writeFile(join(f.dir, '.dsh', 'slash-commands.json'), invalid)
  const global = await f.read()
  const workspace = await (await f.request('project?sessionId=session-1')).json()
  assert.match(global.errors[0].message, /invalid JSON/i)
  assert.match(workspace.errors[0].message, /invalid JSON/i)
  assert.doesNotMatch(JSON.stringify({ global, workspace }), /oops-123/)
})

test('malformed UTF-8 cannot activate or overwrite a configuration', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  f.agent()
  const bytes = Buffer.concat([
    Buffer.from('{"commands":[{"name":"next","description":"next","type":"prompt","prompt":"'),
    Buffer.from([0xff]), Buffer.from('"}]}'),
  ])
  await writeProject(f.dir)
  await writeFile(join(f.dir, '.dsh', 'slash-commands.json'), bytes)
  await writeFile(f.file, bytes)
  const global = await f.read()
  assert.equal(global.ok, false)
  assert.match(global.errors[0].message, /UTF-8/)
  assert.equal((await f.save([command('next')], revision)).status, 500)
  assert.deepEqual(await readFile(f.file), bytes)
  assert.deepEqual([...f.registered.keys()], ['old'])
  const project = await (await f.request('project?sessionId=session-1')).json()
  assert.match(project.errors[0].message, /UTF-8/)
  assert.equal((await f.request('project/enable', { sessionId: 'session-1', revision: project.revision })).status, 400)
})

test('mutations reject malformed UTF-8 in JSON bodies', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  const body = Buffer.from(JSON.stringify({ revision, commands: [command('next')] }))
  body[body.indexOf('hello')] = 0xff
  const response = await f.routes.get('/api/dsh-slash-command/save')(new Request('http://localhost/api/dsh-slash-command/save', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  }))
  assert.equal(response.status, 400)
  assert.equal((await f.read()).revision, revision)
})

test('workspace lookup failures return errors instead of executing in process.cwd', async t => {
  const f = await fixture(t, [{ name: 'pwd', description: 'pwd', type: 'exec', command: 'pwd' }])
  await f.read()
  const handler = f.registered.get('pwd').handler
  const invocation = { agent: {}, rawInput: '', signal: new AbortController().signal }
  const result = await handler(invocation)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /working directory/)
  f.ctx.workingDirectory = { ensure: async () => { throw new Error('lookup failed') } }
  assert.match((await handler(invocation)).text, /lookup failed/)
})

test('explicit non-directory cwd fails before execution', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  assert.equal((await f.save([{ name: 'pwd', description: 'pwd', type: 'exec', command: 'pwd', cwd: f.file }], revision)).status, 200)
  const result = await f.registered.get('pwd').handler({ agent: {}, rawInput: '', signal: new AbortController().signal })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /not a directory/)
})

test('shell arguments containing NUL return a command error before launch', async t => {
  const f = await fixture(t, [{ name: 'echo', description: 'echo', type: 'exec', command: 'printf "%s" "$ARGUMENTS"' }])
  const agent = f.agent()
  await f.read()
  const result = await f.registered.get('echo').handler({ agent, rawInput: 'one\0two', signal: new AbortController().signal })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /null character/i)
})

test('invalid hot reload preserves active commands and recovers after correction', async t => {
  const f = await fixture(t)
  await f.read()
  // Let directory-watch initialization complete before exercising file events.
  await new Promise(resolve => setTimeout(resolve, 30))
  await writeFile(f.file, JSON.stringify({ commands: [{ name: 'bad' }] }))
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.deepEqual([...f.registered.keys()], ['old'])
  assert.match((await f.read()).activationError, /required/)
  await writeFile(f.file, JSON.stringify({ commands: [command('fixed')] }))
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.deepEqual([...f.registered.keys()], ['fixed'])
  assert.equal((await f.read()).activationError, undefined)
})

test('startup activates an edit made while the config watcher initializes', async t => {
  const ready = deferred()
  const initialize = deferred()
  const makeDirectory = mkdir
  t.mock.method(fs.promises, 'mkdir', (path, options) => {
    if (path !== process.env.DSH_HOME) return makeDirectory(path, options)
    initialize.resolve()
    return ready.promise
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const f = await fixture(t)
  await initialize.promise
  const reading = f.read()
  try {
    await Promise.race([reading, delay(150)])
    await writeFile(f.file, JSON.stringify({ commands: [command('updated')] }))
  } finally { ready.resolve() }
  await reading
  await f.read()
  assert.deepEqual([...f.registered.keys()], ['updated'])
})

test('conflict adapter recognizes structured codes and exact current host diagnostics only', () => {
  for (const error of [
    new Error('command "x" is already registered'),
    new Error('command "x" is already registered in this scope'),
    new Error('command "x" is already registered (for a per-agent variant, mount a command-injected plugin under that agent\'s `agent.ctx`)'),
    { code: 'COMMAND_CONFLICT', commandName: 'x' },
    { code: 'COMMAND_ALREADY_REGISTERED' },
  ]) assert.equal(isCommandConflict(error, 'x'), true)
  for (const error of [null, 'command "x" is already registered', { message: 'command "x" is already registered unexpectedly' },
    { code: 'COMMAND_CONFLICT', commandName: 'other' }, new Error('command "other" is already registered'), new Error('registration failed')]) {
    assert.equal(isCommandConflict(error, 'x'), false)
  }
})

test('read and save expose per-command and per-entry activation state', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  f.registered.set('occupied', { name: 'occupied' })
  const response = await f.save([{ ...command('occupied'), aliases: ['free'] }, command('yes')], revision)
  const saved = await response.json()
  assert.deepEqual(saved.activationErrors, [])
  assert.deepEqual(saved.commandStatuses.map(s => [s.name, s.status]), [['occupied', 'partial'], ['yes', 'active']])
  assert.deepEqual(saved.commandStatuses[0].activeNames, ['free'])
  assert.deepEqual((await f.read()).commandStatuses, saved.commandStatuses)
  await writeFile(f.file, JSON.stringify({ commands: [{ name: 'invalid' }] }))
  const invalid = await f.read()
  assert.ok(invalid.activationErrors.some(e => e.index === 0 && e.field === 'description'))
  assert.equal(invalid.commandStatuses[0].name, 'invalid')
  assert.equal(invalid.commandStatuses[0].status, 'inactive')
})

test('completed snapshots use real session/command identity and omit executable content', async t => {
  const f = await fixture(t, [{ name: 'show', aliases: ['s'], description: 'Show pwd', type: 'exec', command: 'pwd' }])
  await f.read()
  const agent = f.agent('actual-session')
  const result = await f.registered.get('s').handler({ agent, commandId: 'actual-command', rawInput: 'secret-arguments', signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  const response = await f.request('snapshot?commandId=actual-command')
  assert.equal(response.status, 200)
  const { snapshot } = await response.json()
  assert.equal(snapshot.sessionId, 'actual-session')
  assert.equal(snapshot.commandId, 'actual-command')
  assert.equal(snapshot.entryName, 's')
  assert.equal(snapshot.name, 'show')
  assert.equal(snapshot.type, 'exec')
  assert.equal(snapshot.exec.cwd, f.dir)
  assert.equal(snapshot.exec.truncated, false)
  assert.ok(snapshot.exec.elapsedMs >= 0)
  assert.ok(snapshot.completedAt >= snapshot.startedAt)
  assert.equal(snapshot.outcome, 'success')
  assert.equal(snapshot.command, undefined)
  assert.equal(snapshot.prompt, undefined)
  assert.ok(!JSON.stringify(snapshot).includes('secret-arguments'))
  const persisted = new SnapshotStore(join(f.dir, 'slash-command-snapshots'))
  assert.deepEqual(await persisted.read('actual-session', 'actual-command'), snapshot)
  assert.equal((await f.request('snapshot?commandId=missing')).status, 404)
  assert.equal((await f.request('snapshot?commandId=actual-command&sessionId=other')).status, 404)
})

test('snapshots persist old command identity after edits and detect ambiguous pairing ids', async t => {
  const f = await fixture(t, [command('first')])
  await f.read()
  const one = f.agent('one')
  await f.registered.get('first').handler({ agent: one, commandId: 'shared-id', rawInput: '', signal: new AbortController().signal })
  await f.save([command('second')], (await f.read()).revision)
  assert.equal((await (await f.request('snapshot?commandId=shared-id')).json()).snapshot.name, 'first')
  await f.registered.get('second').handler({ agent: f.agent('two'), commandId: 'shared-id', rawInput: '', signal: new AbortController().signal })
  assert.equal((await f.request('snapshot?commandId=shared-id')).status, 409)
  assert.equal((await (await f.request('snapshot?commandId=shared-id&sessionId=one')).json()).snapshot.name, 'first')
})

test('snapshot reads distinguish invalid identities from a corrupt record', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  await f.read()
  await f.registered.get('old').handler({ agent, commandId: 'sample', rawInput: '', signal: new AbortController().signal })
  const root = join(f.dir, 'slash-command-snapshots')
  const directory = join(root, (await readdir(root))[0])
  const file = join(directory, (await readdir(directory))[0])
  const snapshot = JSON.parse(await readFile(file, 'utf8'))
  await writeFile(file, 'ambiguous commandId')
  const corrupt = await f.request('snapshot?commandId=sample')
  assert.equal(corrupt.status, 500)
  assert.equal((await corrupt.json()).error, 'Invalid snapshot record')
  assert.equal((await f.request(`snapshot?commandId=${'x'.repeat(513)}`)).status, 400)
  assert.equal((await f.request('snapshot?commandId=sample&sessionId=')).status, 400)
  await writeFile(file, JSON.stringify({ ...snapshot, sessionId: 'other' }))
  assert.equal((await f.request('snapshot?commandId=sample')).status, 500)
})

test('snapshots with invalid display metadata fall back to native history', async t => {
  const f = await fixture(t, [{ name: 'show', description: 'show', type: 'exec', command: 'pwd' }])
  const agent = f.agent()
  await f.read()
  await f.registered.get('show').handler({ agent, commandId: 'sample', rawInput: '', signal: new AbortController().signal })
  const root = join(f.dir, 'slash-command-snapshots')
  const directory = join(root, (await readdir(root))[0])
  const file = join(directory, (await readdir(directory))[0])
  const snapshot = JSON.parse(await readFile(file, 'utf8'))
  await writeFile(file, JSON.stringify({ ...snapshot, exec: { ...snapshot.exec, cwd: {} } }))
  assert.equal((await f.request('snapshot?commandId=sample')).status, 500)
})

test('a non-regular snapshot cannot block a history request', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  const agent = f.agent()
  await f.read()
  await f.registered.get('old').handler({ agent, commandId: 'sample', rawInput: '', signal: new AbortController().signal })
  const root = join(f.dir, 'slash-command-snapshots')
  const directory = join(root, (await readdir(root))[0])
  const file = join(directory, (await readdir(directory))[0])
  await rm(file)
  execFileSync('mkfifo', [file])
  const fifo = await open(file, constants.O_RDWR | constants.O_NONBLOCK)
  const pending = f.request('snapshot?commandId=sample')
  try {
    const response = await Promise.race([pending, delay(500)])
    assert.equal(response?.status, 500)
  } finally {
    await fifo.close()
    await pending
  }
})

test('snapshot storage failure does not change command execution or require invented lifecycle ids', async t => {
  const f = await fixture(t, [command('prompt')])
  await f.read()
  await writeFile(join(f.dir, 'slash-command-snapshots'), 'occupied')
  let count = 0
  const agent = { session: { id: 'real-session' }, steer() { count++ } }
  const handler = f.registered.get('prompt').handler
  assert.equal((await handler({ agent, commandId: 'real-id', rawInput: '', signal: new AbortController().signal })).kind, 'success')
  assert.equal((await handler({ agent, rawInput: '', signal: new AbortController().signal })).kind, 'success')
  assert.equal(count, 2)
})

test('aborted invocation does not steer a prompt', async t => {
  const f = await fixture(t, [command('prompt')])
  await f.read()
  let steered = false
  const signal = AbortSignal.abort(new Error('cancelled'))
  await assert.rejects(f.registered.get('prompt').handler({ agent: { steer() { steered = true } }, rawInput: '', signal }), /cancelled/)
  assert.equal(steered, false)
})

test('an empty expanded prompt does not enqueue a model turn', async t => {
  const f = await fixture(t, [{ ...command('prompt'), prompt: ' $ARGUMENTS\n' }])
  const agent = f.agent()
  const steered = []
  agent.steer = message => steered.push(message.content[0].text)
  await f.read()
  const handler = f.registered.get('prompt').handler
  const signal = new AbortController().signal
  assert.equal((await handler({ agent, rawInput: '  ', signal })).kind, 'error')
  assert.deepEqual(steered, [])
  assert.equal((await handler({ agent, rawInput: 'sample', signal })).kind, 'success')
  assert.deepEqual(steered, [' sample\n'])
})

test('alias execution retains outer snapshot identity and captures underlying exec metadata', async t => {
  const f = await fixture(t, [
    { name: 'shell', description: 'shell', type: 'exec', command: 'printf ok' },
    { name: 'shortcut', description: 'shortcut', type: 'alias', target: '/shell' },
  ])
  await f.read()
  const result = await f.registered.get('shortcut').handler({ agent: f.agent(), commandId: 'alias-id', rawInput: '', signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  const { snapshot } = await (await f.request('snapshot?commandId=alias-id')).json()
  assert.equal(snapshot.type, 'alias')
  assert.equal(snapshot.entryName, 'shortcut')
  assert.equal(snapshot.exec.exit, '0')
})

test('exec exposes head and tail, exit failure, cwd, timing and truncation snapshot', async t => {
  const f = await fixture(t, [{ name: 'large', description: 'large', type: 'exec', command: "printf BEGIN; printf 'x%.0s' {1..20000}; printf END >&2; exit 3" }])
  await f.read()
  const result = await f.registered.get('large').handler({ agent: f.agent(), commandId: 'large-id', rawInput: '', signal: new AbortController().signal })
  assert.equal(result.kind, 'error')
  assert.ok(result.text.startsWith('BEGIN'))
  assert.match(result.text, /\[truncated\]/)
  assert.match(result.text, /END\ncwd=/)
  assert.match(result.text, /elapsed=\d+ms\nexit=3$/)
  const { snapshot } = await (await f.request('snapshot?commandId=large-id')).json()
  assert.equal(snapshot.exec.truncated, true)
  assert.ok(snapshot.exec.omittedBytes > 0)
})

test('shell output redacts a protected value split between stdout and stderr', async t => {
  const key = 'DSC_EXAMPLE_PASSWORD'
  const sample = ['example', 'test', 'value'].join('-')
  const prior = process.env[key]
  process.env[key] = sample
  t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior })
  const printSplitAt = offset => `printf "%s" "\${DSC_EXAMPLE_PASSWORD:0:${offset}}"; printf "%s" "\${DSC_EXAMPLE_PASSWORD:${offset}}" >&2`
  const f = await fixture(t, [
    { name: 'render', description: 'render', type: 'exec', passEnv: [key], command: printSplitAt(7) },
    { name: 'vendor', description: 'vendor', type: 'exec', passEnv: [key], command: printSplitAt(18) },
  ])
  const agent = f.agent()
  await f.read()
  const result = await f.registered.get('render').handler({ agent, rawInput: '', signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.ok(!result.text.includes(sample))
  assert.match(result.text, /^\*\*\*\n/)
  process.env[key] = ['ghp_', 'a'.repeat(14), '#sample-tail'].join('')
  const vendor = await f.registered.get('vendor').handler({ agent, rawInput: '', signal: new AbortController().signal })
  assert.equal(vendor.text.split('\n')[0] === '***', true)
})

test('real exec output-limit and timeout remain distinct failure outcomes', async t => {
  const f = await fixture(t, [
    { name: 'overflow', description: 'overflow', type: 'exec', command: "head -c 5000000 /dev/zero | tr '\\0' x" },
    { name: 'slow', description: 'slow', type: 'exec', command: 'sleep 1', timeoutMs: 50 },
  ])
  await f.read()
  const agent = f.agent()
  const signal = new AbortController().signal
  const overflow = await f.registered.get('overflow').handler({ agent, commandId: 'overflow-id', rawInput: '', signal })
  assert.equal(overflow.kind, 'error')
  assert.match(overflow.text, /capture truncated/)
  assert.match(overflow.text, /exit=output-limit$/)
  const { snapshot } = await (await f.request('snapshot?commandId=overflow-id')).json()
  assert.equal(snapshot.exec.captureTruncated, true)
  assert.equal(snapshot.exec.exit, 'output-limit')
  const slow = await f.registered.get('slow').handler({ agent, rawInput: '', signal })
  assert.match(slow.text, /exit=timeout\(SIGKILL\)$/)
})

test('shell reports a spawn failure without echoing oversized arguments and distinguishes a direct signal', async t => {
  const f = await fixture(t, [
    { name: 'signal', description: 'signal', type: 'exec', command: 'kill -TERM "$$"' },
  ])
  const agent = f.agent()
  await f.read()
  const handler = f.registered.get('signal').handler
  const signal = new AbortController().signal
  const killed = await handler({ agent, rawInput: '', signal })
  assert.equal(killed.kind, 'error')
  assert.match(killed.text, /exit=SIGTERM$/)
  const oversized = await handler({ agent, rawInput: 'sample'.repeat(64_000), signal })
  assert.equal(oversized.kind, 'error')
  assert.match(oversized.text, /exit=spawn\(E2BIG\)$/)
  assert.doesNotMatch(oversized.text, /samplesample/)
})

test('shell timeout stops descendants in its own invocation and omits script text from errors', async t => {
  const f = await fixture(t, [
    { name: 'slow', description: 'slow', type: 'exec', command: "(sleep 0.4; touch delayed) & wait", timeoutMs: 100 },
    { name: 'independent', description: 'independent', type: 'exec', command: 'sleep 0.4; printf finished' },
  ])
  const agent = f.agent()
  await f.read()
  const inv = { agent, rawInput: '', signal: new AbortController().signal }
  const [slow, independent] = await Promise.all([
    f.registered.get('slow').handler(inv),
    f.registered.get('independent').handler(inv),
  ])
  assert.equal(independent.kind, 'success')
  assert.match(independent.text, /^finished\n/)
  await assert.rejects(stat(join(f.dir, 'delayed')), { code: 'ENOENT' })
  assert.equal(slow.kind, 'error')
  assert.match(slow.text, /exit=timeout\(SIG[A-Z]+\)$/)
  assert.doesNotMatch(slow.text, /touch delayed/)
})

test('shell cancellation stops a signal-ignoring descendant and persists cancellation', async t => {
  const f = await fixture(t, [
    { name: 'run', description: 'run', type: 'exec', command: "(trap '' TERM; touch ready; sleep 0.5; touch delayed) & wait" },
  ])
  const agent = f.agent()
  await f.read()
  const controller = new AbortController()
  const pending = f.registered.get('run').handler({ agent, commandId: 'cancelled-id', rawInput: '', signal: controller.signal })
  try {
    const until = Date.now() + 1500
    while (!(await stat(join(f.dir, 'ready')).catch(() => undefined))) {
      assert.ok(Date.now() < until, 'descendant did not start')
      await delay(10)
    }
  } finally { controller.abort() }
  const result = await pending
  assert.equal(result.kind, 'error')
  assert.match(result.text, /exit=cancelled$/)
  await delay(550)
  await assert.rejects(stat(join(f.dir, 'delayed')), { code: 'ENOENT' })
  const { snapshot } = await (await f.request('snapshot?commandId=cancelled-id')).json()
  assert.equal(snapshot.exec.exit, 'cancelled')
})

test('shell timeout remains a failure when the script traps TERM and exits cleanly', async t => {
  const f = await fixture(t, [
    { name: 'trap', description: 'trap', type: 'exec', command: "trap 'exit 0' TERM; while :; do sleep 0.05; done", timeoutMs: 100 },
  ])
  const agent = f.agent()
  await f.read()
  const result = await f.registered.get('trap').handler({ agent, rawInput: '', signal: new AbortController().signal })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /exit=timeout\(SIG[A-Z]+\)$/)
})

test('a shell timeout settles even if a daemon still holds the output pipes', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(t, [
    { name: 'daemon', description: 'daemon', type: 'exec', command: 'setsid sleep 2 & wait', timeoutMs: 250 },
  ])
  const agent = f.agent()
  await f.read()
  const result = await f.registered.get('daemon').handler({ agent, rawInput: '', signal: new AbortController().signal })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /exit=timeout\(SIGKILL\)$/)
  const elapsed = Number(result.text.match(/elapsed=(\d+)ms/)?.[1])
  assert.ok(elapsed < 1500, `timeout took ${elapsed}ms`)
})

test('workspace config is opt-in, scoped, revision-checked and lower precedence than host/global', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  await f.read()
  await mkdir(join(f.dir, '.dsh'))
  const projectFile = join(f.dir, '.dsh', 'slash-commands.json')
  await writeFile(projectFile, JSON.stringify({ commands: [command('local'), { ...command('old'), aliases: ['extra'] }, command('builtin')] }))
  f.registered.set('builtin', { name: 'builtin' })
  const read = await (await f.request('project?sessionId=session-1')).json()
  assert.equal(read.enabled, false)
  assert.equal(f.ctx.commands.find(agent, 'local'), undefined)
  assert.equal((await f.request('project/enable', { sessionId: 'session-1' })).status, 428)
  assert.equal((await f.request('project/enable', { sessionId: 'session-1', revision: 'stale' })).status, 409)
  const enabled = await (await f.request('project/enable', { sessionId: 'session-1', revision: read.revision })).json()
  assert.equal(enabled.enabled, true)
  assert.deepEqual(enabled.commandStatuses.map(s => [s.name, s.status]), [['local', 'active'], ['old', 'partial'], ['builtin', 'conflict']])
  assert.ok(f.ctx.commands.find(agent, 'local'))
  assert.equal(f.ctx.commands.find({}, 'local'), undefined)
  assert.equal((await f.read()).commands[0].name, 'old')
  const saved = await f.save([command('newglobal')], (await f.read()).revision)
  assert.equal(saved.status, 200)
  assert.equal(f.ctx.commands.find(agent, 'local'), undefined)
  assert.equal(JSON.parse(await readFile(projectFile, 'utf8')).commands[0].name, 'local')
})

test('new host registrations invalidate projects while separate project scopes stay isolated', async t => {
  const f = await fixture(t)
  const one = f.agent('one')
  const two = f.agent('two')
  await f.read()
  await mkdir(join(f.dir, '.dsh'))
  await writeFile(join(f.dir, '.dsh', 'slash-commands.json'), JSON.stringify({ commands: [command('local')] }))
  for (const sessionId of ['one', 'two']) {
    const config = await (await f.request(`project?sessionId=${sessionId}`)).json()
    await f.request('project/enable', { sessionId, revision: config.revision })
  }
  assert.ok(f.ctx.commands.find(one, 'local'))
  assert.ok(f.ctx.commands.find(two, 'local'))
  f.ctx.commands.register({ name: 'host-new', description: 'new', handler() { return { kind: 'success' } } })
  await f.read()
  assert.equal(f.ctx.commands.find(one, 'local'), undefined)
  assert.equal(f.ctx.commands.find(two, 'local'), undefined)
})

test('disposing an agent removes its workspace scope while retaining another session', async t => {
  const f = await fixture(t)
  const one = f.agent('one')
  const two = f.agent('two')
  await writeProject(f.dir)
  for (const sessionId of ['one', 'two']) {
    const config = await (await f.request(`project?sessionId=${sessionId}`)).json()
    assert.equal((await f.request('project/enable', { sessionId, revision: config.revision })).status, 200)
  }
  f.detachAgent(one)
  await f.read()
  assert.equal(f.ctx.commands.find(one, 'local'), undefined)
  assert.ok(f.ctx.commands.find(two, 'local'))
})

test('workspace changes invalidate approved bytes and cwd rather than executing changed files', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  await f.read()
  await mkdir(join(f.dir, '.dsh'))
  const projectFile = join(f.dir, '.dsh', 'slash-commands.json')
  await writeFile(projectFile, JSON.stringify({ commands: [command('local')] }))
  const first = await (await f.request('project?sessionId=session-1')).json()
  await f.request('project/enable', { sessionId: 'session-1', revision: first.revision })
  const handler = f.ctx.commands.find(agent, 'local').handler
  await writeFile(projectFile, JSON.stringify({ commands: [{ ...command('local'), prompt: 'changed' }] }))
  const result = await handler({ agent, rawInput: '', signal: new AbortController().signal })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /changed/)
  const changed = await (await f.request('project?sessionId=session-1')).json()
  assert.equal(changed.enabled, false)
  assert.equal(changed.needsReload, true)
  assert.equal(f.ctx.commands.find(agent, 'local'), undefined)
  await f.request('project/enable', { sessionId: 'session-1', revision: changed.revision })
  agent.cwd = join(f.dir, '.dsh')
  const moved = await (await f.request('project?sessionId=session-1')).json()
  assert.equal(moved.enabled, false)
  assert.equal(moved.exists, false)
})

test('restoring an edited project file still requires approval once a change was observed', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  await writeProject(f.dir)
  const config = await (await f.request('project?sessionId=session-1')).json()
  await f.request('project/enable', { sessionId: 'session-1', revision: config.revision })
  const handler = f.ctx.commands.find(agent, 'local').handler
  const inv = { agent, rawInput: '', signal: new AbortController().signal }
  await writeProject(f.dir, [command('changed')])
  assert.equal((await handler(inv)).kind, 'error')
  await writeProject(f.dir)
  assert.equal((await handler(inv)).kind, 'error')
  assert.equal((await (await f.request('project?sessionId=session-1')).json()).enabled, false)
})

test('a project config that becomes unreadable requires approval after it is restored', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  await writeProject(f.dir)
  const config = await (await f.request('project?sessionId=session-1')).json()
  await f.request('project/enable', { sessionId: 'session-1', revision: config.revision })
  const handler = f.ctx.commands.find(agent, 'local').handler
  const inv = { agent, rawInput: '', signal: new AbortController().signal }
  const file = join(f.dir, '.dsh', 'slash-commands.json')
  await rm(file)
  await mkdir(file)
  const result = await handler(inv).catch(() => undefined)
  await rm(file, { recursive: true })
  await writeProject(f.dir)
  assert.equal((await handler(inv)).kind, 'error')
  assert.equal(result?.kind, 'error')
})

test('workspace approval is bound to the inspected directory even for identical files', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  const other = join(f.dir, 'other')
  await Promise.all([writeProject(f.dir), writeProject(other)])
  const inspected = await (await f.request('project?sessionId=session-1')).json()
  agent.cwd = other
  const response = await f.request('project/enable', { sessionId: 'session-1', revision: inspected.revision })
  assert.equal(response.status, 409)
  assert.equal(f.ctx.commands.find(agent, 'local'), undefined)
})

test('workspace approval detects a replaced directory at the same path', async t => {
  const f = await fixture(t)
  const cwd = join(f.dir, 'project')
  const agent = f.agent('session-1', cwd)
  await writeProject(cwd)
  const config = await (await f.request('project?sessionId=session-1')).json()
  await f.request('project/enable', { sessionId: 'session-1', revision: config.revision })
  const handler = f.ctx.commands.find(agent, 'local').handler
  await rename(cwd, join(f.dir, 'previous'))
  await writeProject(cwd)
  assert.equal((await handler({ agent, rawInput: '', signal: new AbortController().signal })).kind, 'error')
})

test('workspace approval tracks the resolved target of a directory symlink', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t)
  const first = join(f.dir, 'one')
  const second = join(f.dir, 'two')
  const workspace = join(f.dir, 'workspace')
  const agent = f.agent('session-1', workspace)
  const commands = [{ name: 'local', description: 'local', type: 'exec', command: 'pwd' }]
  await Promise.all([writeProject(first, commands), writeProject(second, commands)])
  await symlink(first, workspace)
  const config = await (await f.request('project?sessionId=session-1')).json()
  await rename(workspace, join(f.dir, 'previous'))
  await symlink(second, workspace)
  const response = await f.request('project/enable', { sessionId: 'session-1', revision: config.revision })
  assert.equal(response.status, 409)
  const current = await (await f.request('project?sessionId=session-1')).json()
  assert.equal(current.cwd, second)
  assert.equal((await f.request('project/enable', { sessionId: 'session-1', revision: current.revision })).status, 200)
  const handler = f.ctx.commands.find(agent, 'local').handler
  const result = await handler({ agent, rawInput: '', signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /cwd=.*\/two\n/)
})

test('workspace shell execution uses the directory whose configuration it checked', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  const other = join(f.dir, 'other')
  await mkdir(other)
  await writeProject(f.dir, [{ name: 'local', description: 'local', type: 'exec', command: 'pwd' }])
  const config = await (await f.request('project?sessionId=session-1')).json()
  await f.request('project/enable', { sessionId: 'session-1', revision: config.revision })
  f.ctx.workingDirectory.ensure = async () => {
    const cwd = agent.cwd
    agent.cwd = other
    return cwd
  }
  const result = await f.ctx.commands.find(agent, 'local').handler({ agent, rawInput: '', signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.equal(result.text.split('\n')[0], f.dir)
})

test('an in-flight workspace command cannot reuse a later activation of the same revision', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  await writeProject(f.dir)
  const config = await (await f.request('project?sessionId=session-1')).json()
  const enable = () => f.request('project/enable', { sessionId: 'session-1', revision: config.revision })
  await enable()
  const blocked = deferred()
  const ensure = f.ctx.workingDirectory.ensure
  f.ctx.workingDirectory.ensure = () => blocked.promise
  const pending = f.ctx.commands.find(agent, 'local').handler({ agent, rawInput: '', signal: new AbortController().signal })
  f.ctx.workingDirectory.ensure = ensure
  try {
    await f.request('project/disable', { sessionId: 'session-1' })
    assert.equal((await enable()).status, 200)
  } finally { blocked.resolve(f.dir) }
  assert.equal((await pending).kind, 'error')
})

test('enabling an already approved workspace leaves in-flight commands current', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  await writeProject(f.dir)
  const config = await (await f.request('project?sessionId=session-1')).json()
  const enable = () => f.request('project/enable', { sessionId: 'session-1', revision: config.revision })
  assert.equal((await enable()).status, 200)
  const blocked = deferred()
  const ensure = f.ctx.workingDirectory.ensure
  f.ctx.workingDirectory.ensure = () => blocked.promise
  const handler = f.ctx.commands.find(agent, 'local').handler
  const pending = handler({ agent, rawInput: '', signal: new AbortController().signal })
  f.ctx.workingDirectory.ensure = ensure
  try { assert.equal((await enable()).status, 200) } finally { blocked.resolve(f.dir) }
  assert.equal((await pending).kind, 'success')
  assert.equal(f.ctx.commands.find(agent, 'local').handler, handler)
})

test('saving the same personal commands preserves active project commands', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  const { commands, revision } = await f.read()
  await writeProject(f.dir)
  const project = await (await f.request('project?sessionId=session-1')).json()
  assert.equal((await f.request('project/enable', { sessionId: 'session-1', revision: project.revision })).status, 200)
  const personal = f.registered.get('old')
  const local = f.ctx.commands.find(agent, 'local')
  const saved = await f.save(commands, revision)
  assert.equal(saved.status, 200)
  assert.notEqual((await saved.json()).revision, revision)
  assert.equal(f.registered.get('old'), personal)
  assert.equal(f.ctx.commands.find(agent, 'local'), local)
})

test('saving unchanged commands retries previously occupied entries', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  const unregister = f.ctx.commands.register(command('taken'))
  const first = await (await f.save([command('taken')], revision)).json()
  assert.deepEqual(first.conflicts, ['taken'])
  unregister()
  const second = await (await f.save(first.commands, first.revision)).json()
  assert.deepEqual(second.conflicts, [])
  assert.ok(f.registered.get('taken')?.handler)
})

test('host registry changes invalidate workspace handlers before queued cleanup', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  const other = f.agent('blocking-session')
  await writeProject(f.dir)
  const config = await (await f.request('project?sessionId=session-1')).json()
  await f.request('project/enable', { sessionId: 'session-1', revision: config.revision })
  const blocked = deferred()
  const entered = deferred()
  f.ctx.workingDirectory.ensure = async a => {
    if (a === other) {
      entered.resolve()
      return blocked.promise
    }
    return f.dir
  }
  const pending = f.request('project?sessionId=blocking-session')
  await entered.promise
  try {
    f.ctx.commands.register({ ...command('local'), handler: () => ({ kind: 'success', text: 'host' }) })
    const result = await f.ctx.commands.find(agent, 'local').handler({ agent, rawInput: '', signal: new AbortController().signal })
    assert.equal(result.kind, 'error')
  } finally {
    blocked.resolve(f.dir)
    await pending
    await f.read()
  }
  assert.equal((await f.ctx.commands.find(agent, 'local').handler()).text, 'host')
})

test('workspace enable reports a conflict if the configuration changes during registration', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  await writeProject(f.dir)
  const config = await (await f.request('project?sessionId=session-1')).json()
  const plugin = agent.ctx.plugin
  agent.ctx.plugin = definition => {
    const scope = plugin(definition)
    return Object.assign(scope.then(() => writeProject(f.dir, [command('changed')])), { dispose: scope.dispose })
  }
  const response = await f.request('project/enable', { sessionId: 'session-1', revision: config.revision })
  assert.equal(response.status, 409)
  assert.equal(f.ctx.commands.find(agent, 'local'), undefined)
})

test('workspace enable reports a conflict if its command scope closes before approval', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  await writeProject(f.dir)
  const config = await (await f.request('project?sessionId=session-1')).json()
  const plugin = agent.ctx.plugin
  agent.ctx.plugin = definition => {
    const scope = plugin(definition)
    return Object.assign(scope.then(scope.dispose), { dispose: scope.dispose })
  }
  const response = await f.request('project/enable', { sessionId: 'session-1', revision: config.revision })
  assert.equal(response.status, 409)
  assert.equal(f.ctx.commands.find(agent, 'local'), undefined)
  assert.equal((await (await f.request('project?sessionId=session-1')).json()).enabled, false)
})

test('a non-regular project config cannot block reads or queued saves', { skip: process.platform === 'win32', timeout: 2000 }, async t => {
  const f = await fixture(t)
  f.agent()
  const { revision } = await f.read()
  const directory = join(f.dir, '.dsh')
  await mkdir(directory)
  execFileSync('mkfifo', [join(directory, 'slash-commands.json')])
  const [response, saved] = await Promise.all([
    f.request('project?sessionId=session-1'),
    f.save([command('changed')], revision),
  ])
  assert.equal(response.status, 400)
  assert.match((await response.json()).errors[0].message, /regular file/)
  assert.equal(saved.status, 200)
})

test('a pending workspace inspection does not hold up personal command saves', async t => {
  const f = await fixture(t)
  f.agent()
  const { revision } = await f.read()
  const blocked = deferred()
  const entered = deferred()
  f.ctx.workingDirectory.ensure = () => { entered.resolve(); return blocked.promise }
  const inspection = f.request('project?sessionId=session-1')
  await entered.promise
  const save = f.save([command('updated')], revision)
  try {
    const result = await Promise.race([save, delay(500)])
    assert.equal(result?.status, 200)
  } finally {
    blocked.resolve(f.dir)
    await Promise.all([inspection, save])
  }
})

test('disabling a project succeeds even when its workspace cannot be inspected', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  await writeProject(f.dir)
  const config = await (await f.request('project?sessionId=session-1')).json()
  assert.equal((await f.request('project/enable', { sessionId: 'session-1', revision: config.revision })).status, 200)
  f.ctx.workingDirectory.ensure = async () => { throw new Error('directory unavailable') }
  const disabled = await f.request('project/disable', { sessionId: 'session-1' })
  assert.equal(disabled.status, 200)
  assert.deepEqual(await disabled.json(), { ok: true, enabled: false })
  assert.equal(f.ctx.commands.find(agent, 'local'), undefined)
})

test('workspace endpoints validate bodies and explicit disable removes scoped names', async t => {
  const f = await fixture(t)
  const agent = f.agent()
  await f.read()
  await mkdir(join(f.dir, '.dsh'))
  await writeFile(join(f.dir, '.dsh', 'slash-commands.json'), JSON.stringify({ commands: [command('local')] }))
  const config = await (await f.request('project?sessionId=session-1')).json()
  await f.request('project/enable', { sessionId: 'session-1', revision: config.revision })
  assert.equal((await f.request('project/disable', { sessionId: 'session-1' })).status, 200)
  assert.equal(f.ctx.commands.find(agent, 'local'), undefined)
  assert.equal((await f.request('project/enable', null)).status, 400)
  assert.equal((await f.request('project?sessionId=missing')).status, 400)
  const response = await f.routes.get('/api/dsh-slash-command/project/enable')(new Request('http://localhost/api/dsh-slash-command/project/enable', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://foreign' }, body: '{}',
  }))
  assert.equal(response.status, 403)
})

test('global save rejects lookalike JSON types and leaves disk unchanged', async t => {
  const f = await fixture(t)
  await f.read()
  const before = await readFile(f.file, 'utf8')
  const response = await f.routes.get('/api/dsh-slash-command/save')(new Request('http://localhost/api/dsh-slash-command/save', {
    method: 'POST', headers: { 'content-type': 'application/json-evil' }, body: '{}',
  }))
  assert.equal(response.status, 415)
  assert.equal(await readFile(f.file, 'utf8'), before)
})

test('browser mutations use the public authority on DSH bridge requests', async t => {
  const f = await fixture(t)
  f.agent()
  const { revision } = await f.read()
  await mkdir(join(f.dir, '.dsh'))
  await writeFile(join(f.dir, '.dsh', 'slash-commands.json'), JSON.stringify({ commands: [command('local')] }))
  const project = await (await f.request('project?sessionId=session-1')).json()
  const post = (path, origin, body) => f.routes.get(`/api/dsh-slash-command/${path}`)(new Request(`http://dsh.internal/api/dsh-slash-command/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', host: 'harness.example:443', origin }, body: JSON.stringify(body),
  }))
  const body = { commands: [command('new')], revision }
  assert.equal((await post('save', 'https://other.example', body)).status, 403)
  assert.equal((await post('save', 'https://harness.example', body)).status, 200)
  const approval = { sessionId: 'session-1', revision: project.revision }
  assert.equal((await post('project/enable', 'https://harness.example', approval)).status, 200)
  assert.equal((await post('project/disable', 'https://harness.example', approval)).status, 200)
})

test('global and project mutation limits count request bytes', async t => {
  const f = await fixture(t)
  const { revision } = await f.read()
  const padding = '界'.repeat(360_000)
  assert.equal((await f.request('save', { commands: [], revision, padding })).status, 413)
  assert.equal((await f.request('project/enable', { sessionId: 'session-1', padding })).status, 413)
  assert.equal((await f.request('project/disable', { sessionId: 'session-1', padding })).status, 413)
  assert.equal((await f.read()).revision, revision)
})

test('project enable rejects invalid config without changing global configuration', async t => {
  const f = await fixture(t)
  f.agent()
  await f.read()
  await mkdir(join(f.dir, '.dsh'))
  await writeFile(join(f.dir, '.dsh', 'slash-commands.json'), '{')
  const read = await (await f.request('project?sessionId=session-1')).json()
  assert.equal(read.errors[0].code, 'type')
  assert.equal((await f.request('project/enable', { sessionId: 'session-1', revision: read.revision })).status, 400)
  assert.deepEqual([...f.registered.keys()], ['old'])
})

test('disposing during startup leaves no registrations and rejects later saves', async t => {
  const f = await fixture(t)
  f.dispose()
  const { revision } = await f.read()
  assert.equal(f.registered.size, 0)
  assert.equal((await f.save([command('late')], revision)).status, 500)
  assert.equal(f.registered.size, 0)
})
