import type { Context } from '@deepseek-ai/cordis'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { InputState, InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createDictationTracker, type Candidate } from './dictation-tracker.js'

type Selection = ReturnType<InputActions['captureInsertion']>
type Echo = Pick<PendingSubmission, 'requestId' | 'text'>
type Editor = Pick<InputState, 'phase' | 'draft' | 'draftRev' | 'occurrences'>
type Snapshot<T> = { getSnapshot(): T; subscribe(fn: () => void): () => void }

// Keep a comparison token in memory while a queued message can still be edited.
async function fingerprint(text: string) {
  const bytes = new TextEncoder().encode(text.trim())
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
}

export function createCapture(
  input: Snapshot<Editor>, echoes: () => readonly Echo[], chat: Snapshot<ChatSnapshot | undefined>,
  collect: (batch: Candidate[]) => void, enabled: () => Promise<boolean>,
) {
  const tracker = createDictationTracker()
  let attempt: { text: string; existing: Set<string> } | undefined
  let unsubscribe: (() => void) | undefined
  let unsubscribeChat: (() => void) | undefined
  let generation = 0
  const waiting = new Map<string, { digest: Promise<Uint8Array | undefined>; batch: Candidate[]; timer: ReturnType<typeof setTimeout> }>()

  function retire(id: string) {
    clearTimeout(waiting.get(id)?.timer)
    waiting.delete(id)
    if (!waiting.size) { unsubscribeChat?.(); unsubscribeChat = undefined }
  }

  function stopTracking() {
    attempt = undefined
    unsubscribe?.()
    unsubscribe = undefined
    tracker.clear()
  }

  function clear() {
    generation++
    stopTracking()
    for (const id of waiting.keys()) retire(id)
  }

  // A pending echo means admitted to the queue, not delivered. Only inspect the
  // content of a durable human message for a known, locally observed request.
  function checkMessages() {
    const view = chat.getSnapshot()
    if (!view) return
    for (let i = view.order.length - 1; i >= 0 && i >= view.order.length - 64 && waiting.size; --i) {
      const node = view.nodes.get(view.order[i])
      if (!node || (node.kind !== 'user' && node.kind !== 'steering') || !node.data || typeof node.data !== 'object'
        || !('messageId' in node.data) || !node.data.messageId || !('source' in node.data) || !('content' in node.data)) continue
      const { source, content } = node.data
      if (!source || typeof source !== 'object' || !('kind' in source) || source.kind !== 'user'
        || !('rpcId' in source) || typeof source.rpcId !== 'string') continue
      const item = waiting.get(source.rpcId)
      if (!item) continue
      retire(source.rpcId)
      if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' || typeof content[0].text !== 'string') continue
      const run = generation
      void Promise.all([item.digest, fingerprint(content[0].text)]).then(([expected, actual]) => {
        if (run === generation && expected?.every((v, i) => actual[i] === v)) collect(item.batch)
      }).catch(() => {})
    }
  }

  function changed() {
    const state = input.getSnapshot()
    if (state.occurrences.length || state.draft.trimStart().startsWith('/')) return stopTracking()
    if (state.phase === 'sending') {
      attempt ??= { text: state.draft, existing: new Set(echoes().map(e => e.requestId)) }
      return
    }
    if (state.phase !== 'plain') return stopTracking()
    if (attempt && !state.draft) {
      const { text, existing } = attempt
      const fresh = echoes().filter(e => !existing.has(e.requestId) && e.text.trim() === text.trim())
      const batch = fresh.length === 1 ? tracker.finish(text) : []
      stopTracking()
      if (!batch.length || waiting.size >= 8) return
      const id = fresh[0].requestId
      waiting.set(id, { batch, digest: fingerprint(text).catch(() => undefined), timer: setTimeout(() => retire(id), 300_000) })
      unsubscribeChat ??= chat.subscribe(checkMessages)
      checkMessages()
      return
    }
    attempt = undefined
    if (!state.draft) return stopTracking()
    tracker.sync(state.draft)
  }

  // Fetch only the workspace setting, in parallel with recognition. Never
  // hold up transcription, wait for approval or infer consent from an error.
  function prepare() {
    const run = generation
    let active = false
    void enabled().then(value => {
      if (run !== generation) return
      if (!value) clear()
      else active = true
    }).catch(() => { if (run === generation) clear() })
    return (span: Selection, text: string, original: string, polished: boolean) => {
      if (!active || generation !== run) return
      const state = input.getSnapshot()
      if (span.draftRev !== state.draftRev || state.phase !== 'plain' || state.occurrences.length) return
      tracker.sync(state.draft)
      tracker.insert(span.start, span.end, text, original, polished)
      unsubscribe ??= input.subscribe(changed)
    }
  }

  function replace(span: Selection, text: string, kind: 'polish' | 'toggle') {
    if (unsubscribe && input.getSnapshot().draftRev === span.draftRev) tracker.replace(span.start, span.end, text, kind)
  }
  return { prepare, replace, clear, resetDraft: stopTracking }
}

export type Capture = ReturnType<typeof createCapture>

export function nativeCapture(ctx: Context, sessionId: Parameters<Context['sessions']['binding']>[0], workspaceId?: string) {
  if (!workspaceId) return
  const binding = ctx.sessions.binding(sessionId)
  if (!binding) return
  const input = ctx.conversation.input.for(binding.ctx).state
  const chat = ctx.uiConversation.binding(binding).target('chat')
  async function request(action: 'candidateStatus' | 'collectCandidates', candidates?: Candidate[]) {
    if (ctx.sessions.binding(sessionId) !== binding || !ctx.slots.entries('conversation.input.right')
      .some(entry => entry.locale === 'dsh-draft-glossary')) return
    const response = await fetch(new URL('api/draft-glossary', document.baseURI), {
      method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(3000), headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, sessionId, workspaceId, candidates }),
    })
    if (response.ok) return response.json()
  }
  return createCapture(input, () => binding.session.getSnapshot().pendingSubmissions, chat,
    batch => { void request('collectCandidates', batch).catch(() => {}) },
    async () => (await request('candidateStatus'))?.enabled === true)
}
