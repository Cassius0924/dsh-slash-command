/**
 * dsh-slash-command host 半边：读 `$DSH_HOME/slash-commands.json`，为每个 name/alias 注册斜杠命令，
 * 监听文件热重载，并通过 `connection.fetch` 暴露 UI 用的 read/save 接口（沿用宿主认证栅栏，仅 owner 可达）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { isUtf8 } from 'node:buffer'
import { watch, type BigIntStats } from 'node:fs'
import { mkdir, realpath, rename, writeFile, unlink, stat } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  commandStatus, composeAlias, composePrompt, execOutput, expandNames, formatExecResult, parseSlashLine, redactExecOutput, redactSecrets, secretValues, validateConfig,
  type CommandSource, type CommandStatus, type FieldError, type SlashCommand,
} from './core.ts'
import { isCommandConflict, openRegularFile, runExec, snapshotOf, SnapshotReadError, SnapshotStore, type CommandSnapshot } from './host.ts'

export const name = 'dsh-slash-command'
export const inject = ['commands', 'connection', 'workingDirectory', 'agents']

const READ_PATH = '/api/dsh-slash-command/read'
const SAVE_PATH = '/api/dsh-slash-command/save'
const MAX_BODY = 1024 * 1024
/** alias 链最大深度，防 a → b → a 这类循环。 */
const MAX_ALIAS_DEPTH = 8
const ALIAS_DEPTH = Symbol('dsh-slash-command.aliasDepth')

// 宿主命令 / agent / connection 的最小结构面，避免依赖额外类型包。
type Result = { kind: 'success'; text?: string; sourceEventSeq?: number } | { kind: 'error'; text: string }
interface AgentFace {
  steer(message: unknown): void
  ctx?: Context
  session?: { id: string }
}
interface WorkspaceApproval {
  cwd: string
  directoryId: string
  isCurrent: () => boolean
  invalidate: () => void
  changed: Result
}
interface Invocation {
  agent: AgentFace
  commandId?: string
  rawInput: string
  signal: AbortSignal
  [ALIAS_DEPTH]?: number
  snapshot?: CommandSnapshot
  workspace?: WorkspaceApproval
}
interface CommandDef {
  name: string
  description: string
  input: { hint: string }
  handler: (inv: Invocation) => Result | Promise<Result>
}
interface CommandsFace {
  register(def: CommandDef): () => void
  find(agent: AgentFace, name: string): CommandDef | undefined
}
interface ConnectionFace {
  fetch: {
    register(route: {
      path: string
      methods: ('GET' | 'POST')[]
      requestBody: 'buffered'
      fetch: (request: Request) => Promise<Response>
    }): () => Promise<void>
  }
}
interface WorkingDirectoryFace { ensure(agent: unknown, signal?: AbortSignal): Promise<string> }

const configPath = (): string => join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'slash-commands.json')

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function parseConfig(text: string): unknown {
  try { return JSON.parse(text) } catch { throw new Error('Invalid JSON in slash command configuration') }
}

function decodeConfig(bytes: Buffer): string {
  if (!isUtf8(bytes)) throw new Error('Slash command configuration must be valid UTF-8')
  return bytes.toString('utf8')
}

const directoryId = ({ dev, ino }: BigIntStats): string => `${dev}:${ino}`

