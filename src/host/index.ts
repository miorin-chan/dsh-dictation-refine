import type { Context } from '@deepseek-ai/cordis'
import { registerGlossary } from '../lib/glossary-host.js'
import { registerAutomatic } from './automatic.js'

export const name = 'dictation-review'

export function apply(ctx: Context) {
  registerGlossary(ctx)
  ctx.inject(['storageDomain'], registerAutomatic)
}
