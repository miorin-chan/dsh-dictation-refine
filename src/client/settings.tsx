import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { KnobRow, KnobsPanel, KNOBS_PREVIEW_CLASS } from '@miorin/dsh-plugin-knobs-ui'
import { createGlossaryPanel } from '../lib/glossary-panel.js'

export type UI = typeof import('@deepseek-ai/dsh-client-ui-primitives')
type Props = { t: TranslateNS<'dsh-dictation-review'> }

export function createSettings(ui: UI | undefined) {
  const Glossary = ui && ['Button', 'Input', 'Switch', 'Modal', 'Tag', 'Menu', 'IconChevronDownOutlineRegular']
    .every(key => ui[key as keyof UI]) ? createGlossaryPanel(ui) : undefined

  function Automatic({ t }: Props) {
    const detailId = useId()
    const [enabled, setEnabled] = useState<boolean>()
    const [status, setStatus] = useState<'loading' | 'saving' | 'unavailable' | 'saveFailed' | undefined>('loading')
    const active = useRef<AbortController | undefined>(undefined)
    const request = useCallback(async (next?: boolean) => {
      if (active.current) return
      const controller = active.current = new AbortController()
      const writing = next !== undefined
      setStatus(writing ? 'saving' : 'loading')
      try {
        const response = await fetch(new URL('api/dictation-review/automatic', document.baseURI), {
          ...(writing && { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'set', enabled: next }) }),
          cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        })
        const data = await response.json()
        if (!response.ok || typeof data?.enabled !== 'boolean') throw new Error()
        if (!controller.signal.aborted) {
          setEnabled(data.enabled)
          setStatus(undefined)
        }
      } catch {
        if (!controller.signal.aborted) setStatus(writing ? 'saveFailed' : 'unavailable')
      } finally {
        if (controller === active.current) active.current = undefined
      }
    }, [])
    useEffect(() => {
      const reload = () => void request()
      reload()
      window.addEventListener('focus', reload)
      return () => {
        window.removeEventListener('focus', reload)
        active.current?.abort()
        active.current = undefined
      }
    }, [request])
    if (!ui) return null
    const { Switch, Button } = ui
    const retry = status === 'unavailable' || status === 'saveFailed'
    return <KnobRow title={t('cleanup')} description={t('detail')} descriptionId={detailId}
      feedback={status ? { tone: retry ? 'alert' : 'status', text: t(status) } : undefined}
      onTitleClick={status || enabled === undefined ? undefined : () => void request(!enabled)}
      control={retry ? <Button size="sm" variant="outline" onClick={() => void request()}>{t('retry')}</Button>
        : enabled !== undefined && <Switch label={t('cleanup')} checked={enabled} disabled={!!status}
            describedBy={detailId} onChange={value => void request(value)} />} />
  }

  return function Settings({ t }: Props) {
    const warning = <p role="alert">{t('incompatible')}</p>
    if (!ui?.Button || !ui.Switch) return warning
    return <KnobsPanel scope="dsh-dictation-review" role="region" aria-label={t('title')} heading={t('title')}>
      <p className={KNOBS_PREVIEW_CLASS}>{t('support')}</p>
      <Automatic t={t} />
      {Glossary ? <Glossary t={t} /> : warning}
    </KnobsPanel>
  }
}
