/** 配置解析/校验与文本拼装：纯函数，无 host 依赖，测试直接引用。 */

export const NAME_RE = /^[a-z][a-z0-9_-]*$/
export const DEFAULT_TIMEOUT_MS = 30_000
export const MAX_TIMEOUT_MS = 600_000
export const OUTPUT_LIMIT = 16 * 1024

export interface SlashCommand {
  name: string
  aliases: string[]
  description: string
  type: 'prompt' | 'exec' | 'alias'
  prompt?: string
  command?: string
  /** alias 型：另一条斜杠命令，如 `/compact` 或 `/review 只看 src`。 */
  target?: string
  cwd?: string
  timeoutMs?: number
  /** exec 型：照常传入子进程的密钥类环境变量（默认会被去掉）。 */
  passEnv?: string[]
}

/** `index` 指向 commands 数组下标；缺省表示顶层错误。 */
export interface FieldError {
  index?: number
  field?: string
  code: 'type' | 'required' | 'pattern' | 'duplicate' | 'enum' | 'range'
  message: string
}

/** 与 DSH 的 parseCommand 保持相同的命令名边界，保留分隔符供目标 handler 解析。 */
export function parseSlashLine(line: string): { name: string; rawInput: string } | undefined {
  const match = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u.exec(line)
  if (match) return { name: match[1]!, rawInput: line.slice(match[0].length) }
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

/**
 * 校验并规范化配置。非法条目不会出现在 `commands` 里（整条丢弃），原因写入 `errors`。
 * 名字与别名共用同一命名空间，先出现者胜，后者报 duplicate。
 */
export function validateConfig(raw: unknown): { commands: SlashCommand[]; errors: FieldError[] } {
  const commands: SlashCommand[] = []
  const errors: FieldError[] = []
  if (!isObj(raw) || !Array.isArray(raw.commands)) {
    return { commands, errors: [{ code: 'type', field: 'commands', message: 'commands must be an array' }] }
  }
  const seen = new Set<string>()
  raw.commands.forEach((item: unknown, index) => {
    const bad: FieldError[] = []
    const fail = (field: string, code: FieldError['code'], message: string): void => {
      bad.push({ index, field, code, message })
    }
    if (!isObj(item)) {
      errors.push({ index, code: 'type', message: 'command must be an object' })
      return
    }
    const names: string[] = []
    if (typeof item.name !== 'string' || item.name === '') fail('name', 'required', 'name is required')
    else if (!NAME_RE.test(item.name)) fail('name', 'pattern', `name "${item.name}" must match ${String(NAME_RE)}`)
    else names.push(item.name)
    const aliases: string[] = []
    if (item.aliases !== undefined) {
      if (!Array.isArray(item.aliases)) fail('aliases', 'type', 'aliases must be an array of strings')
      else {
        for (const a of item.aliases as unknown[]) {
          if (typeof a !== 'string') fail('aliases', 'type', 'aliases must be an array of strings')
          else if (!NAME_RE.test(a)) fail('aliases', 'pattern', `alias "${a}" must match ${String(NAME_RE)}`)
          else aliases.push(a)
        }
      }
    }
    const own = [...names, ...aliases]
    const local = new Set<string>()
    for (const n of own) {
      if (seen.has(n) || local.has(n)) fail(n === item.name ? 'name' : 'aliases', 'duplicate', `"${n}" is already used`)
      local.add(n)
    }
    if (!nonEmpty(item.description)) fail('description', 'required', 'description is required')
    if (item.type !== 'prompt' && item.type !== 'exec' && item.type !== 'alias') fail('type', 'enum', 'type must be "prompt", "exec" or "alias"')
    else if (item.type === 'prompt' && !nonEmpty(item.prompt)) fail('prompt', 'required', 'prompt is required for prompt commands')
    else if (item.type === 'exec') {
      if (!nonEmpty(item.command)) fail('command', 'required', 'command is required for exec commands')
      else if (item.command.includes('\0')) fail('command', 'pattern', 'command must not contain a NUL character')
    } else if (item.type === 'alias') {
      const target = typeof item.target === 'string' ? parseSlashLine(normalizeTarget(item.target)) : undefined
      if (!nonEmpty(item.target)) fail('target', 'required', 'target is required for alias commands')
      else if (!target) fail('target', 'pattern', 'target must be a slash command like /compact')
      else if (own.includes(target.name)) fail('target', 'duplicate', `alias /${target.name} cannot target itself`)
    }
    if (item.cwd !== undefined && !(typeof item.cwd === 'string' && !item.cwd.includes('\0') && (item.cwd === 'workspace' || item.cwd.startsWith('/')))) {
      fail('cwd', 'enum', 'cwd must be "workspace" or an absolute path')
    }
    if (item.passEnv !== undefined
      && !(Array.isArray(item.passEnv) && item.passEnv.every(v => typeof v === 'string' && ENV_NAME_RE.test(v)))) {
      fail('passEnv', 'pattern', 'passEnv must be an array of environment variable names')
    }
    if (item.timeoutMs !== undefined
      && !(typeof item.timeoutMs === 'number' && Number.isInteger(item.timeoutMs) && item.timeoutMs >= 1 && item.timeoutMs <= MAX_TIMEOUT_MS)) {
      fail('timeoutMs', 'range', `timeoutMs must be an integer in 1..${MAX_TIMEOUT_MS}`)
    }
    if (bad.length > 0) {
      errors.push(...bad)
      return
    }
    for (const n of local) seen.add(n)
    const cmd: SlashCommand = {
      name: item.name as string,
      aliases,
      description: (item.description as string).trim(),
      type: item.type as SlashCommand['type'],
    }
    if (cmd.type === 'prompt') cmd.prompt = item.prompt as string
    else if (cmd.type === 'alias') cmd.target = normalizeTarget(item.target as string)
    else {
      cmd.command = item.command as string
      cmd.cwd = (item.cwd as string | undefined) ?? 'workspace'
      cmd.timeoutMs = (item.timeoutMs as number | undefined) ?? DEFAULT_TIMEOUT_MS
      if (Array.isArray(item.passEnv) && item.passEnv.length > 0) cmd.passEnv = item.passEnv as string[]
    }
    commands.push(cmd)
  })
  return { commands, errors }
}

/** 名字 + 别名展开成要注册的全部入口名。 */
export const expandNames = (cmd: SlashCommand): string[] => [cmd.name, ...cmd.aliases]

/** `$ARGUMENTS` 原位替换；没有占位符且有参数时以空行拼到末尾。 */
export function composePrompt(prompt: string, rawInput: string): string {
  const args = rawInput.trim()
  if (prompt.includes('$ARGUMENTS')) return prompt.replaceAll('$ARGUMENTS', () => args)
  return args === '' ? prompt : `${prompt}\n\n${args}`
}

/** 统一成 `/name args` 形式。 */
export const normalizeTarget = (target: string): string => {
  const t = target.trim()
  return t.startsWith('/') ? t : `/${t}`
}

/** alias 展开：`$ARGUMENTS` 原位替换；否则参数以空格接在目标命令后。 */
export function composeAlias(target: string, rawInput: string): string {
  const args = rawInput.trim()
  if (target.includes('$ARGUMENTS')) return target.replaceAll('$ARGUMENTS', () => args).trim()
  return args === '' ? target : `${target} ${args}`
}

/**
 * exec 参数以变量形式传入而非拼进脚本（不会被当成代码执行）：
 * `$ARGUMENTS` = 完整参数，`$1 $2 …` / `"$@"` = 按空白拆分的参数。
 */
export function execArgs(rawInput: string): { env: Record<string, string>; argv: string[] } {
  const args = rawInput.trim()
  return { env: { ARGUMENTS: args }, argv: args === '' ? [] : args.split(/\s+/) }
}

/**
 * 名字像密钥的环境变量（对标 Hermes 的子进程 env 过滤）。按 `_` 分段匹配，
 * 所以 `KEYBOARD`、`SSH_AUTH_SOCK` 这类不受影响。
 */
const SECRET_ENV_RE = /(?:^|_)(?:API_?KEY|KEY|KEYS|TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|PASS|CREDENTIALS?|AUTH|COOKIE)(?:_|$)/i
const ENV_KEEP = new Set(['SSH_AUTH_SOCK', 'PWD', 'OLDPWD'])

export const isSecretEnvName = (name: string): boolean => !ENV_KEEP.has(name) && SECRET_ENV_RE.test(name)

/** 去掉密钥类变量，`passEnv` 里列出的照常保留。 */
export function scrubEnv(env: NodeJS.ProcessEnv, passEnv: readonly string[] = []): Record<string, string> {
  const pass = new Set(passEnv)
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (pass.has(k) || !isSecretEnvName(k))) out[k] = v
  }
  return out
}

