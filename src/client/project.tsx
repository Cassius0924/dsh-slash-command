import { useId, useRef, useState, type ReactElement } from 'react'
import type { ApiError, CommandStatus } from './model.ts'
import type { LocaleKey } from './locales.ts'
type T = (key: LocaleKey, params?: Record<string, unknown>) => string
export interface SessionList { ids: string[]; byId: Record<string, { displayTitle?: string; cwd?: string }> }
export type UseSessions = <R>(select: (state: SessionList) => R) => R
interface Project {
  ok: boolean; cwd: string; path: string; revision: string; commands: Record<string, unknown>[]; errors: ApiError[]; exists: boolean; enabled: boolean; needsReload: boolean; commandStatuses: CommandStatus[]; error?: string
}
export function ProjectSection({ t, useSessions }: { t: T; useSessions?: UseSessions }): ReactElement {
  return useSessions ? <SessionProjects t={t} useSessions={useSessions} /> : <ProjectEditor t={t} />
}
function SessionProjects({ t, useSessions }: { t: T; useSessions: UseSessions }): ReactElement {
  const sessions = useSessions(state => state)
  return <ProjectEditor t={t} sessions={sessions} />
}
function ProjectEditor({ t, sessions }: { t: T; sessions?: SessionList }): ReactElement {
  const id = useId()
  const [sessionId, setSessionId] = useState('')
  const selected = useRef('')
  const [project, setProject] = useState<Project>()
  const [disabled, setDisabled] = useState(false)
  const [busy, setBusy] = useState(false)
  const [trusted, setTrusted] = useState(false)
  const [error, setError] = useState('')
  const request = async (action?: 'enable' | 'disable'): Promise<void> => {
    if (busy || !sessionId || (action === 'enable' && !trusted)) return
    setBusy(true); setError('')
    const target = sessionId
    try {
      const response = await fetch(`/api/dsh-slash-command/project${action ? '/' + action : '?sessionId=' + encodeURIComponent(target)}`, action ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: target, revision: action === 'enable' ? project?.revision : undefined }) } : { cache: 'no-store' })
      const body = await response.json() as Project
      if (selected.current !== target) return
      if (!response.ok || !body.ok) throw new Error(body.error ?? body.errors?.map(e => e.message).join('; ') ?? `HTTP ${response.status}`)
      setProject(action === 'disable' ? undefined : body)
      setDisabled(action === 'disable')
      setTrusted(false)
    } catch (e) { if (selected.current === target) setError(String(e)) }
    finally { setBusy(false) }
  }
  const change = (value: string): void => { selected.current = value; setSessionId(value); setProject(undefined); setDisabled(false); setTrusted(false); setError('') }
  return <section className="dsc-project" aria-labelledby={`${id}-title`}>
    <h3 id={`${id}-title`} className="dsc-title">{t('projectTitle')}</h3><p className="dsc-desc">{t('projectHelp')}</p>
    <label className="dsc-label" htmlFor={`${id}-session`}>{t('projectSession')}</label>
    {sessions ? <select id={`${id}-session`} className="dsc-input" value={sessionId} disabled={busy} onChange={e => change(e.target.value)}><option value="">{t('none')}</option>{sessions.ids.map(s => <option key={s} value={s}>{sessions.byId[s]?.displayTitle ?? s} · {sessions.byId[s]?.cwd ?? s}</option>)}</select>
      : <input id={`${id}-session`} className="dsc-input" value={sessionId} disabled={busy} onChange={e => change(e.target.value)} />}
    <button type="button" className="dsc-btn dsc-secondary" disabled={busy || !sessionId} onClick={() => { void request() }}>{busy ? t('loading') : t('projectInspect')}</button>
    {error && <p className="dsc-error" role="alert">{error}</p>}
    {disabled && <p className="dsc-feedback" role="status">{t('projectDisabled')}</p>}
    {project && <>
      <p className="dsc-desc">{project.path}</p><p className="dsc-feedback" role="status">{project.enabled ? t('projectEnabled') : t('projectDisabled')}</p>
      {!project.exists && <p>{t('projectEmpty')}</p>}
      {project.errors?.length > 0 && <ul className="dsc-error">{project.errors.map((e, i) => <li key={i}>{e.index === undefined ? '' : `#${e.index + 1} `}{e.field}: {e.message}</li>)}</ul>}
      {project.commands.length > 0 && <details className="dsc-details" open><summary>{t('preview')}</summary><pre className="dsc-preview">{JSON.stringify(project.commands, null, 2)}</pre></details>}
      <ul className="dsc-rows">{project.commandStatuses?.map(s => <li key={s.name}><code>/{s.name}</code> · {t(`status.${s.status}`)}{s.conflicts.length ? <span className="dsc-error"> · {s.conflicts.map(n => '/' + n).join(', ')}</span> : null}</li>)}</ul>
      {project.enabled ? <button type="button" className="dsc-btn dsc-secondary" disabled={busy} onClick={() => { void request('disable') }}>{t('projectDisable')}</button>
        : project.commands.length > 0 && !project.errors?.length && <><label><input type="checkbox" checked={trusted} disabled={busy} onChange={e => setTrusted(e.target.checked)} /> {t('projectTrust')}</label><button type="button" className="dsc-btn dsc-primary" disabled={busy || !trusted} onClick={() => { void request('enable') }}>{t('projectEnable')}</button></>}
    </>}
  </section>
}
