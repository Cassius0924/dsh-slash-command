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
  originalIndex?: number
  original?: Draft
  draft: Draft
}
export const blank = (): Draft => ({ name: '', aliases: '', description: '', type: 'prompt', prompt: '', target: '', command: '', cwd: '', timeoutMs: '', passEnv: '' })
const fieldText = (value: unknown): string => typeof value === 'string' ? value : ''
const listText = (value: unknown): string => Array.isArray(value) ? value.map(fieldText).filter(Boolean).join(', ') : ''
export const toDraft = (value: unknown): Draft => {
  const c = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  return {
    name: fieldText(c.name), aliases: listText(c.aliases),
    description: fieldText(c.description), type: c.type === 'exec' || c.type === 'alias' ? c.type : 'prompt',
    prompt: fieldText(c.prompt), target: fieldText(c.target), command: fieldText(c.command),
    cwd: c.cwd === 'workspace' ? '' : fieldText(c.cwd),
    timeoutMs: typeof c.timeoutMs === 'number' && c.timeoutMs !== 30000 ? String(c.timeoutMs) : fieldText(c.timeoutMs),
    passEnv: listText(c.passEnv),
  }
}
export const aliasList = (d: Draft): string[] => d.aliases.split(',').map(s => s.trim()).filter(Boolean)
const shellCwd = (value: string): string => value.startsWith('/') ? value : value.trim()
export function toWire(d: Draft): Record<string, unknown> {
  const out: Record<string, unknown> = { name: d.name.trim(), aliases: aliasList(d), description: d.description, type: d.type }
  if (d.type === 'prompt') out.prompt = d.prompt
  else if (d.type === 'alias') out.target = d.target.trim()
  else {
    out.command = d.command
    const cwd = shellCwd(d.cwd)
    if (cwd) out.cwd = cwd
    if (d.timeoutMs.trim()) out.timeoutMs = Number(d.timeoutMs)
    const env = d.passEnv.split(',').map(s => s.trim()).filter(Boolean)
    if (env.length) out.passEnv = env
  }
  return out
}
export const isDirty = (e: Editing): boolean => JSON.stringify(e.draft) !== JSON.stringify(e.original ?? blank())
export function editedCommandIndex(commands: Draft[], e: Editing): number {
  if (e.originalName === undefined) return -1
  const matches = commands.flatMap((command, index) => command.name === e.originalName ? [index] : [])
  if (e.originalIndex === undefined && matches.length === 1) return matches[0]!
  // Hand-edited config can contain duplicate names. Use the original values to find a row after reordering.
  const original = JSON.stringify(e.original)
  if (e.originalIndex !== undefined && matches.includes(e.originalIndex) && JSON.stringify(commands[e.originalIndex]) === original) return e.originalIndex
  return matches.find(index => JSON.stringify(commands[index]) === original) ?? -1
}
export function replaceDraft(commands: Draft[], e: Editing): { commands: Draft[]; index: number } | undefined {
  const index = e.originalName === undefined ? commands.length : editedCommandIndex(commands, e)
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
  return JSON.stringify({ script: d.command, argv, ARGUMENTS: env.ARGUMENTS, cwd: shellCwd(d.cwd) || 'workspace', timeoutMs: d.timeoutMs.trim() ? Number(d.timeoutMs) : 30000, passEnv: d.passEnv.split(',').map(s => s.trim()).filter(Boolean) }, null, 2)
}