/** 宿主环境里所有密钥类变量的值（≥ 8 字符），输出中原样出现即遮蔽。 */
export function secretValues(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([k, v]) => v !== undefined && v.length >= 8 && isSecretEnvName(k))
    .map(([, v]) => v!)
    .sort((a, b) => b.length - a.length)
}

const MASK = '***'
const SECRET_NAME = 'api[_-]?key|secret|token|passw(?:or)?d|credential|private[_-]?key'
// Check for a credential word once per field so a long field without an assignment stays linear.
const secretAssignment = (field: string): string => String.raw`(?<![A-Za-z0-9_.-])(["']?(?=[A-Za-z0-9_.-]*?(?:${field}))[A-Za-z0-9_.-]+["']?\s*[:=]\s*)`
const REDACTIONS: [RegExp, string][] = [
  // 私钥块
  [/-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?-----END[A-Z ]*PRIVATE KEY-----/g, `-----BEGIN PRIVATE KEY-----${MASK}-----END PRIVATE KEY-----`],
  // 常见厂商前缀：保留前缀便于辨认
  [/\b((?:sk|pk|rk)-(?:[a-z]+-)?|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA|AIza|hf_|npm_)[A-Za-z0-9_\-]{12,}/g, `$1${MASK}`],
  // Authorization / Proxy-Authorization 头
  [/((?:Proxy-)?Authorization\s*[:=]\s*)(?:(Bearer|Basic|Token)\s+)?[^\s"',]+/gi, `$1$2 ${MASK}`],
  // Check for the next segment once before searching for a JWT prefix inside a hyphenated word.
  [/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{4})([A-Za-z0-9_-]*?)\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]+)?/g, `$1${MASK}`],
  // URL 里的账号密码
  [/:\/\/[^\s/:@]+:[^\s/@]+@/g, `://${MASK}@`],
  [new RegExp(String.raw`${secretAssignment(`${SECRET_NAME}|authorization`)}(["'])(?:\\[^\r\n]|(?!\2)[^\\\r\n])*\2`, 'gi'), `$1$2${MASK}$2`],
  [new RegExp(String.raw`${secretAssignment(SECRET_NAME)}[^\s"',]{4,}`, 'gi'), `$1${MASK}`],
]

