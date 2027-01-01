import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { VoicePostProcessPlan, VoiceRefinementPlan } from '@miorin/dsh-voice-dictation'
import { fetchBridge } from '@miorin/dsh-http-bridge/client'
import { LABELS } from './labels.js'
import { createSettings, type UI } from './settings.js'
import { registerVoice } from './voice.js'
import { forEditor, postProcessForEditor } from '../lib/passage.js'
import type { SettingsStore } from '../lib/settings-store.js'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'miorin/dictation-refine/plan': VoiceRefinementPlan
    'miorin/dictation-refine/post-process': VoicePostProcessPlan
  }
}

const NS = 'dsh-dictation-refine'
const name = 'plugins.bundle.config'
export const inject = ['locale', 'slots'] satisfies (keyof Context)[]
type PluginContext = Pick<Context, (typeof inject)[number] | 'effect' | 'on' | 'inject' | 'provide'>

export function apply(ctx: PluginContext) {
  let ui: UI | undefined
  try { ui = require('@deepseek-ai/dsh-client-ui-primitives') } catch { /* Missing shell controls. */ }
  ctx.effect(() => ctx.locale.register(NS, LABELS))
  if (ui) ctx.effect(() => ctx.provide('miorinNativeRefinement', true), `${NS}: native refinement`)
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  ctx.on('miorin/dictation-refine/plan', (sessionId, signal, workspaceId) => {
    const tr = ctx.locale.bind(NS)
    return forEditor(sessionId, AbortSignal.any([signal, lifetime.signal]), tr, workspaceId, () => {
      try {
        void fetchBridge(new URL('api/dictation-refine/local-models', document.baseURI), {
          method: 'POST',
          json: { action: 'wake' },
          signal: AbortSignal.timeout(3000),
        }).catch(() => {})
      } catch { /* best-effort prewarm */ }
    })
  })
  ctx.on('miorin/dictation-refine/post-process', signal =>
    postProcessForEditor(AbortSignal.any([signal, lifetime.signal])))
  const Settings = createSettings(ui, ui && registerVoice(ctx, ui))
  ctx.slots.inject(name, () => ctx.slots.register({ name, key: '@miorin/dsh-dictation-refine', locale: NS },
    props => {
      if (props.view !== 'page') return null
      const store = (props as { store?: SettingsStore }).store
      return React.createElement(Settings, {
        t: props.t,
        language: ctx.locale.getLocale?.().active,
        ...(store && { store }),
      })
    }))
}
