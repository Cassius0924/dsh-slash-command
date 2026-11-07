/**
 * dsh-slash-command client 半边：设置弹窗里的「自定义命令」分区（settings.section），
 * 以及会话里命令的气泡 + 回复呈现（见 chat.tsx）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { snapshotDefinition, makeSnapshotReply, type Snapshot } from './chat.tsx'
import { en, NS, zh, type LocaleKey } from './locales.ts'
import { SlashCommandSection } from './panel.tsx'

export const name = 'dsh-slash-command'
export const inject = ['slots', 'locale']

type Translate = (key: LocaleKey, params?: Record<string, unknown>) => string

interface ClientContext extends Context {
  slots: {
    inject(key: string, callback: () => unknown): () => void
    register(options: { name: string; id?: string; key?: string; order?: number; locale?: string; label?: () => string }, component: unknown): () => void
  }
  uiConversation: { events: { register(definition: unknown): () => void } }
  locale: {
    register(ns: string, dictionaries: { zh: Record<string, string>; en: Record<string, string> }): () => void
    bind(ns: string): Translate
  }
}

// 只用原生 --dsw-* token，取值对齐 ui-settings-models / ui-primitives 的设置页样式。
const css = `
.dsc-section{display:flex;flex-direction:column;gap:12px;max-width:720px;color:var(--dsw-alias-label-primary)}
.dsc-title{margin:0;font-size:16px;line-height:24px;font-weight:500}
.dsc-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.dsc-body{display:flex;flex-direction:column;gap:8px;margin-top:12px}
.dsc-rows{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.dsc-body>.dsc-editor{margin-top:0}
.dsc-card{border:.5px solid var(--dsw-alias-settings-card-stroke);background:var(--dsw-alias-settings-card-fill);border-radius:var(--dsw-radius-xl);padding:12px 14px;display:flex;flex-direction:column;gap:6px;}
.dsc-head{display:flex;flex-wrap:wrap;align-items:center;gap:10px;min-height:28px}
.dsc-identity{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.dsc-name{overflow-wrap:anywhere;font-family:var(--ds-font-family-code);font-size:14px;line-height:22px;font-weight:500}
.dsc-tag{overflow-wrap:anywhere;min-width:0;padding:1px 6px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xs);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}
code.dsc-tag{font-family:var(--ds-font-family-code)}
.dsc-desc{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsc-actions{display:inline-flex;align-items:center;gap:4px;margin-left:auto}
.dsc-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:36px;padding:0 14px;border:none;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;cursor:pointer}
.dsc-btn:disabled{opacity:.4;cursor:default}
.dsc-btn:focus-visible,.dsc-help-btn:focus-visible,.dsc-segment:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}
.dsc-compact{height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm);font-size:12px;line-height:18px}
.dsc-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.dsc-secondary{border:.5px solid var(--dsw-alias-border-l3)}
.dsc-danger{color:var(--dsw-alias-state-error-primary)}
.dsc-danger-fill{background:var(--dsw-alias-state-error-primary);color:#fff}
.dsc-add{width:100%;height:44px;border:1px dashed var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-lg)}
@media (hover:hover){
.dsc-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}
.dsc-secondary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-solid)}
.dsc-add:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dsc-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}
.dsc-danger-fill:hover:not(:disabled){filter:brightness(.92)}
.dsc-segment:hover{color:var(--dsw-alias-label-primary)}
.dsc-help:hover .dsc-tip{display:block}
.dsc-help-btn:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-tertiary)}
}
.dsc-confirm{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;margin-top:4px;padding:10px 12px;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-module-platform);font-size:13px;line-height:20px}
.dsc-editor{display:flex;flex-direction:column;gap:14px;margin-top:6px;padding:14px 16px;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-module-platform)}
.dsc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:14px}
.dsc-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.dsc-label{display:inline-flex;align-items:center;gap:8px;font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.dsc-input,.dsc-affix{box-sizing:border-box;width:100%;min-height:32px;padding:4px 8px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;outline:none}
.dsc-input:focus,.dsc-affix:focus-within{border-color:var(--dsw-alias-state-business-primary)}
.dsc-input[aria-invalid],.dsc-affix:has([aria-invalid]){border-color:var(--dsw-alias-state-error-primary)}
.dsc-input::placeholder{color:var(--dsw-alias-label-dimmed)}
.dsc-area{resize:vertical;min-height:72px}
.dsc-mono{font-family:var(--ds-font-family-code);font-size:13px}
.dsc-affix{display:flex;align-items:center;gap:2px;font-family:var(--ds-font-family-code);color:var(--dsw-alias-label-tertiary)}
.dsc-bare{flex:1;min-width:0;padding:0;border:none;outline:none;background:transparent;color:var(--dsw-alias-label-primary);font-size:14px;line-height:22px}
.dsc-segmented{position:relative;display:inline-grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:2px;align-self:flex-start;padding:4px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-interactive-bg-hover)}
.dsc-indicator{position:absolute;top:4px;left:4px;width:calc((100% - 8px - 2px * (var(--dsc-count) - 1)) / var(--dsc-count));height:calc(100% - 8px);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);transform:translateX(calc(var(--dsc-index) * (100% + 2px)));transition:transform 160ms ease;pointer-events:none}
.dsc-segment{position:relative;z-index:1;box-sizing:border-box;height:28px;padding:0 16px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:20px;font-weight:500;cursor:pointer}
.dsc-segment[aria-pressed=true]{color:var(--dsw-alias-label-primary)}
.dsc-help{position:relative;display:inline-flex}
.dsc-help-btn{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:28px;height:28px;padding:0;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;line-height:15px;text-align:center;cursor:help}
.dsc-tip{display:none;position:absolute;z-index:10;left:-4px;top:calc(100% + 6px);width:max-content;max-width:280px;padding:3px 7px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-tooltip-bg);color:var(--dsw-static-neutral-bluish-00,#fff);font-size:13px;line-height:20px;font-weight:400;pointer-events:none}
.dsc-help-btn:focus-visible+.dsc-tip{display:block}
.dsc-warn{margin:-4px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-label)}
.dsc-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.dsc-notice{display:flex;flex-wrap:wrap;overflow-wrap:anywhere;align-items:center;gap:12px;font-size:13px;line-height:20px;color:var(--dsw-alias-state-error-primary)}
.dsc-editor-actions{display:flex;justify-content:flex-end;gap:8px}
.dsc-reply{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);white-space:pre-wrap;overflow-wrap:anywhere}
.dsc-reply-block{padding:10px 12px;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-module-platform);font-family:var(--ds-font-family-code);font-size:13px;line-height:20px;max-height:480px;overflow:auto}
.dsc-reply[data-error]{color:var(--dsw-alias-state-error-primary)}
.dsc-reply-muted{color:var(--dsw-alias-label-tertiary)}
.dsc-fieldset{display:flex;flex-direction:column;gap:14px;min-width:0;margin:0;padding:0;border:0}
.dsc-feedback{margin:0;font-size:13px;color:var(--dsw-alias-label-secondary)}
.dsc-details{min-width:0;font-size:13px;line-height:20px}
.dsc-details summary{cursor:pointer;padding:8px 0;font-weight:500}
.dsc-detail-body{display:flex;flex-direction:column;gap:12px;padding:8px 0}
.dsc-preview{white-space:pre-wrap;overflow-wrap:anywhere;max-height:300px;overflow:auto;margin:0;padding:10px;background:var(--dsw-alias-bg-layer-1);font-family:var(--ds-font-family-code);font-size:13px}
[data-conflict=true],.dsc-tag[data-status=conflict]{color:var(--dsw-alias-state-error-primary)}
.dsc-tag[data-status=partial]{color:var(--dsw-alias-state-warn-label)}
.dsc-meta{display:flex;gap:8px;flex-wrap:wrap;overflow-wrap:anywhere;font-size:12px;color:var(--dsw-alias-label-secondary);margin:6px 0}
.dsc-project{border-top:1px solid var(--dsw-alias-border-l3);padding-top:16px;display:flex;flex-direction:column;gap:12px}
@media (max-width:480px){.dsc-actions{flex-wrap:wrap;margin-left:0}.dsc-compact,.dsc-help-btn,.dsc-segment{min-height:40px}.dsc-help-btn{min-width:40px}.dsc-input,.dsc-bare{font-size:16px}.dsc-card,.dsc-editor{padding:10px}.dsc-section{max-width:100%}.dsc-tip{position:fixed;left:16px;right:16px;top:auto;width:auto;max-width:none}}
@media (prefers-reduced-motion:reduce){.dsc-indicator{transition:none}}
`

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-slash-command: dictionaries')
  const t = ctx.locale.bind(NS)
  if (typeof document !== 'undefined') {
    document.querySelectorAll('style[data-plugin="dsh-slash-command"]').forEach(node => node.remove())
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-slash-command'
    tag.textContent = css
    document.head.appendChild(tag)
  }

  ctx.slots.inject('settings.section', () => ctx.slots.register(
    { name: 'settings.section', id: 'slash-commands', order: 25, locale: NS, label: () => t('title') },
    SlashCommandSection,
  ))

  // Execution identity, not today's configuration, determines historical presentation.
  ctx.inject(['uiConversation'], (scope) => {
    const c = scope as unknown as ClientContext
    const snapshots = new Map<string, Snapshot>()
    const attempted = new Set<string>()
    const controllers = new Set<AbortController>()
    let disposed = false
    let definition: (() => void) | undefined
    let refresh: ReturnType<typeof setTimeout> | undefined
    const mount = (): void => {
      if (disposed) return
      definition?.()
      definition = c.uiConversation.events.register(snapshotDefinition(snapshots, discover))
    }
    const discover = (id: string, completed: boolean): void => {
      const key = `${id}:${completed}`
      if (disposed || attempted.has(key)) return
      attempted.add(key)
      const controller = new AbortController()
      controllers.add(controller)
      // Run before fetching so the event dispatcher finishes its synchronous pass first.
      void Promise.resolve().then(async () => {
        try {
          const response = await fetch(`/api/dsh-slash-command/snapshot?commandId=${encodeURIComponent(id)}`, { signal: controller.signal, cache: 'no-store' })
          if (!response.ok) return
          const body = await response.json() as { ok: boolean; snapshot: Snapshot }
          if (!body.ok || disposed) return
          if (snapshots.get(id)?.completedAt !== undefined && body.snapshot.completedAt === undefined) return
          snapshots.set(id, body.snapshot)
          clearTimeout(refresh)
          refresh = setTimeout(mount, 0)
        } catch { /* Host rendering remains available when the snapshot request fails. */ }
        finally { controllers.delete(controller) }
      })
    }
    const nodeDispose = c.slots.inject('conversation.chat.node', () => c.slots.register({ name: 'conversation.chat.node', key: 'dsh-slash-command.result' }, makeSnapshotReply(t)))
    mount()
    c.effect(() => () => {
      disposed = true
      clearTimeout(refresh)
      for (const controller of controllers) controller.abort()
      definition?.()
      nodeDispose()
    }, 'dsh-slash-command: snapshot presentation')
  })
}
