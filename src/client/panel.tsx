/** Settings editor; draft identity stays attached to a command name across list refreshes. */
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import type { LocaleKey } from './locales.ts'
import { ProjectSection, type UseSessions } from './project.tsx'
import { aliasList, blank, duplicateDraft, editedCommandIndex, isDirty, preview, replaceDraft, toDraft, toWire, type ApiError, type CommandStatus, type Draft, type Editing } from './model.ts'

type T = (key: LocaleKey, params?: Record<string, unknown>) => string
export const CHANGED_EVENT = 'dsh-slash-command:changed'
const TYPES = ['prompt', 'exec', 'alias'] as const
// Memory-only recovery preserves drafts when settings close, without persisting scripts or secrets to browser storage.
let retained: { editing: Editing; revision: string } | undefined
interface Payload {
  ok: boolean
  commands?: Record<string, unknown>[]
  revision: string
  commandStatuses?: CommandStatus[]
  activationErrors?: ApiError[]
  activationError?: string
  errors?: ApiError[]
}

export function SlashCommandSection({ t, useSessions }: { t: T; useSessions?: UseSessions }): ReactElement {
  const [commands, setCommands] = useState<Draft[] | null>(null)
  const [revision, setRevision] = useState('')
  const [statuses, setStatuses] = useState<CommandStatus[]>([])
  const [editing, setEditing] = useState<Editing | undefined>(retained?.editing)
  const [deleting, setDeleting] = useState<number>()
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [reloadNeeded, setReloadNeeded] = useState(false)
  const [errors, setErrors] = useState<ApiError[]>([])
  const [activationErrors, setActivationErrors] = useState<ApiError[]>([])
  const [failure, setFailure] = useState<string>()
  const [loadError, setLoadError] = useState<string>()
  const [activationError, setActivationError] = useState<string>()
  const [announce, setAnnounce] = useState('')
  const [pendingSwitch, setPendingSwitch] = useState<{ next?: Editing; deleteIndex?: number }>()
  const recoveryRevision = useRef(retained?.revision)
  const mounted = useRef(true)
  const pending = useRef(false)
  const current = useRef({ editing, revision })
  current.current = { editing, revision }
  const panel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (editing && isDirty(editing)) retained = { editing, revision: revision || recoveryRevision.current || '' }
    else retained = undefined
  }, [editing, revision])
  useEffect(() => {
    const prevent = (event: BeforeUnloadEvent): void => {
      if (current.current.editing && isDirty(current.current.editing)) { event.preventDefault(); event.returnValue = '' }
    }
    window.addEventListener('beforeunload', prevent)
    return () => window.removeEventListener('beforeunload', prevent)
  }, [])
  const accept = (data: Payload): void => {
    setCommands((data.commands ?? []).map(toDraft))
    setRevision(data.revision)
    setStatuses(data.commandStatuses ?? [])
    setActivationErrors(data.activationErrors ?? [])
    setActivationError(data.activationError)
  }
  const load = async (explicit = false): Promise<void> => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setLoadError(undefined)
    setDeleting(undefined)
    setPendingSwitch(undefined)
    try {
      const response = await fetch('/api/dsh-slash-command/read', { cache: 'no-store' })
      const body = await response.json() as Payload
      if (!response.ok || !body.ok) throw new Error(body.errors?.[0]?.message ?? `HTTP ${response.status}`)
      if (!mounted.current) return
      accept(body)
      const recovered = !explicit && recoveryRevision.current !== undefined && recoveryRevision.current !== body.revision
      recoveryRevision.current = body.revision
      setConflict(Boolean(recovered))
      setReloadNeeded(Boolean(recovered))
      if (current.current.editing) setAnnounce(t('draftKept'))
      setFailure(undefined)
      setErrors([])
    } catch (e) {
      if (mounted.current) setLoadError(t('loadFailed', { detail: String(e) }))
    } finally {
      pending.current = false
      if (mounted.current) setBusy(false)
    }
  }
  useEffect(() => {
    mounted.current = true
    void load()
    return () => { mounted.current = false }
  }, [])

  const openEditor = (next?: Editing, deleteIndex?: number): void => {
    if (busy) return
    if (editing && isDirty(editing)) { setPendingSwitch({ next, deleteIndex }); return }
    switchEditor(next, deleteIndex)
  }
  const switchEditor = (next?: Editing, deleteIndex?: number): void => {
    setEditing(next); setDeleting(deleteIndex); setErrors([]); setFailure(undefined); setAnnounce(''); setPendingSwitch(undefined)
  }
  const commit = async (next: Draft[], target: number): Promise<boolean> => {
    if (pending.current || conflict) return false
    pending.current = true
    setBusy(true); setErrors([]); setFailure(undefined); setAnnounce('')
    try {
      const response = await fetch('/api/dsh-slash-command/save', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commands: next.map(toWire), revision }),
      })
      const body = await response.json() as Payload
      if (!mounted.current) return false
      if (response.status === 409 || response.status === 428) { setConflict(true); setReloadNeeded(true); return false }
      if (!response.ok || !body.ok) {
        setErrors((body.errors ?? []).filter(e => e.index === target && e.field))
        const rest = (body.errors ?? []).filter(e => e.index !== target || !e.field)
        if (rest.length || !body.errors?.length) setFailure(t('saveFailed', { detail: rest.map(e => e.message).join('; ') || `HTTP ${response.status}` }))
        return false
      }
      accept(body)
      setAnnounce(t('savedStatus', { active: (body.commandStatuses ?? []).reduce((sum, c) => sum + c.activeNames.length, 0), conflicts: (body.commandStatuses ?? []).reduce((sum, c) => sum + c.conflicts.length, 0) }))
      window.dispatchEvent(new Event(CHANGED_EVENT))
      return true
    } catch (e) { if (mounted.current) setFailure(t('saveFailed', { detail: String(e) })); return false }
    finally { pending.current = false; if (mounted.current) setBusy(false) }
  }
  const saveEditing = async (): Promise<void> => {
    if (!commands || !editing || busy || conflict) return
    const next = replaceDraft(commands, editing)
    if (!next) { setFailure(t('originalMissing')); return }
    if (await commit(next.commands, next.index)) { setEditing(undefined); retained = undefined }
  }
  const confirmDelete = async (index: number): Promise<void> => {
    if (!commands || busy || conflict) return
    if (await commit(commands.filter((_c, row) => row !== index), -1)) setDeleting(undefined)
  }
  const editingIndex = commands && editing ? editedCommandIndex(commands, editing) : -1
  const missing = editing?.originalName !== undefined && commands !== null && editingIndex < 0
  const editor = editing && <Editor key={editing.originalName ?? 'new'} t={t} draft={editing.draft} errors={errors} busy={busy} blocked={conflict || missing}
    onChange={p => { setEditing({ ...editing, draft: { ...editing.draft, ...p } }); setErrors(es => es.filter(e => !(e.field! in p))) }}
    onCancel={() => openEditor()} onSave={() => { void saveEditing() }} />

  return <div className="dsc-section" ref={panel} onKeyDown={event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && editing) { event.preventDefault(); void saveEditing() }
    if (event.key === 'Escape' && editing) { event.preventDefault(); event.stopPropagation(); openEditor() }
  }}>
    <h2 className="dsc-title">{t('title')}</h2>
    <p className="dsc-desc">{t('globalSource')}</p>
    {announce && <p className="dsc-feedback" role="status">{announce}</p>}
    {busy && commands === null && <p role="status">{t('loading')}</p>}
    {activationError && <div className="dsc-notice" role="alert">
      <p>{t('activationFailed', { detail: activationError })}</p>
      {activationErrors.length > 0 && <ul>{activationErrors.map((e, i) => <li key={i}>{e.index === undefined ? '' : `#${e.index + 1} `}{e.field}: {e.message}</li>)}</ul>}
    </div>}
    {conflict && <div className="dsc-notice" role="alert"><span>{t('conflict')}</span><button type="button" className="dsc-btn dsc-secondary" disabled={busy} onClick={() => { void load(true) }}>{t('reloadLatest')}</button></div>}
    {loadError && <div className="dsc-notice" role="alert"><span>{loadError}</span><button type="button" className="dsc-btn dsc-secondary" disabled={busy} onClick={() => { void load(!reloadNeeded) }}>{t('retry')}</button></div>}
    {failure && <p className="dsc-error" role="alert">{failure}</p>}
    {pendingSwitch && <div className="dsc-confirm" role="alertdialog" aria-label={t('unsavedTitle')}>
      <span>{t('unsavedText')}</span><button type="button" className="dsc-btn dsc-secondary" autoFocus onClick={() => setPendingSwitch(undefined)}>{t('keepEditing')}</button>
      <button type="button" className="dsc-btn dsc-danger" onClick={() => switchEditor(pendingSwitch.next, pendingSwitch.deleteIndex)}>{t('discard')}</button>
    </div>}
    {missing && <div className="dsc-notice" role="alert"><span>{t('originalMissing')}</span><button className="dsc-btn dsc-secondary" type="button" disabled={busy} onClick={() => setEditing(editing ? { draft: editing.draft } : undefined)}>{t('saveAsNew')}</button></div>}
    {commands && <div className="dsc-body">
      {commands.length === 0 && !editing && <p className="dsc-desc">{t('empty')}</p>}
      <ul className="dsc-rows">{commands.map((c, index) => {
        const open = editingIndex === index
        const status = statuses[index]
        return <li key={`${index}:${c.name}`} className="dsc-card">
          <div className="dsc-head"><span className="dsc-identity">
            {[c.name, ...aliasList(c)].map((n, entry) => <code key={entry} className={entry === 0 ? 'dsc-name' : 'dsc-tag'} data-conflict={status?.conflicts.includes(n) || undefined}>/{n}</code>)}
            <span className="dsc-tag">{t(`type.${c.type}`)}</span>
            <span className="dsc-tag" data-status={status?.status ?? 'inactive'}>{t(`status.${status?.status ?? 'inactive'}`)}</span>
          </span>
          {!open && deleting !== index && <span className="dsc-actions">
            <button type="button" className="dsc-btn dsc-secondary dsc-compact" disabled={busy} aria-label={t('editOf', { name: c.name })} onClick={() => {
              const originalIndex = commands.some((other, row) => row !== index && other.name === c.name) ? index : undefined
              openEditor({ originalName: c.name, originalIndex, original: c, draft: c })
            }}>{t('edit')}</button>
            <button type="button" className="dsc-btn dsc-secondary dsc-compact" disabled={busy} aria-label={t('duplicateOf', { name: c.name })} onClick={() => openEditor({ draft: duplicateDraft(c, commands) })}>{t('duplicate')}</button>
            <button type="button" className="dsc-btn dsc-danger dsc-compact" disabled={busy} aria-label={t('deleteOf', { name: c.name })} onClick={() => openEditor(undefined, index)}>{t('delete')}</button>
          </span>}</div>
          {!open && <p className="dsc-desc">{c.description}</p>}
          {status?.conflicts.length ? <p className="dsc-warn">{t('nameConflicts', { names: status.conflicts.map(n => '/' + n).join(', ') })}</p> : null}
          {status && <p className="dsc-desc">{t('activeNames', { names: status.activeNames.map(n => '/' + n).join(', ') || t('none') })}</p>}
          {deleting === index && <div className="dsc-confirm" role="alertdialog" aria-label={t('deleteOf', { name: c.name })}>
            <span>{t('deleteConfirm', { name: c.name })}</span>
            <button type="button" className="dsc-btn dsc-secondary" disabled={busy} autoFocus onClick={() => setDeleting(undefined)}>{t('cancel')}</button>
            <button type="button" className="dsc-btn dsc-danger" disabled={busy || conflict} onClick={() => { void confirmDelete(index) }}>{t('delete')}</button>
          </div>}
          {open && editor}
        </li>
      })}</ul>
      {(editing && (editing.originalName === undefined || missing)) && editor}
      {!editing && <button type="button" className="dsc-btn dsc-add" disabled={busy} onClick={() => openEditor({ draft: blank() })}>{t('add')}</button>}
      <p className="dsc-desc">{t('shortcuts')}</p>
    </div>}
    <ProjectSection t={t} useSessions={useSessions} />
  </div>
}

