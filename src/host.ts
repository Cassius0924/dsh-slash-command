/** 当前宿主的窄适配面：兼容判断集中在此，不把宿主诊断散布到业务逻辑。 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { redactSecrets, type CommandSource, type SlashCommand } from './core.ts'

const LEGACY_GLOBAL_SUFFIX = " (for a per-agent variant, mount a command-injected plugin under that agent's `agent.ctx`)"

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

export function execFailureExit(error: { code?: unknown; killed?: boolean; signal?: string }, aborted: boolean): string {
  if (aborted) return 'cancelled'
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'output-limit'
  if (typeof error.code === 'number') return String(error.code)
  if (error.killed) return `timeout(${error.signal ?? 'killed'})`
  if (error.code === 'ENOENT' || error.code === 'EACCES') return `spawn(${error.code})`
  return String(error.code ?? error.signal ?? 'error')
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

/** 插件 sidecar，使用真实宿主 pairing id；不依赖 command/run 可扩展字段。 */
export class SnapshotStore {
  constructor(private readonly directory: string) {}

  private path(sessionId: string, commandId: string): string {
    if (!identity(sessionId) || !identity(commandId)) throw new Error('invalid snapshot identity')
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
    let text: string
    try {
      let file: string
      if (sessionId === undefined) {
        if (!identity(commandId)) throw new Error('invalid snapshot identity')
        const directory = join(this.directory, hash(commandId))
        const candidates = (await readdir(directory)).filter(n => /^[a-f0-9]{64}\.json$/.test(n))
        if (candidates.length === 0) return undefined
        if (candidates.length > 1) throw new Error('ambiguous commandId; supply sessionId')
        file = join(directory, candidates[0]!)
      } else file = this.path(sessionId, commandId)
      text = await readFile(file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw e
    }
    const snapshot = JSON.parse(text) as CommandSnapshot
    if (snapshot.version !== 1 || (sessionId !== undefined && snapshot.sessionId !== sessionId) || snapshot.commandId !== commandId) throw new Error('invalid snapshot record')
    return snapshot
  }
}
