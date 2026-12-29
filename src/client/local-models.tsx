import { useEffect, useId, useRef, useState } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { requestJsonResult } from '@miorin/dsh-http-bridge/client'
import { KnobRow, KnobsPanel, KNOBS_DANGER_CLASS } from '@miorin/dsh-plugin-knobs-ui'
import type { LocalEntry } from '../lib/local-catalog.js'
import type { UI } from './settings.js'

type Catalog = { supported: boolean; models: LocalEntry[] }
type Command = { action: 'download' | 'cancel' | 'warm'; id: string } | { action: 'remove'; id: string; confirmBytes: number }
export type DialogProps = { open: boolean; onClose(): void; onSettled(): void }

const states = {
  missing: 'localMissing', checking: 'localChecking', downloading: 'localDownloading', ready: 'localReady',
  failed: 'localFailed', invalid: 'localInvalid', removing: 'localRemoving',
} as const satisfies Record<LocalEntry['phase'], string>

function isCatalog(data: unknown): data is Catalog {
  const catalog = data as Partial<Catalog> | null
  return typeof catalog?.supported === 'boolean' && Array.isArray(catalog.models) && catalog.models.every(entry =>
    typeof entry?.id === 'string' && !!entry.id && typeof entry.name === 'string' && !!entry.name
    && (entry.profile === 'raccoon' || entry.profile === 'dictationPolish' || entry.profile === 'agenticAsr')
    && Number.isSafeInteger(entry.bytes) && entry.bytes > 0 && Number.isSafeInteger(entry.received) && entry.received >= 0
    && typeof entry.warm === 'boolean' && typeof entry.removable === 'boolean' && typeof entry.phase === 'string' && Object.hasOwn(states, entry.phase))
}

function running({ phase }: LocalEntry) {
  return phase === 'checking' || phase === 'downloading' || phase === 'removing'
}

