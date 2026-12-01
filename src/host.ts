/** 当前宿主的窄适配面：兼容判断集中在此，不把宿主诊断散布到业务逻辑。 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { execArgs, redactSecrets, scrubEnv, type CommandSource, type ExecOutcome, type SlashCommand } from './core.ts'

const LEGACY_GLOBAL_SUFFIX = " (for a per-agent variant, mount a command-injected plugin under that agent's `agent.ctx`)"
const MAX_BUFFER = 4 * 1024 * 1024

/** 当前宿主抛普通 Error；未来结构化 code 可优先使用，不接受无边界前缀匹配。 */
export function isCommandConflict(error: unknown, name: string): boolean {
  if (typeof error !== 'object' || error === null) return false
  const e = error as { code?: unknown; commandName?: unknown; message?: unknown }
  if (e.code === 'COMMAND_CONFLICT' || e.code === 'COMMAND_ALREADY_REGISTERED') {
    return e.commandName === undefined || e.commandName === name
  }
  if (typeof e.message !== 'string') return false
  const base = `command "${name}" is already registered`
  return e.message === base || e.message === `${base} in this scope` || e.message === `${base}${LEGACY_GLOBAL_SUFFIX}`
}

export function runExec(cmd: SlashCommand, rawInput: string, cwd: string, signal: AbortSignal): Promise<ExecOutcome> {
  const { env, argv } = execArgs(rawInput)
  const start = performance.now()
  return new Promise(resolve => {
    const finish = (exit: string, stdout = '', stderr = ''): void => resolve({
      exit, stdout, stderr, cwd, elapsedMs: Math.max(0, Math.round(performance.now() - start)),
      captureTruncated: exit === 'output-limit',
    })
    if (signal.aborted) return finish('cancelled')
    const detached = process.platform !== 'win32'
    const launchFailure = (error: NodeJS.ErrnoException): string => `spawn(${error.code ?? 'error'})`
    let child
    try {
      child = spawn('/bin/bash', ['-lc', cmd.command!, 'dsh-slash-command', ...argv], {
        cwd, detached, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...scrubEnv(process.env, cmd.passEnv), ...env },
      })
    } catch (error) { return finish(launchFailure(error as NodeJS.ErrnoException)) }

    let exit: string | undefined
    const stop = (reason: string): void => {
      if (exit !== undefined) return
      exit = reason
      // Descendants can keep the pipes open or continue running after Bash exits.
      if (detached && child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL')
        }
      } else child.kill('SIGKILL')
      // A daemon in another process group can still hold the write ends open.
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const cancel = (): void => stop('cancelled')
    const timer = setTimeout(() => stop('timeout(SIGKILL)'), cmd.timeoutMs!)
    signal.addEventListener('abort', cancel, { once: true })

    const capture = (stream: typeof child.stdout): (() => string) => {
      const chunks: Buffer[] = []
      let size = 0
      let truncated = false
      stream.on('data', (chunk: Buffer) => {
        const remaining = MAX_BUFFER - size
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining))
          size += Math.min(chunk.length, remaining)
        }
        if (chunk.length > remaining) {
          truncated = true
          stop('output-limit')
        }
      })
      return () => {
        const bytes = Buffer.concat(chunks, size)
        return truncated ? new StringDecoder('utf8').write(bytes) : bytes.toString('utf8')
      }
    }
    const stdout = capture(child.stdout)
    const stderr = capture(child.stderr)
    child.on('error', error => { exit ??= launchFailure(error) })
    child.once('close', (code, childSignal) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      finish(exit ?? String(code ?? childSignal ?? 'error'), stdout(), stderr())
    })
  })
}

export interface CommandSnapshot {
  version: 1
  sessionId: string
  commandId: string
  name: string
  entryName: string
  type: SlashCommand['type']
  description: string
  source: CommandSource
  display: { title: string; mode: SlashCommand['type'] }
  startedAt: number
  completedAt?: number
  outcome?: 'success' | 'error'
  exec?: { cwd: string; elapsedMs: number; truncated: boolean; captureTruncated: boolean; outputBytes: number; omittedBytes: number; exit: string }
}

export function snapshotOf(cmd: SlashCommand, entryName: string, source: CommandSource, sessionId: string, commandId: string, known: readonly string[] = []): CommandSnapshot {
  return {
    version: 1, sessionId, commandId, name: cmd.name, entryName, type: cmd.type,
    description: redactSecrets(cmd.description, known), source,
    display: { title: `/${entryName}`, mode: cmd.type }, startedAt: Date.now(),
  }
}

const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
const identity = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512

export class SnapshotReadError extends Error {
  constructor(message: string, readonly status: 400 | 409 | 500) { super(message) }
}

/** 插件 sidecar，使用真实宿主 pairing id；不依赖 command/run 可扩展字段。 */
export class SnapshotStore {
  constructor(private readonly directory: string) {}

  private path(sessionId: string, commandId: string): string {
    if (!identity(sessionId) || !identity(commandId)) throw new SnapshotReadError('Invalid snapshot identity', 400)
    return join(this.directory, hash(commandId), `${hash(sessionId)}.json`)
  }

  async save(snapshot: CommandSnapshot): Promise<void> {
    const file = this.path(snapshot.sessionId, snapshot.commandId)
    const tmp = `${file}.${randomUUID()}.tmp`
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    try {
      await writeFile(tmp, `${JSON.stringify(snapshot)}\n`, { flag: 'wx', mode: 0o600 })
      await rename(tmp, file)
    } finally { await unlink(tmp).catch(() => {}) }
  }

  async read(sessionId: string | undefined, commandId: string): Promise<CommandSnapshot | undefined> {
    let file: string
    let text: string
    try {
      if (sessionId === undefined) {
        if (!identity(commandId)) throw new SnapshotReadError('Invalid snapshot identity', 400)
        const directory = join(this.directory, hash(commandId))
        const candidates = (await readdir(directory)).filter(n => /^[a-f0-9]{64}\.json$/.test(n))
        if (candidates.length === 0) return undefined
        if (candidates.length > 1) throw new SnapshotReadError('Ambiguous commandId; supply sessionId', 409)
        file = join(directory, candidates[0]!)
      } else file = this.path(sessionId, commandId)
      text = await readFile(file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw e
    }
    let snapshot: CommandSnapshot | null
    try { snapshot = JSON.parse(text) as CommandSnapshot } catch { snapshot = null }
    if (snapshot?.version !== 1 || snapshot.commandId !== commandId || !identity(snapshot.sessionId)
      || file !== this.path(snapshot.sessionId, commandId)) throw new SnapshotReadError('Invalid snapshot record', 500)
    return snapshot
  }
}
