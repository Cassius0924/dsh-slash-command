import { memo, useState, type ReactElement } from 'react'
import type { LocaleKey } from './locales.ts'
type T = (key: LocaleKey, params?: Record<string, unknown>) => string
export type CommandType = 'prompt' | 'exec' | 'alias'
export interface Snapshot {
  commandId: string
  sessionId: string
  entryName: string
  type: CommandType
  source: 'global' | 'workspace'
  completedAt?: number
  exec?: { cwd: string; elapsedMs: number; truncated: boolean; exit?: string; outputBytes?: number; omittedBytes?: number }
}
interface RunEvent { type: string; seq: number; time: number; data: { commandId: unknown; name?: unknown; args?: unknown; kind?: unknown; text?: unknown } }
interface Match { event: RunEvent; location: unknown }
interface State { name: string; args: string; seq: number; time: number; commandId: string; outcome: null | { kind: 'success' | 'error'; text?: string } }
interface NodeContext { key: string; id: string; state?: State; start?: Match; matches: readonly Match[] }
export const lineOf = (name: string, args: string): string => `/${name}${args && !/^\s/.test(args) ? ' ' : ''}${args}`.trimEnd()
/** Only confirmed execution snapshots claim events; legacy and non-plugin commands keep the host renderer. */
export function snapshotDefinition(snapshots: ReadonlyMap<string, Snapshot>, discover: (id: string, completed: boolean) => void) {
  return {
    kind: 'dsh-slash-command.snapshot', target: 'chat',
    match: (event: RunEvent) => {
      if (event.type !== 'command/run' && event.type !== 'command/done') return null
      const id = String(event.data.commandId)
      discover(id, event.type === 'command/done')
      if (!snapshots.has(id)) return null
      return { id, role: event.type === 'command/run' ? 'start' as const : 'update' as const, exclusive: true as const }
    },
    start: (_context: NodeContext, match: Match): State => ({ name: String(match.event.data.name ?? ''), args: typeof match.event.data.args === 'string' ? match.event.data.args : '', seq: match.event.seq, time: match.event.time, commandId: String(match.event.data.commandId), outcome: null }),
    update: (context: NodeContext & { state: State }, match: Match): State => ({ ...context.state, outcome: { kind: match.event.data.kind === 'error' ? 'error' : 'success', text: typeof match.event.data.text === 'string' ? match.event.data.text : undefined } }),
    buildViewNode: (context: NodeContext) => {
      const done = context.matches.find(m => m.event.type === 'command/done')
      const s = context.state ?? (done ? { name: '', args: '', seq: done.event.seq, time: done.event.time, commandId: String(done.event.data.commandId), outcome: { kind: done.event.data.kind === 'error' ? 'error' as const : 'success' as const, text: typeof done.event.data.text === 'string' ? done.event.data.text : undefined } } : undefined)
      if (!s) return null
      const snapshot = snapshots.get(s.commandId)
      if (!snapshot) return null
      return { key: context.key, id: context.id, kind: 'dsh-slash-command.result', target: 'chat', anchorSeq: s.seq,
        location: context.start?.location ?? context.matches[0]?.location ?? { kind: 'unresolved' }, visibility: 'visible', groupTree: undefined,
        data: { ...s, snapshot },
      }
    },
  }
}

export function outputForSnapshot(text: string, snapshot: Snapshot): string {
  if (!snapshot.exec) return text
  const { cwd, elapsedMs, exit } = snapshot.exec
  const suffix = `cwd=${cwd}\nelapsed=${elapsedMs}ms${exit && exit !== '0' ? `\nexit=${exit}` : ''}`
  return text.endsWith(suffix) ? text.slice(0, -suffix.length).replace(/\n$/, '') : text
}
export function makeSnapshotReply(t: T) {
  return memo(function SnapshotReply({ node }: { node: { data: State & { snapshot: Snapshot } } }): ReactElement | null {
    const { snapshot, outcome, name, args } = node.data
    const [copyStatus, setCopyStatus] = useState('')
    if (snapshot.type === 'prompt' && outcome?.kind !== 'error') return null
    const text = outputForSnapshot(outcome?.text ?? '', snapshot)
    return <div className="dsc-command-result">
      <p className="dsc-reply dsc-mono">{lineOf(name || snapshot.entryName, args)}</p>
      {snapshot.exec && <p className="dsc-meta"><span>cwd: {snapshot.exec.cwd}</span><span>{(snapshot.exec.elapsedMs / 1000).toFixed(2)}s</span>{snapshot.exec.exit !== undefined && <span>exit: {snapshot.exec.exit}</span>}<span>{snapshot.source}</span></p>}
      {outcome === null ? <p className="dsc-reply-muted" role="status">{t('running')}</p>
        : text ? <pre className="dsc-reply dsc-reply-block" data-error={outcome.kind === 'error' || undefined}>{text}</pre>
        : snapshot.type === 'exec' ? <p className="dsc-reply-muted">{t('noOutput')}</p> : null}
      {snapshot.exec?.truncated && <p className="dsc-warn">{t('truncated')}</p>}
      {text && <div className="dsc-meta"><button type="button" className="dsc-btn dsc-secondary dsc-compact" onClick={() => {
        void navigator.clipboard.writeText(text).then(() => setCopyStatus(t('copied'))).catch(() => setCopyStatus(t('copyFailed')))
      }}>{t('copyOutput')}</button><span role="status">{copyStatus}</span></div>}
    </div>
  })
}