interface EditorProps { t: T; draft: Draft; errors: ApiError[]; busy: boolean; blocked: boolean; onChange: (p: Partial<Draft>) => void; onCancel: () => void; onSave: () => void }
function Editor({ t, draft, errors, busy, blocked, onChange, onCancel, onSave }: EditorProps): ReactElement {
  const base = useId()
  const [args, setArgs] = useState('')
  const [advanced, setAdvanced] = useState(Boolean(draft.cwd || draft.timeoutMs || draft.passEnv))
  useEffect(() => { if (errors.some(e => ['cwd', 'timeoutMs', 'passEnv'].includes(e.field ?? ''))) setAdvanced(true) }, [errors])
  const field = (key: keyof Draft, control: (props: { id: string; 'aria-invalid'?: true; 'aria-describedby'?: string }) => ReactNode, tip?: LocaleKey): ReactElement => {
    const id = `${base}-${key}`
    const error = errors.find(e => e.field === key)
    return <div className="dsc-field"><span className="dsc-label"><label htmlFor={id}>{t(`field.${key}` as LocaleKey)}</label>{tip && <Help label={t('help', { field: t(`field.${key}` as LocaleKey) })} text={t(tip)} />}</span>
      {control({ id, ...(error ? { 'aria-invalid': true, 'aria-describedby': `${id}-err` } : {}) })}
      {error && <span id={`${id}-err`} className="dsc-error" role="alert">{error.message}</span>}
    </div>
  }
  const text = (key: keyof Draft, placeholder?: string) => (p: { id: string }) => <input {...p} className="dsc-input" value={draft[key]} placeholder={placeholder} spellCheck={false} autoComplete="off" onChange={e => onChange({ [key]: e.target.value })} />
  const area = (key: 'prompt' | 'command' | 'target', rows: number, placeholder?: string) => (p: { id: string }) => <textarea {...p} className="dsc-input dsc-area dsc-mono" rows={rows} value={draft[key]} placeholder={placeholder} spellCheck={false} onChange={e => onChange({ [key]: e.target.value })} />
  return <form className="dsc-editor" aria-busy={busy} onSubmit={e => { e.preventDefault(); if (!busy && !blocked) onSave() }}>
    <fieldset className="dsc-fieldset" disabled={busy}><legend className="dsc-sr">{t('editorLegend')}</legend>
      <div className="dsc-segmented" role="group" aria-label={t('field.type')} style={{ '--dsc-index': TYPES.indexOf(draft.type), '--dsc-count': TYPES.length } as CSSProperties}>
        <span className="dsc-indicator" aria-hidden="true" />{TYPES.map(type => <button key={type} type="button" aria-pressed={draft.type === type} className="dsc-segment" onClick={() => onChange({ type })}>{t(`type.${type}`)}</button>)}
      </div>
      <p className="dsc-desc">{t(`intro.${draft.type}`)}</p>
      <div className="dsc-grid">{field('name', p => <span className="dsc-affix"><span aria-hidden="true">/</span><input {...p} className="dsc-bare dsc-mono" value={draft.name} autoFocus autoComplete="off" spellCheck={false} onChange={e => onChange({ name: e.target.value })} /></span>)}{field('aliases', text('aliases', 'rv, r'))}</div>
      {field('description', text('description'))}
      {draft.type === 'prompt' && field('prompt', area('prompt', 5), 'tip.prompt')}
      {draft.type === 'alias' && field('target', area('target', 2, '/compact'), 'tip.target')}
      {draft.type === 'exec' && <>
        {field('command', area('command', 4), 'tip.command')}
        <details open={advanced} onToggle={e => setAdvanced(e.currentTarget.open)} className="dsc-details"><summary>{t('advanced')}</summary><div className="dsc-detail-body">
          <div className="dsc-grid">{field('cwd', text('cwd', 'workspace'), 'tip.cwd')}{field('timeoutMs', text('timeoutMs', '30000'))}</div>
          {field('passEnv', text('passEnv', 'GH_TOKEN'), 'tip.passEnv')}
        </div></details><p className="dsc-warn">{t('execWarn')}</p>
      </>}
      <details className="dsc-details"><summary>{t('preview')}</summary><div className="dsc-detail-body"><label className="dsc-label" htmlFor={`${base}-args`}>{t('previewArgs')}</label><input id={`${base}-args`} className="dsc-input" value={args} onChange={e => setArgs(e.target.value)} /><p className="dsc-desc">{t('previewNote')}</p><pre className="dsc-preview">{preview(draft, args)}</pre></div></details>
    </fieldset>
    <div className="dsc-editor-actions"><button type="button" className="dsc-btn dsc-secondary" disabled={busy} onClick={onCancel}>{t('cancel')}</button><button type="submit" className="dsc-btn dsc-primary" disabled={busy || blocked || !draft.name.trim()}>{busy ? t('saving') : t('save')}</button></div>
  </form>
}
function Help({ label, text }: { label: string; text: string }): ReactElement {
  const id = useId()
  return <span className="dsc-help"><button type="button" className="dsc-help-btn" aria-label={label} aria-describedby={id}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M9.5 9a2.5 2.5 0 0 1 5 0c0 2-2.5 2-2.5 4" /><circle cx="12" cy="16.5" r=".6" fill="currentColor" /></svg></button><span id={id} role="tooltip" className="dsc-tip">{text}</span></span>
}
