import { composeAlias, composePrompt, execArgs, normalizeTarget } from '../core.ts'

export interface Draft {
  name: string
  aliases: string
  description: string
  type: 'prompt' | 'exec' | 'alias'
  prompt: string
  target: string
  command: string
  cwd: string
  timeoutMs: string
  passEnv: string
}
export interface ApiError { index?: number; field?: string; code: string; message: string }
export interface CommandStatus {
  name: string
  configuredNames: string[]
  activeNames: string[]
  conflicts: string[]
  status: 'active' | 'partial' | 'conflict' | 'inactive'
  source: 'global' | 'workspace'
}
export interface Editing {
  originalName?: string
  original?: Draft
  draft: Draft
}
export const blank = (): Draft => ({ name: '', aliases: '', description: '', type: 'prompt', prompt: '', target: '', command: '', cwd: '', timeoutMs: '', passEnv: '' })
export const toDraft = (value: unknown): Draft => {
  const c = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  return ({
  name: String(c.name ?? ''), aliases: Array.isArray(c.aliases) ? c.aliases.join(', ') : '',
  description: String(c.description ?? ''), type: c.type === 'exec' || c.type === 'alias' ? c.type : 'prompt',
  prompt: String(c.prompt ?? ''), target: String(c.target ?? ''), command: String(c.command ?? ''),
  cwd: c.cwd === undefined || c.cwd === 'workspace' ? '' : String(c.cwd),
  timeoutMs: c.timeoutMs === undefined || c.timeoutMs === 30000 ? '' : String(c.timeoutMs),
  passEnv: Array.isArray(c.passEnv) ? c.passEnv.join(', ') : '',
  })
}
export const aliasList = (d: Draft): string[] => d.aliases.split(',').map(s => s.trim()).filter(Boolean)
export function toWire(d: Draft): Record<string, unknown> {
  const out: Record<string, unknown> = { name: d.name.trim(), aliases: aliasList(d), description: d.description, type: d.type }
  if (d.type === 'prompt') out.prompt = d.prompt
  else if (d.type === 'alias') out.target = d.target.trim()
  else {
    out.command = d.command
    if (d.cwd.trim()) out.cwd = d.cwd.trim()
    if (d.timeoutMs.trim()) out.timeoutMs = Number(d.timeoutMs)
    const env = d.passEnv.split(',').map(s => s.trim()).filter(Boolean)
    if (env.length) out.passEnv = env
  }
  return out
}
export const isDirty = (e: Editing): boolean => JSON.stringify(e.draft) !== JSON.stringify(e.original ?? blank())
/** Resolve against the latest list; an externally removed command must be explicitly saved as a new item. */
export function replaceDraft(commands: Draft[], e: Editing): { commands: Draft[]; index: number } | undefined {
  const index = e.originalName === undefined ? commands.length : commands.findIndex(c => c.name === e.originalName)
  if (index < 0) return undefined
  const next = [...commands]
  next[index] = e.draft
  return { commands: next, index }
}
export function duplicateDraft(c: Draft, commands: Draft[]): Draft {
  const used = new Set(commands.flatMap(d => [d.name, ...aliasList(d)]))
  let name = `${c.name}-copy`
  for (let n = 2; used.has(name); n++) name = `${c.name}-copy-${n}`
  return { ...c, name, aliases: '' }
}
export function preview(d: Draft, input: string): string {
  if (d.type === 'prompt') return composePrompt(d.prompt, input)
  if (d.type === 'alias') return composeAlias(normalizeTarget(d.target), input)
  const { env, argv } = execArgs(input)
  return JSON.stringify({ script: d.command, argv, ARGUMENTS: env.ARGUMENTS, cwd: d.cwd.trim() || 'workspace', timeoutMs: d.timeoutMs.trim() ? Number(d.timeoutMs) : 30000, passEnv: d.passEnv.split(',').map(s => s.trim()).filter(Boolean) }, null, 2)
}
