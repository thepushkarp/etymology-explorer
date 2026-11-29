import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { prewarmPronunciation, primarySpeechIpa } from './pronunciationPrewarm'

const originalFetch = globalThis.fetch
const originalElevenKey = process.env.ELEVENLABS_API_KEY
const originalKvUrl = process.env.KV_REST_API_URL
const originalKvToken = process.env.KV_REST_API_TOKEN

beforeEach(() => {
  process.env.ELEVENLABS_API_KEY = 'test-eleven-key'
  delete process.env.KV_REST_API_URL
  delete process.env.KV_REST_API_TOKEN
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalElevenKey === undefined) delete process.env.ELEVENLABS_API_KEY
  else process.env.ELEVENLABS_API_KEY = originalElevenKey
  if (originalKvUrl === undefined) delete process.env.KV_REST_API_URL
  else process.env.KV_REST_API_URL = originalKvUrl
  if (originalKvToken === undefined) delete process.env.KV_REST_API_TOKEN
  else process.env.KV_REST_API_TOKEN = originalKvToken
})

describe('primarySpeechIpa', () => {
  test('selects the first valid IPA reading for languages using native TTS', () => {
    expect(primarySpeechIpa('en', '/kwaɪˈɛsənt/, /kwiˈɛsənt/')).toBe('kwaɪˈɛsənt')
    expect(primarySpeechIpa('fr', '[pɛ̃]')).toBe('pɛ̃')
    expect(primarySpeechIpa('en', '')).toBeUndefined()
  })

  test('returns undefined for Sanskrit so audio uses the labelled Hindi spelling reading', () => {
    expect(primarySpeechIpa('sa', '/ˈdʱɐr.mɐ/')).toBeUndefined()
  })
})

describe('prewarmPronunciation', () => {
  test('skips cleanly without network calls when ElevenLabs or Redis is unavailable', async () => {
    const calls: string[] = []
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      calls.push(String(input))
      return new Response(new Uint8Array([1]))
    }) as unknown as typeof fetch

    // No Redis configured -> lock acquisition returns unavailable -> skips cleanly.
    expect(await prewarmPronunciation('voluminous', 'en', '/vəˈluːmɪnəs/', { redis: null })).toBe(
      'skipped'
    )
    expect(calls).toHaveLength(0)

    delete process.env.ELEVENLABS_API_KEY
    expect(await prewarmPronunciation('voluminous', 'en', '/vəˈluːmɪnəs/', { redis: null })).toBe(
      'skipped'
    )
    expect(calls).toHaveLength(0)
  })
})
