import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { VoicePostProcessPlan, VoiceRefinementPlan } from '@miorin/dsh-voice-dictation'
import { LABELS } from './labels.js'
import { createSettings, type LocalModelDialog, type LocalPluginBridge, type UI } from './settings.js'
import { registerVoice } from './voice.js'
import { forEditor, postProcessForEditor } from '../lib/passage.js'
import { canNavigateToLocalPlugin, navigateToLocalPlugin, type AtlasUniverseNavigator, type SettingsStore } from '../lib/settings-store.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    atlasUniverse?: AtlasUniverseNavigator
    localInstructModels?: { Dialog: LocalModelDialog }
  }
  interface Events {
    'miorin/dictation-refine/plan': VoiceRefinementPlan
    'miorin/dictation-refine/post-process': VoicePostProcessPlan
  }
}

const NS = 'dsh-dictation-refine'
const name = 'plugins.bundle.config'
export const inject = ['locale', 'slots', 'sessions', 'conversation', 'uiConversation']

export function apply(ctx: Context) {
  let ui: UI | undefined
  try { ui = require('@deepseek-ai/dsh-client-ui-primitives') } catch { /* Missing shell controls. */ }
  ctx.effect(() => ctx.locale.register(NS, LABELS))
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  ctx.on('miorin/dictation-refine/plan', (sessionId, signal, workspaceId) => {
    const tr = ctx.locale.bind(NS)
    return forEditor(sessionId, AbortSignal.any([signal, lifetime.signal]), tr, workspaceId)
  })
  ctx.on('miorin/dictation-refine/post-process', signal =>
    postProcessForEditor(AbortSignal.any([signal, lifetime.signal])))
  let navigation: Context['pluginNavigation'] | undefined
  let universe: AtlasUniverseNavigator | undefined
  let manager: Context['localInstructModels']
  const navListeners = new Set<() => void>()
  const notifyNav = () => { for (const fn of navListeners) fn() }
  ctx.inject?.(['pluginNavigation'], scope => {
    const next = scope.pluginNavigation
    navigation = next
    notifyNav()
    scope.effect(() => () => {
      if (navigation === next) { navigation = undefined; notifyNav() }
    })
  })
  ctx.inject?.(['atlasUniverse'], scope => {
    const next = scope.atlasUniverse
    universe = next
    notifyNav()
    scope.effect(() => () => {
      if (universe === next) { universe = undefined; notifyNav() }
    })
  })
  ctx.inject?.(['localInstructModels'], scope => {
    const next = scope.localInstructModels
    manager = next
    notifyNav()
    scope.effect(() => () => {
      if (manager === next) { manager = undefined; notifyNav() }
    })
  })
  const localPluginBridge: LocalPluginBridge = {
    subscribe: listener => { navListeners.add(listener); return () => { navListeners.delete(listener) } },
    read: () => manager?.Dialog ?? (canNavigateToLocalPlugin({ navigation, universe }) ? 'navigate' : undefined),
    navigate: active => { navigateToLocalPlugin({ navigation, universe }, active) },
    subscribeBundles: listener => ctx.slots.subscribe(name, listener),
  }
  const Settings = createSettings(ui, ui && registerVoice(ctx, ui), localPluginBridge)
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
