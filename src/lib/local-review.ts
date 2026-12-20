import { reviewPlan, reviseDraft, type ReviewPlan } from './draft.js'
import { glossaryRequest, refreshGlossary, verifyGlossary, type GlossaryScope } from './glossary-client.js'
import type { CompiledTerms } from './glossary.js'
import { homophone, type Topic } from './homophone.js'

export interface ReviewContext { topic: Topic; scope?: GlossaryScope }

export function sessionChoice(plan: ReviewPlan) {
  return plan.choices.find(id => id === 'session' || id === 'recent')
}

// Check both spellings. A model may drop a qualifier, a quote or a longer protected term.
// A new match in its output must not acquire permission from a different part of the input.
export function passagePlan(original: string, text: string, topic: Topic, index?: CompiledTerms) {
  const plan = reviewPlan(text, topic, index)
  if (original !== text && text.includes('绘画')) {
    const source = reviewPlan(original, topic, index)
    if (!sessionChoice(source)) plan.choices = plan.choices.filter(id => id !== 'session' && id !== 'recent')
    if (!source.terms.some(item => item.from === '绘画' && item.to === '会话')) {
      plan.terms = plan.terms.filter(item => item.from !== '绘画' || item.to !== '会话')
    }
  }
  return plan
}

// A model may already have replaced the noun. Put it back before assessing the sentence.
// When a changed occurrence cannot be located unambiguously, keep the original utterance.
function restoreNoun(original: string, text: string) {
  if (original === text || !text.includes('会话')) return text
  if (text.includes('绘画')) {
    return original.split('绘画').length > text.split('绘画').length
      && original.split('会话').length < text.split('会话').length ? original : text
  }
  if (original.includes('会话') || original.indexOf('绘画') !== original.lastIndexOf('绘画')
    || text.indexOf('会话') !== text.lastIndexOf('会话')) return original
  return text.replace('会话', '绘画')
}

/** Shared end of a successful automatic pass or ticketed manual request. Nothing here calls a model. */
export async function finishPassage(original: string, result: string, context: ReviewContext, signal: AbortSignal,
  current: () => boolean, check = (scope: GlossaryScope) => verifyGlossary(scope, body => glossaryRequest(body, signal))) {
  if (!original.includes('绘画')) return result
  const text = restoreNoun(original, result)
  const { topic, scope } = context
  if (!scope || signal.aborted || !current() || homophone(original, topic) !== 'direct' || homophone(text, topic) !== 'direct') return text
  const plan = passagePlan(original, text, topic, scope.index)
  if (!sessionChoice(plan)) return text
  try {
    await check(scope)
  } catch {
    if (!signal.aborted && current()) refreshGlossary()
    return text
  }
  return !signal.aborted && current() ? reviseDraft(text, ['session']) : text
}