/** 遮蔽输出中的密钥：先按已知密钥值精确替换，再按常见格式兜底。 */
export function redactSecrets(text: string, known: readonly string[] = []): string {
  let out = text
  for (const v of known) out = out.split(v).join(MASK)
  for (const [re, to] of REDACTIONS) out = out.replace(re, to)
  return out
}

export function redactExecOutput(stdout: string, stderr: string, known: readonly string[]): string {
  if (!stdout || !stderr) return redactSecrets(stdout || stderr, known)
  // Mask values spanning both streams before a format rule rewrites either fragment.
  for (const value of known) {
    const span = value.length - 1
    if (span <= 0) continue
    const left = stdout.slice(-span)
    const right = stderr.slice(0, span)
    const index = (left + right).indexOf(value)
    if (index === -1) continue
    stdout = stdout.slice(0, stdout.length - left.length + index) + MASK
    stderr = stderr.slice(index + value.length - left.length)
  }
  return redactSecrets(redactSecrets(stdout, known) + redactSecrets(stderr, known), known)
}

export interface ClippedOutput {
  text: string
  truncated: boolean
  outputBytes: number
  omittedBytes: number
}

/** 保留开头与结尾，字节预算含截断标记，两个边界均避开 UTF-8 continuation bytes。 */
export function clipOutput(text: string, limit = OUTPUT_LIMIT): ClippedOutput {
  if (!Number.isInteger(limit) || limit < 32) throw new RangeError('output limit must be an integer >= 32')
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= limit) return { text, truncated: false, outputBytes: buf.length, omittedBytes: 0 }
  const marker = '\n…[truncated]…\n'
  const budget = limit - Buffer.byteLength(marker)
  let head = Math.ceil(budget / 2)
  let tail = buf.length - Math.floor(budget / 2)
  while (head > 0 && (buf[head]! & 0xc0) === 0x80) head--
  while (tail < buf.length && (buf[tail]! & 0xc0) === 0x80) tail++
  return {
    text: `${buf.subarray(0, head).toString('utf8')}${marker}${buf.subarray(tail).toString('utf8')}`,
    truncated: true, outputBytes: buf.length, omittedBytes: tail - head,
  }
}

