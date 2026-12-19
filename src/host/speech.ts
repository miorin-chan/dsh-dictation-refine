import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { qwenProvider } from '../lib/preferences.js'

// Optional experimental DSH 0.3.0-rc.4 speechController surface. The controller retains
// ownership of WAV validation, language resolution, recognition and cancellation.
interface Recording { providerId: string; audioBase64: string; language?: string }
interface SpeechController {
  catalog(): { selection: { providerId: string }; maxAudioBytes: number }
  transcribe(input: Recording, signal: AbortSignal): Promise<{ text: string; audioSeconds: number; inferenceSeconds: number }>
}

function controller(ctx: Context): SpeechController | undefined {
  return ctx.get('speechController')
}

export function manualOnly(ctx: Context) {
  const id = controller(ctx)?.catalog().selection.providerId
  return !!id && id !== qwenProvider
}

// Streaming routes have no JSON cap. Bound the base64 envelope before decoding JSON.
async function recording(request: Request, maxAudioBytes: number): Promise<Recording | undefined> {
  if (!request.body || !Number.isSafeInteger(maxAudioBytes) || maxAudioBytes <= 0) return
  const limit = 4 * Math.ceil(maxAudioBytes / 3) + 4096
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of request.body) {
    length += chunk.byteLength
    if (length > limit) return
    chunks.push(chunk)
  }
  let data
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return }
  const { audioBase64, language, providerId } = data ?? {}
  if (typeof providerId !== 'string' || !providerId.trim() || providerId === qwenProvider || providerId === 'auto'
    || typeof audioBase64 !== 'string' || !audioBase64 || (language !== undefined && typeof language !== 'string')) return
  return { audioBase64, providerId, language }
}

// The owner route accepts audio, never a caller-supplied transcript to authorize.
export function speechRoute(ctx: Context, capture: () => ((text: string) => string | undefined) | undefined): ConnectionFetchRoute {
  const headers = { 'Cache-Control': 'no-store' }
  return {
    path: '/api/dictation-refine/transcribe', methods: ['POST'], requestBody: 'streaming',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
        return new Response(null, { headers, status: 415 })
      }
      const speech = controller(ctx)
      if (!speech) return new Response(null, { headers, status: 204 })
      try {
        const input = await recording(request, speech.catalog().maxAudioBytes)
        if (!input) return new Response(null, { headers, status: 400 })
        const issue = capture()
        const { text, audioSeconds, inferenceSeconds } = await speech.transcribe(input, request.signal)
        request.signal.throwIfAborted()
        const dictationRetry = text.trim() ? issue?.(text) : undefined
        return Response.json({ ok: true, value: { text, audioSeconds, inferenceSeconds, dictationRetry } }, { headers })
      } catch (error) {
        // Preserve the native recorder's sign-in, quota and provider recovery actions.
        if (error instanceof Error && 'code' in error && 'details' in error &&
          (error.code === 'speech/transcription-failed' || error.code === 'speech/invalid-audio')) {
          return Response.json({ ok: false, error: { code: error.code, message: error.message, details: error.details } }, { headers })
        }
        return new Response(null, { headers, status: 503 })
      }
    },
  }
}
