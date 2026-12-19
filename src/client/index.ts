import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { registerDraft } from '../lib/draft.js'
import { LABELS } from './labels.js'
import { createSettings, type UI } from './settings.js'
import { registerDictationAction } from './warning.js'

const NS = 'dsh-dictation-refine'
const name = 'plugins.bundle.config'
export const inject = ['locale', 'slots']

export function apply(ctx: Context) {
  let ui: UI | undefined
  try { ui = require('@deepseek-ai/dsh-client-ui-primitives') } catch { /* Missing shell controls. */ }
  ctx.effect(() => ctx.locale.register(NS, LABELS))
  const Settings = createSettings(ui)
  ctx.slots.inject(name, () => ctx.slots.register({ name, key: '@miorin/dsh-dictation-refine', locale: NS },
    props => props.view === 'page' ? React.createElement(Settings, { t: props.t }) : null))
  // A missing settings control must not take down draft refinement or vice versa.
  if (ui && ['Button', 'Checkbox', 'Modal', 'IconEditOutlineRegular'].every(key => ui[key as keyof UI])) {
    registerDraft(ctx, React, ui)
  }
  registerDictationAction(ctx, ui)
}