export interface ExecOutcome {
  exit: string
  stdout: string
  stderr: string
  cwd?: string
  elapsedMs?: number
  /** 捕获达到上限时，尾部仅指已捕获的数据。 */
  captureTruncated?: boolean
}

export const execOutput = (o: ExecOutcome): ClippedOutput => clipOutput(`${o.stdout}${o.stderr}`.trimEnd())

/** 元数据仅在提供时附加；旧调用的短输出/退出码格式保持不变。 */
export function formatExecResult(o: ExecOutcome): string {
  const output = execOutput(o)
  const parts = output.text === '' ? [] : [output.text]
  if (o.captureTruncated) parts.push('[capture truncated: process output exceeded the capture limit]')
  if (o.cwd !== undefined) parts.push(`cwd=${o.cwd}`)
  if (o.elapsedMs !== undefined) parts.push(`elapsed=${Math.max(0, Math.round(o.elapsedMs))}ms`)
  if (o.exit !== '0') parts.push(`exit=${o.exit}`)
  return parts.join('\n')
}

export type CommandSource = 'global' | 'workspace'
export interface CommandStatus {
  index?: number
  name: string
  configured: true
  configuredNames: string[]
  activeNames: string[]
  conflicts: string[]
  status: 'active' | 'partial' | 'conflict' | 'inactive'
  source: CommandSource
  entries: { name: string; configured: true; active: boolean; conflict: boolean }[]
}

/** 状态保留配置主名，即使主名冲突而别名成功，身份也不会随注册结果改变。 */
export function commandStatus(cmd: SlashCommand, activeNames: readonly string[], conflicts: readonly string[], source: CommandSource = 'global'): CommandStatus {
  const configuredNames = expandNames(cmd)
  const activeSet = new Set(activeNames)
  const conflictSet = new Set(conflicts)
  const enabled = configuredNames.filter(n => activeSet.has(n))
  const occupied = configuredNames.filter(n => conflictSet.has(n))
  return {
    name: cmd.name, configured: true, configuredNames, activeNames: enabled, conflicts: occupied, source,
    status: enabled.length === configuredNames.length ? 'active' : enabled.length ? 'partial' : occupied.length ? 'conflict' : 'inactive',
    entries: configuredNames.map(name => ({ name, configured: true, active: activeSet.has(name), conflict: conflictSet.has(name) })),
  }
}