function size(bytes: number) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`
  return `${+(bytes / 1e6).toFixed(1)} MB`
}

function useLocalModels(dialog: DialogProps) {
  const { open } = dialog
  const [catalog, setCatalog] = useState<Catalog>()
  const [pending, setPending] = useState<Command>()
  const [failed, setFailed] = useState(false)
  const current = useRef<{ controller: AbortController; writing: boolean } | undefined>(undefined)
  async function refresh(command?: Command) {
    // A progress read can be superseded by a click. Never resubmit or interrupt a write.
    if (current.current?.writing) return
    current.current?.controller.abort()
    const controller = new AbortController()
    current.current = { controller, writing: !!command }
    setPending(command)
    try {
      const result = await requestJsonResult(new URL('api/dictation-refine/local-models', document.baseURI), {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
        ...(command && { method: 'POST', json: command }),
      })
      if (!result.ok) throw result
      if (!isCatalog(result.data)) throw new Error('Invalid local model catalog')
      if (!controller.signal.aborted) { setCatalog(result.data); setFailed(false) }
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      if (!controller.signal.aborted) { current.current = undefined; setPending(undefined) }
    }
  }
  useEffect(() => () => current.current?.controller.abort(), [])
  useEffect(() => {
    if (!open) return
    void refresh()
    const onFocus = () => { if (!current.current) void refresh() }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [open])
  const transferring = !!catalog?.models.some(running)
  const background = useRef(false)
  useEffect(() => {
    // A Host download can outlive the modal. Follow only that work, never idle warm models.
    if (open) background.current = false
    else if (pending || (transferring && !failed)) background.current = true
    else if (background.current) {
      background.current = false
      dialog.onSettled()
    }
  }, [open, pending, transferring, failed, dialog.onSettled])
  useEffect(() => {
    if (!catalog || pending || failed) return
    // The host can evict a warm model or finish a request while this dialog is open.
    if (!transferring && (!open || !catalog.models.some(m => m.warm || (m.phase === 'ready' && !m.removable)))) return
    const timer = setTimeout(() => void refresh(), !open ? 2000 : transferring ? 600 : 10000)
    return () => clearTimeout(timer)
  }, [catalog, pending, failed, open, transferring])
  return { catalog, pending, failed, refresh }
}

const styles = `
.dr-lim-models .knobs-control { flex-wrap: wrap }
.dr-lim-models .knobs-title { overflow-wrap: anywhere }
.dr-lim-models .dr-lim-restriction { max-width: 100%; white-space: normal; overflow-wrap: anywhere }
.dr-lim-models .dr-lim-license { color: var(--dsw-alias-label-secondary); text-underline-offset: 2px }
.dr-lim-models .dr-lim-license:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)) }
.dr-lim-models .dr-lim-remove { width: 28px; padding: 0 }
.dr-lim-models progress { display: block; width: min(240px, 100%); height: 6px; margin-top: 4px; accent-color: var(--dsw-alias-brand-primary) }
.dr-lim-modal[role=dialog] { max-height: 100% }
.dr-lim-modal .dr-lim-content { min-height: 0; overflow: auto; overflow-wrap: anywhere }
.dr-lim-manager[role=dialog] { width: min(640px, 100%) }
.dr-lim-manager .dr-lim-models.knobs-panel { padding-block: 0 }
.dr-lim-remove-modal .dr-lim-remove-confirm {
  --dsw-alias-button-primary-fill: var(--dsw-alias-state-error-primary);
  --dsw-alias-button-primary-hover: color-mix(in srgb, var(--dsw-alias-state-error-primary) 90%, var(--dsw-alias-label-primary));
}
`

export function createLocalModelsDialog(ui: UI) {
  const { Button, IconDownloadOutlineRegular, IconTrashOutlineRegular, Modal, StateDot, Tag, Tooltip } = ui

  function Rows({ t, state }: { t: TranslateNS<'dsh-dictation-refine'>; state: ReturnType<typeof useLocalModels> }) {
    const { catalog, pending, failed, refresh } = state
    const restrictionId = useId()
    const [confirm, setConfirm] = useState<LocalEntry>()
    const close = () => setConfirm(undefined)
    if (failed) return <KnobRow title={t('local')} feedback={{ tone: 'alert', text: t('localError') }}
      control={<Button size="sm" variant="outline" onClick={() => void refresh()}>{t('retry')}</Button>} />
    if (!catalog) return <progress aria-label={t('modelsLoading')} />
    if (!catalog.supported || !catalog.models.length) return <KnobRow title={t('local')}
      feedback={{ tone: 'alert', text: t(catalog.supported ? 'modelsFailed' : 'localUnsupported') }} />

    const busy = !!pending || catalog.models.some(running)
    const removable = (entry: LocalEntry) => entry.phase === 'ready' && entry.removable
    const canRemove = confirm && catalog.models.some(m => m.id === confirm.id && m.bytes === confirm.bytes && removable(m))
    return <>
      {catalog.models.map(entry => {
        const { id, name, phase, bytes, received, profile } = entry
        const restricted = profile === 'raccoon'
        const action = pending?.id === id ? pending.action : undefined
        const loading = action === 'warm'
        const waiting = running(entry) || !!action
        const progress = phase === 'downloading' ? Math.min(1, received / bytes) : undefined
        const status = loading ? t('localLoading') : action === 'remove' ? t('localRemoving') : action === 'download' ? t('localDownloading')
          : progress !== undefined ? `${Math.floor(100 * progress)}% · ${size(received)} / ${size(bytes)}` : t(states[phase])
        const description = <>{t(profile)}<br />
          {progress === undefined && `${size(bytes)} · `}{status} · {restricted
            ? <a className="dr-lim-license" href="https://huggingface.co/DictionLabs/Raccoon-0.6B#license" target="_blank" rel="noreferrer">Diction Labs · CC BY-NC 4.0</a>
            : 'Apache-2.0'}</>
        const button = phase === 'downloading' ? <Button size="sm" variant="outline" disabled={!!pending}
          onClick={() => void refresh({ action: 'cancel', id })}>{t('localCancel')}</Button>
          : waiting || phase === 'invalid' ? null : phase !== 'ready' ? <Button size="sm" variant="outline" disabled={busy}
            aria-label={`${t('localDownload')} ${name}`} aria-describedby={restricted ? restrictionId : undefined}
            icon={<IconDownloadOutlineRegular size={16} aria-hidden />} onClick={() => void refresh({ action: 'download', id })}>
            {t('localDownload')}</Button>
          : !entry.warm ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void refresh({ action: 'warm', id })}>{t('warm')}</Button> : null
        const remove = !waiting && removable(entry) && <Tooltip label={t('localRemove')} side="top" portal>
          <Button size="sm" variant="outline" className={`dr-lim-remove ${KNOBS_DANGER_CLASS}`} disabled={busy}
            aria-label={`${t('localRemove')} ${name}`} aria-haspopup="dialog" icon={<IconTrashOutlineRegular size={16} aria-hidden />}
            onClick={() => setConfirm(entry)} />
        </Tooltip>
        return <KnobRow key={id} role="group" aria-label={name} data-dr-local-model={id} wrap="wide" title={name}
          indicator={<><StateDot state={waiting ? 'ongoing' : phase === 'ready' ? 'done' : phase === 'missing' ? 'idle' : 'error'} />
            {restricted && <Tag tone="warning" className="dr-lim-restriction"><span id={restrictionId}>{t('nonCommercial')}</span></Tag>}
            {entry.warm && <Tag tone="success">{t('warmed')}</Tag>}</>}
          description={description} extraCopy={waiting && <progress aria-label={`${name} · ${status}`} max={1} value={progress} />}
          control={button || remove ? <>{remove}{button}</> : undefined} />
      })}
      {confirm && <Modal open tone="warning" onClose={close} title={t('localRemove')} closeLabel={t('cancel')}
        className="dr-lim-modal dr-lim-remove-modal" contentClassName="dr-lim-content"
        description={canRemove ? t('localQuestion', { name: confirm.name, size: size(confirm.bytes) }) : t('localError')}
        footer={<>
          <Button variant="outline" data-modal-autofocus onClick={close}>{t('cancel')}</Button>
          <Button variant="primary" className="dr-lim-remove-confirm" disabled={!canRemove || busy}
            onClick={() => { close(); void refresh({ action: 'remove', id: confirm.id, confirmBytes: confirm.bytes }) }}>{t('localRemove')}</Button>
        </>} />}
    </>
  }

  return function LocalModelsDialog({ t, ...dialog }: DialogProps & { t: TranslateNS<'dsh-dictation-refine'> }) {
    const state = useLocalModels(dialog)
    return <Modal open={dialog.open} title={t('manageModels')} closeLabel={t('close')} onClose={dialog.onClose}
      className="dr-lim-modal dr-lim-manager" contentClassName="dr-lim-content"
      footer={<Button variant="primary" onClick={dialog.onClose}>{t('backToSelection')}</Button>}>
      <KnobsPanel scope="dsh-dictation-refine" className="dr-lim-models" styles={styles}>
        <Rows t={t} state={state} />
      </KnobsPanel>
    </Modal>
  }
}
