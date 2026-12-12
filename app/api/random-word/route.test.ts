import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { NextRequest } from 'next/server'
import { SUPPORTED_LANGUAGE_CODES, type LanguageCode } from '@/lib/languages'
import type { TracedWord } from '@/lib/tracedWords'
import { getRandomWordPool } from '@/lib/wordlist'

let corpus: TracedWord[] | Error = []
// Spread the real module so other test files importing it keep the pure helpers.
const realTracedWords = await import('@/lib/tracedWords')
mock.module('@/lib/tracedWords', () => ({
  ...realTracedWords,
  getTracedWords: async () => {
    if (corpus instanceof Error) throw corpus
    return corpus
  },
}))

const { GET } = await import('@/app/api/random-word/route')

function randomWordRequest(language?: string, param = 'language'): NextRequest {
  const url = new URL('http://localhost:3000/api/random-word')
  if (language !== undefined) {
    url.searchParams.set(param, language)
  }
  return new NextRequest(url)
}

beforeEach(() => {
  corpus = []
})

describe('/api/random-word language selection', () => {
  test('defaults an omitted language to English', async () => {
    const response = await GET(randomWordRequest())
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(getRandomWordPool('en')).toContain(payload.data.word)
    expect(payload.data.cached).toBe(false)
  })

  test('returns a word only from the explicitly selected language pool', async () => {
    for (const language of SUPPORTED_LANGUAGE_CODES) {
      const response = await GET(randomWordRequest(language))
      const payload = await response.json()

      expect(response.status).toBe(200)
      expect(getRandomWordPool(language as LanguageCode)).toContain(payload.data.word)
    }
  })

  test('rejects unsupported language tags', async () => {
    const response = await GET(randomWordRequest('de'))

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ success: false, error: 'Unsupported language' })
  })
})

describe('/api/random-word cached-first selection', () => {
  test('prefers published words that carry the selected language', async () => {
    corpus = [
      { word: 'chat', languages: ['fr', 'en'], primaryLanguage: 'fr' },
      { word: 'école', languages: ['fr'], primaryLanguage: 'fr' },
      { word: '津波', languages: ['ja'], primaryLanguage: 'ja' },
    ]
    for (let attempt = 0; attempt < 20; attempt++) {
      const french = await (await GET(randomWordRequest('fr'))).json()
      expect(['chat', 'école']).toContain(french.data.word)
      expect(french.data.cached).toBe(true)
    }
    const english = await (await GET(randomWordRequest())).json()
    expect(english.data).toEqual({ word: 'chat', cached: true })
    const japanese = await (await GET(randomWordRequest('ja', 'lang'))).json()
    expect(japanese.data).toEqual({ word: '津波', cached: true })
  })

  test('falls back to the static pool when the corpus has no match or fails', async () => {
    corpus = [{ word: 'chat', languages: ['fr'], primaryLanguage: 'fr' }]
    const hindi = await (await GET(randomWordRequest('hi'))).json()
    expect(getRandomWordPool('hi')).toContain(hindi.data.word)
    expect(hindi.data.cached).toBe(false)
    corpus = new Error('redis down')
    const response = await GET(randomWordRequest('fr'))
    expect(response.status).toBe(200)
    const french = await response.json()
    expect(getRandomWordPool('fr')).toContain(french.data.word)
    expect(french.data.cached).toBe(false)
  })
})