function matchesOrigin(request: Request, origin: string): boolean {
  const url = new URL(request.url)
  if (url.origin !== 'http://dsh.internal') return origin === url.origin
  // DSH's HTTP bridge uses a synthetic URL and preserves the browser-facing Host header.
  const host = request.headers.get('host')
  if (!host || /[\s/\\@?#]/.test(host)) return false
  try {
    const source = new URL(origin)
    return source.origin === origin && (source.protocol === 'http:' || source.protocol === 'https:')
      && new URL(`${source.protocol}//${host}`).origin === source.origin
  } catch { return false }
}

async function mutationBody(request: Request): Promise<{ data: unknown } | Response> {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get('content-type') ?? '')) {
    return json(415, { ok: false, errors: [{ code: 'type', message: 'content-type must be application/json' }] })
  }
  const origin = request.headers.get('origin')
  if (origin !== null && !matchesOrigin(request, origin)) return json(403, { ok: false, errors: [{ code: 'type', message: 'cross-origin request rejected' }] })
  try {
    const bytes = await request.arrayBuffer()
    if (bytes.byteLength > MAX_BODY) return json(413, { ok: false, errors: [{ code: 'range', message: 'body too large' }] })
    return { data: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  } catch {
    return json(400, { ok: false, errors: [{ code: 'type', message: 'body is not valid JSON' }] })
  }
}

function steerText(agent: AgentFace, text: string): void {
  agent.steer(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

/** 工作区解析失败时停止执行，避免在宿主目录运行。 */
async function workspaceOf(ctx: Context, agent: AgentFace, signal: AbortSignal): Promise<string> {
  const wd = Reflect.get(ctx, 'workingDirectory') as WorkingDirectoryFace | undefined
  if (!wd) throw new Error('Session working directory service is unavailable')
  return wd.ensure(agent, signal)
}

function makeHandler(ctx: Context, commands: CommandsFace, cmd: SlashCommand): (inv: Invocation) => Promise<Result> {
  if (cmd.type === 'alias') {
    // 直接调用目标命令的 handler：结果落在本条命令卡片里，不再多出一张卡
    return async (inv) => {
      const depth = (inv[ALIAS_DEPTH] ?? 0) + 1
      if (depth > MAX_ALIAS_DEPTH) return { kind: 'error', text: `/${cmd.name}: alias chain too deep` }
      const line = composeAlias(cmd.target!, inv.rawInput)
      const parsed = parseSlashLine(line)
      const target = parsed && commands.find(inv.agent, parsed.name)
      if (!parsed || !target) return { kind: 'error', text: `/${parsed?.name ?? cmd.name}: unknown command` }
      return target.handler({ ...inv, rawInput: parsed.rawInput, [ALIAS_DEPTH]: depth })
    }
  }
  if (cmd.type === 'prompt') {
    return async inv => {
      const text = composePrompt(cmd.prompt!, inv.rawInput)
      if (!text.trim()) return { kind: 'error', text: `/${cmd.name}: prompt is empty after expanding arguments` }
      steerText(inv.agent, text)
      // steer 出的用户消息就是展示，命令本身不再回显
      return { kind: 'success' }
    }
  }
  return async (inv) => {
    if (inv.rawInput.includes('\0')) return { kind: 'error', text: `/${cmd.name}: shell arguments contain a null character` }
    const workspace = cmd.cwd === undefined || cmd.cwd === 'workspace'
    let cwd: string
    try {
      cwd = workspace ? inv.workspace?.cwd ?? await workspaceOf(ctx, inv.agent, inv.signal) : cmd.cwd!
      const info = await stat(cwd, { bigint: true })
      inv.signal.throwIfAborted()
      if (workspace && inv.workspace && directoryId(info) !== inv.workspace.directoryId) {
        inv.workspace.invalidate()
        return inv.workspace.changed
      }
      if (!info.isDirectory()) throw new Error(`${cwd}: not a directory`)
    } catch (e) {
      if (workspace && inv.workspace && !inv.signal.aborted) inv.workspace.invalidate()
      return { kind: 'error', text: `/${cmd.name}: working directory: ${redactSecrets(String(e), secretValues(process.env))}` }
    }
    if (inv.workspace && !inv.workspace.isCurrent()) return inv.workspace.changed
    // 对标 Hermes quick_commands：只在本机执行并回显，不 steer、不触发模型回合。
    const outcome = await runExec(cmd, inv.rawInput, cwd, inv.signal)
    // 结果会写进会话记录，先遮蔽再显示
    const known = secretValues(process.env)
    const stdout = redactExecOutput(outcome.stdout, outcome.stderr, known)
    const clean = { ...outcome, cwd: redactSecrets(cwd, known), stdout, stderr: '' }
    const output = execOutput(clean)
    if (inv.snapshot) inv.snapshot.exec = {
      cwd: clean.cwd, elapsedMs: outcome.elapsedMs!, exit: outcome.exit,
      truncated: output.truncated || outcome.captureTruncated === true, captureTruncated: outcome.captureTruncated === true,
      outputBytes: output.outputBytes, omittedBytes: output.omittedBytes,
    }
    const text = formatExecResult(clean)
    if (outcome.exit !== '0') return { kind: 'error', text }
    return text === '' ? { kind: 'success' } : { kind: 'success', text }
  }
}

export function apply(ctx: Context): void {
  const commands = Reflect.get(ctx, 'commands') as CommandsFace
  const connection = Reflect.get(ctx, 'connection') as ConnectionFace
  const file = configPath()
  const snapshots = new SnapshotStore(join(dirname(file), 'slash-command-snapshots'))
  const historyHandler = (cmd: SlashCommand, entryName: string, source: CommandSource): CommandDef['handler'] => {
    const handler = makeHandler(ctx, commands, cmd)
    const execute = (inv: Invocation): Result | Promise<Result> =>
      inv.workspace && !inv.workspace.isCurrent() ? inv.workspace.changed : handler(inv)
    return async inv => {
      inv.signal.throwIfAborted()
      // Nested aliases share the outer lifecycle id and retain its original identity.
      if (inv.snapshot || !inv.commandId || !inv.agent.session?.id) return execute(inv)
      const snapshot = snapshotOf(cmd, entryName, source, inv.agent.session.id, inv.commandId, secretValues(process.env))
      const persist = async (): Promise<void> => {
        try { await snapshots.save(snapshot) } catch (e) { ctx.logger.warn(`dsh-slash-command: snapshot failed: ${String(e)}`) }
      }
      await persist()
      try {
        inv.signal.throwIfAborted()
        const result = await execute({ ...inv, snapshot })
        snapshot.outcome = result.kind
        return result
      } catch (e) {
        snapshot.outcome = 'error'
        throw e
      } finally {
        snapshot.completedAt = Date.now()
        await persist()
      }
    }
  }
  let disposers: (() => void)[] = []
  let applied: string | undefined
  let active: SlashCommand[] = []
  let conflicts: string[] = []
  let activeCommands: SlashCommand[] = []
  let commandStatuses: CommandStatus[] = []
  let stopped = false
  let activationError: string | undefined
  let activationErrors: FieldError[] = []
  let ownRegistryEvents: number | undefined
  const mutateRegistry = <T,>(mutate: () => T): T => {
    const parent = ownRegistryEvents
    ownRegistryEvents = 0
    let expected = 0
    try {
      const result = mutate()
      expected = 1
      return result
    } finally {
      // Each successful host mutation emits once. A nested host observer can make additional changes.
      const external = ownRegistryEvents > expected
      ownRegistryEvents = parent
      if (external) registryChanged()
    }
  }
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T,>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn)
    queue = next.catch(() => {})
    return next
  }
  const revision = (text: string): string => createHash('sha256').update(text).digest('hex')
  const readText = async (): Promise<string> => {
    let opened
    try { opened = await openRegularFile(file) } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '{"commands":[]}'
      throw e
    }
    try { return decodeConfig(await opened.handle.readFile()) } finally { await opened.handle.close() }
  }
  const unregisterAll = (): void => {
    const registered = disposers
    disposers = []
    for (const unregister of registered) mutateRegistry(unregister)
  }
  const registerAll = (next: SlashCommand[], isCommitted?: () => boolean): void => {
    const skipped: string[] = []
    const registered: SlashCommand[] = []
    const statuses: CommandStatus[] = []
    for (const cmd of next) {
      const names: string[] = []
      const occupied: string[] = []
      for (const n of expandNames(cmd)) {
        const handler = historyHandler(cmd, n, 'global')
        try {
          const unregister = mutateRegistry(() => commands.register({ name: n, description: cmd.description, input: { hint: '[args]' }, handler: inv => {
            if (isCommitted && !isCommitted()) return { kind: 'error', text: `/${n}: configuration update in progress; retry the command` }
            return handler(inv)
          } }))
          if (stopped) {
            mutateRegistry(unregister)
            throw new Error('Plugin is disposed')
          }
          disposers.push(unregister)
          names.push(n)
        } catch (e) {
          // The host has no public global-name lookup; its registration check is atomic.
          if (isCommandConflict(e, n)) {
            skipped.push(n)
            occupied.push(n)
            continue
          }
          throw e
        }
      }
      if (names.length) registered.push({ ...cmd, name: names[0]!, aliases: names.slice(1) })
      statuses.push(commandStatus(cmd, names, occupied))
    }
    commandStatuses = statuses.map((s, index) => ({ ...s, index }))
    conflicts = skipped
    activeCommands = registered
    if (skipped.length) ctx.logger.warn(`dsh-slash-command: skipped occupied names: ${skipped.map(n => '/' + n).join(', ')}`)
  }
  const replaceRegistrations = (next: SlashCommand[], isCommitted?: () => boolean): void => {
    unregisterAll()
    if (stopped) throw new Error('Plugin is disposed')
    registerAll(next, isCommitted)
  }
  const restore = (): void => {
    if (stopped) return
    try { replaceRegistrations(active) } catch (e) { ctx.logger.warn(`dsh-slash-command: restore failed: ${String(e)}`) }
  }
  const stage = (next: SlashCommand[], text: string) => {
    if (stopped) throw new Error('Plugin is disposed')
    const replace = applied === undefined || conflicts.length > 0 || JSON.stringify(next) !== JSON.stringify(active)
    // The host publishes registrations immediately. Hold execution and workspace invalidation until commit.
    let committed = false
    if (replace) {
      try { replaceRegistrations(next, () => committed) } catch (e) { restore(); throw e }
    }
    const commit = async (): Promise<void> => {
      committed = true
      active = next
      applied = text
      activationError = undefined
      activationErrors = []
      if (replace) {
        registryVersion++
        for (const agent of projects.keys()) await disableProject(agent)
      }
    }
    return { commit, rollback: replace ? restore : undefined }
  }
  async function reload(watchReady?: Promise<void>): Promise<void> {
    return serial(async () => {
      if (stopped) return
      if (watchReady) await watchReady
      if (stopped) return
      try {
        const text = await readText()
        if (stopped) return
        if (text === applied) { activationError = undefined; activationErrors = []; return }
        activationErrors = []
        const { commands: valid, errors } = validateConfig(parseConfig(text))
        activationErrors = errors
        if (errors.length) throw new Error(errors.map(e => e.message).join('; '))
        await stage(valid, text).commit()
      } catch (e) {
        activationError = String(e)
        if (!activationErrors.length) activationErrors = [{ code: 'type', message: String(e) }]
        ctx.logger.warn(`dsh-slash-command: keeping previous config: ${String(e)}`)
      }
    })
  }

  interface ProjectConfig {
    cwd: string
    directoryId: string
    path: string
    revision: string
    commands: SlashCommand[]
    errors: FieldError[]
    exists: boolean
  }
  interface ProjectState {
    revision: string
    registryVersion: number
    stale: boolean
    commandStatuses: CommandStatus[]
    dispose: () => Promise<void>
  }
  const projects = new Map<AgentFace, ProjectState>()
  let registryVersion = 0
  const agents = Reflect.get(ctx, 'agents') as { get(id: string): AgentFace | undefined }
  const isLive = (agent: AgentFace): boolean => !!agent.session && agents.get(agent.session.id) === agent
  const projectAgent = (id: unknown): AgentFace => {
    if (typeof id !== 'string' || id.length === 0) throw new Error('sessionId is required')
    const agent = agents?.get(id)
    if (!agent?.ctx) throw new Error('Live session with scoped commands is required')
    return agent
  }
  const readProjectConfig = async (agent: AgentFace, signal: AbortSignal): Promise<ProjectConfig> => {
    const cwd = await realpath(await workspaceOf(ctx, agent, signal))
    const id = directoryId(await stat(cwd, { bigint: true }))
    const path = join(cwd, '.dsh', 'slash-commands.json')
    const digest = createHash('sha256').update(cwd).update('\0').update(id).update('\0')
    let opened
    try {
      opened = await openRegularFile(path)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { cwd, directoryId: id, path, revision: digest.digest('hex'), commands: [], errors: [], exists: false }
      throw e
    }
    const { handle, size } = opened
    let data: Buffer
    try {
      if (size > MAX_BODY) throw new Error('workspace config is too large')
      const chunks: Buffer[] = []
      let length = 0
      // Limit the descriptor read as well: the file may grow after stat.
      for await (const chunk of handle.createReadStream({ end: MAX_BODY, signal })) {
        chunks.push(chunk)
        length += chunk.length
      }
      if (length > MAX_BODY) throw new Error('workspace config is too large')
      data = Buffer.concat(chunks, length)
    } finally { await handle.close() }
    const rev = digest.update(data).digest('hex')
    try { return { cwd, directoryId: id, path, revision: rev, ...validateConfig(parseConfig(decodeConfig(data))), exists: true } } catch (e) {
      return { cwd, directoryId: id, path, revision: rev, commands: [], errors: [{ code: 'type', message: String(e) }], exists: true }
    }
  }
  const projectConfig = async (agent: AgentFace, signal: AbortSignal): Promise<ProjectConfig> => {
    const approval = projects.get(agent)
    try {
      const config = await readProjectConfig(agent, signal)
      signal.throwIfAborted()
      if (approval && config.revision !== approval.revision) approval.stale = true
      return config
    } catch (e) {
      if (approval && !signal.aborted) approval.stale = true
      throw e
    }
  }
  const disableProject = async (agent: AgentFace): Promise<void> => {
    const state = projects.get(agent)
    projects.delete(agent)
    try { await state?.dispose() } catch (e) { ctx.logger.warn(`dsh-slash-command: workspace cleanup failed: ${String(e)}`) }
  }
  // Invalidate immediately because the host resolves scoped handlers before global ones.
  function registryChanged(): void {
    registryVersion++
    if (!projects.size) return
    void serial(async () => {
      for (const [agent, state] of projects) {
        if (state.registryVersion !== registryVersion) await disableProject(agent)
      }
    })
  }
  const on = Reflect.get(ctx, 'on') as ((event: string, listener: (payload: { agent: AgentFace }) => void) => unknown) | undefined
  if (typeof on === 'function') on.call(ctx, 'commands/change', () => {
    if (ownRegistryEvents === undefined) registryChanged()
    else ownRegistryEvents++
  })
  if (typeof on === 'function') on.call(ctx, 'agent/disposed', ({ agent }) => {
    void serial(async () => { await disableProject(agent) })
  })
  const viewProject = ({ directoryId: _directoryId, ...config }: ProjectConfig, state?: ProjectState, stale = false): Record<string, unknown> => ({
    ...config, enabled: state !== undefined, needsReload: stale, precedence: 'host/global > workspace',
    commandStatuses: state?.commandStatuses ?? config.commands.map(c => commandStatus(c, [], [], 'workspace')),
  })
  const projectView = async (agent: AgentFace, signal: AbortSignal): Promise<Record<string, unknown>> => {
    for (;;) {
      const config = await projectConfig(agent, signal)
      const view = await serial(async () => {
        signal.throwIfAborted()
        if (stopped || !isLive(agent)) throw new Error('Live session with scoped commands is required')
        const state = projects.get(agent)
        const stale = !!state && (state.stale || state.registryVersion !== registryVersion)
        if (stale) await disableProject(agent)
        else if (state && state.revision !== config.revision) return undefined
        return viewProject(config, stale ? undefined : state, stale)
      })
      if (view) return view
    }
  }

  connection.fetch.register({
    path: '/api/dsh-slash-command/snapshot', methods: ['GET'], requestBody: 'buffered',
    fetch: async request => {
      const params = new URL(request.url).searchParams
      const commandId = params.get('commandId')
      if (!commandId) return json(400, { ok: false, error: 'commandId is required' })
      try {
        const snapshot = await snapshots.read(params.get('sessionId') ?? undefined, commandId)
        return snapshot ? json(200, { ok: true, snapshot }) : json(404, { ok: false })
      } catch (e) {
        if (e instanceof SnapshotReadError) return json(e.status, { ok: false, error: e.message })
        return json(500, { ok: false, error: 'Cannot read command snapshot' })
      }
    },
  })
  connection.fetch.register({
    path: '/api/dsh-slash-command/project', methods: ['GET'], requestBody: 'buffered',
    fetch: async request => {
      try {
        const agent = projectAgent(new URL(request.url).searchParams.get('sessionId'))
        return json(200, { ok: true, ...await projectView(agent, request.signal) })
      } catch (e) { return json(400, { ok: false, errors: [{ code: 'type', message: String(e) }] }) }
    },
  })
  for (const action of ['enable', 'disable'] as const) connection.fetch.register({
    path: `/api/dsh-slash-command/project/${action}`, methods: ['POST'], requestBody: 'buffered',
    fetch: async request => {
      const body = await mutationBody(request)
      if (body instanceof Response) return body
      const raw = body.data as { sessionId?: unknown; revision?: unknown } | null
      return serial(async () => {
        try {
          if (stopped) throw new Error('Plugin is disposed')
          const agent = projectAgent(raw?.sessionId)
          request.signal.throwIfAborted()
          if (action === 'disable') {
            await disableProject(agent)
            return json(200, { ok: true, enabled: false })
          }
          const config = await projectConfig(agent, request.signal)
          if (typeof raw?.revision !== 'string') return json(428, { ok: false, error: 'Read workspace configuration before enabling' })
          if (raw.revision !== config.revision) return json(409, { ok: false, error: 'Workspace configuration changed; read before enabling' })
          if (config.errors.length) return json(400, { ok: false, errors: config.errors })
          if (!config.exists) return json(404, { ok: false, error: 'Workspace configuration does not exist' })
          const currentState = projects.get(agent)
          if (currentState && !currentState.stale && currentState.registryVersion === registryVersion) {
            return json(200, { ok: true, ...viewProject(config, currentState) })
          }
          await disableProject(agent)
          const registeringVersion = registryVersion
          const statuses: CommandStatus[] = []
          let state: ProjectState | undefined
          let scopeActive = false
          const isCurrent = (): boolean =>
            !stopped && isLive(agent) && state !== undefined && projects.get(agent) === state && !state.stale && state.registryVersion === registryVersion
          const scope = agent.ctx!.plugin({ inject: ['commands'], apply: (inner: Context) => {
            const registry = Reflect.get(inner, 'commands') as CommandsFace
            inner.effect(function* () {
              const registrations: (() => void)[] = []
              try {
                for (const cmd of config.commands) {
                  const activeNames: string[] = []
                  const occupied: string[] = []
                  for (const n of expandNames(cmd)) {
                    if (commands.find(agent, n)) { occupied.push(n); continue }
                    const handler = historyHandler(cmd, n, 'workspace')
                    const changed: Result = { kind: 'error', text: `/${n}: workspace configuration changed; enable it again before execution` }
                    let unregister: () => void
                    try {
                      unregister = mutateRegistry(() => registry.register({ name: n, description: cmd.description, input: { hint: '[args]' }, handler: async inv => {
                        const approved = state
                        if (!approved || !isCurrent()) return changed
                        try { await projectConfig(inv.agent, inv.signal) } catch {
                          inv.signal.throwIfAborted()
                          return changed
                        }
                        if (!isCurrent()) return changed
                        const invalidate = (): void => { approved.stale = true }
                        return handler({ ...inv, workspace: { cwd: config.cwd, directoryId: config.directoryId, isCurrent, invalidate, changed } })
                      } }))
                    } catch (e) {
                      if (!isCommandConflict(e, n)) throw e
                      occupied.push(n)
                      continue
                    }
                    registrations.push(unregister)
                    activeNames.push(n)
                    yield unregister
                  }
                  statuses.push(commandStatus(cmd, activeNames, occupied, 'workspace'))
                }
                scopeActive = true
              } finally {
                // Cordis runs this cleanup before the yielded disposers, including on agent unload.
                yield () => {
                  scopeActive = false
                  if (state && projects.get(agent) === state) projects.delete(agent)
                  for (const unregister of registrations) mutateRegistry(unregister)
                }
              }
            }, 'dsh-slash-command: workspace registrations')
          } })
          const dispose = (): Promise<void> => scope.dispose()
          try {
            await scope
            const current = await projectConfig(agent, request.signal)
            request.signal.throwIfAborted()
            if (stopped) throw new Error('Plugin is disposed')
            if (!scopeActive || !isLive(agent) || current.revision !== config.revision || registryVersion !== registeringVersion) {
              return json(409, { ok: false, error: 'Workspace or command registry changed; read before enabling' })
            }
            state = { revision: config.revision, registryVersion: registeringVersion, stale: false, commandStatuses: statuses, dispose }
            projects.set(agent, state)
            return json(200, { ok: true, ...viewProject(config, state) })
          } finally { if (!state) await dispose() }
        } catch (e) { return json(400, { ok: false, errors: [{ code: 'type', message: String(e) }] }) }
      })
    },
  })

  // watch 目录而非文件：编辑器/原子 rename 会替换 inode。
  ctx.effect(() => {
    let timer: NodeJS.Timeout | undefined
    const trigger = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => { void reload() }, 300)
    }
    let watcher: ReturnType<typeof watch> | undefined
    const watchReady = mkdir(dirname(file), { recursive: true }).then(() => {
      if (stopped) return
      watcher = watch(dirname(file), (_event, filename) => { if (filename === basename(file)) trigger() })
      watcher.on('error', e => ctx.logger.warn(`dsh-slash-command: watcher error: ${String(e)}`))
    }).catch(e => ctx.logger.warn(`dsh-slash-command: cannot watch ${file}: ${String(e)}`))
    // Take the initial snapshot after watching so edits during startup are observable.
    void reload(watchReady)
    return () => {
      stopped = true
      clearTimeout(timer)
      watcher?.close()
      unregisterAll()
      for (const agent of projects.keys()) void disableProject(agent)
    }
  }, 'dsh-slash-command: config watcher')

  connection.fetch.register({
    path: READ_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => serial(async () => {
      try {
        const text = await readText()
        const raw = parseConfig(text)
        const valid = validateConfig(raw)
        const entries = (raw as { commands?: unknown } | null)?.commands
        const configured: unknown[] = Array.isArray(entries) ? entries : []
        const statuses = configured.map((item, index) => {
          const entry = typeof item === 'object' && item !== null ? item as Record<string, unknown> : {}
          const names = Array.isArray(entry.aliases) ? entry.aliases.filter((n): n is string => typeof n === 'string') : []
          const fallback = commandStatus({ name: typeof entry.name === 'string' ? entry.name : '', aliases: names, type: 'prompt', description: '' }, [], [])
          if (valid.errors.some(e => e.index === index)) return { ...fallback, index }
          const cmd = valid.commands.find(c => c.name === entry.name)
          const appliedCommand = cmd && active.find(c => c.name === cmd.name && JSON.stringify(c) === JSON.stringify(cmd))
          return { ...(appliedCommand ? commandStatuses.find(s => s.name === cmd!.name)! : fallback), index }
        })
        return json(200, { ok: true, commands: configured, revision: revision(text), activationError, activationErrors: valid.errors.length ? valid.errors : activationErrors, conflicts, activeCommands, commandStatuses: statuses })
      } catch (e) {
        return json(500, { ok: false, errors: [{ code: 'type', message: `cannot read config: ${String(e)}` }] })
      }
    }),
  })

  connection.fetch.register({
    path: SAVE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const body = await mutationBody(request)
      if (body instanceof Response) return body
      const raw = body.data
      const { commands: valid, errors } = validateConfig(raw)
      if (errors.length > 0) return json(400, { ok: false, errors })
      const expected = (raw as { revision?: unknown }).revision
      if (typeof expected !== 'string') return json(428, { ok: false, errors: [{ code: 'revision', message: 'Reload configuration before saving' }] })
      return serial(async () => {
        let tmp: string | undefined
        let rollback: (() => void) | undefined
        const conflict = (): Response => json(409, { ok: false, errors: [{ code: 'conflict', message: 'Configuration changed; reload before saving' }] })
        try {
          request.signal.throwIfAborted()
          const previous = await readText()
          if (revision(previous) !== expected) return conflict()
          const text = `${JSON.stringify({ commands: valid }, null, 2)}\n`
          await mkdir(dirname(file), { recursive: true })
          tmp = `${file}.${randomUUID()}.tmp`
          await writeFile(tmp, text, { flag: 'wx', mode: 0o600, signal: request.signal })
          request.signal.throwIfAborted()
          const activation = stage(valid, text)
          rollback = activation.rollback
          if (await readText() !== previous) return conflict()
          if (stopped) throw new Error('Plugin is disposed')
          request.signal.throwIfAborted()
          await rename(tmp, file)
          tmp = undefined
          rollback = undefined
          await activation.commit()
          return json(200, { ok: true, commands: valid, revision: revision(text), conflicts, activeCommands, commandStatuses, activationErrors })
        } catch (e) {
          if (request.signal.aborted) return json(400, { ok: false, errors: [{ code: 'cancelled', message: 'Save cancelled' }] })
          return json(500, { ok: false, errors: [{ code: 'activation', message: String(e) }] })
        } finally {
          rollback?.()
          if (tmp) await unlink(tmp).catch(() => {})
        }
      })
    },
  })
}
