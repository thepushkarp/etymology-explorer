import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactNode } from 'react'
import type { WordEntry } from '@/lib/types'
import { etymologyResult } from '@/lib/testSupport/etymologyResult'

let ogCacheMockActive = false
const realCache = await import('@/lib/cache')
const getCachedEntry = mock(async (): Promise<{ entry: WordEntry; stale: boolean } | null> => null)
mock.module('@/lib/cache', () => ({
  ...realCache,
  getCachedEntry: (...args: Parameters<typeof realCache.getCachedEntry>) =>
    ogCacheMockActive
      ? (
          getCachedEntry as (
            ...a: Parameters<typeof realCache.getCachedEntry>
          ) => ReturnType<typeof realCache.getCachedEntry>
        )(...args)
      : realCache.getCachedEntry(...args),
}))

beforeEach(() => {
  ogCacheMockActive = true
})
afterEach(() => {
  ogCacheMockActive = false
})
afterAll(() => {
  ogCacheMockActive = false
})

mock.module('next/og', () => ({
  ImageResponse: class extends Response {
    constructor(element: ReactNode, init?: ResponseInit) {
      super(renderToStaticMarkup(element), init)
    }
  },
}))

const { GET } = await import('./route')

function cachedEntry(
  entry: Partial<WordEntry> & Pick<WordEntry, 'word' | 'languages' | 'entries'>
) {
  return {
    stale: false,
    entry: {
      otherLanguages: [],
      tracedAt: '2026-11-10T00:00:00.000Z',
      revision: 1,
      ...entry,
    } as WordEntry,
  }
}

describe('word OG route hardening and rendering', () => {
  test('renders the brand card for uncached Latin and non-Latin words instead of branding arbitrary text', async () => {
    getCachedEntry.mockResolvedValueOnce(null)
    const latinResponse = await GET(
      new Request('https://etymex.test/og?word=untraced%20brand%20test')
    )
    const latinMarkup = await latinResponse.text()
    expect(latinMarkup).toContain('Discover the roots and origins of words')
    expect(latinMarkup).not.toContain('untraced')
    expect(latinResponse.headers.get('cache-control')).toContain('max-age=60')

    getCachedEntry.mockResolvedValueOnce(null)
    const nonLatinResponse = await GET(
      new Request('https://etymex.test/og?word=%DA%A9%D8%AA%D8%A7%D8%A8&language=ur')
    )
    const nonLatinMarkup = await nonLatinResponse.text()
    expect(nonLatinMarkup).toContain('Discover the roots and origins of words')
    expect(nonLatinMarkup).not.toContain('کتاب')
    expect(nonLatinMarkup).not.toContain('Urdu')
  })

  test('renders the brand card without cache lookup when word or language is invalid', async () => {
    getCachedEntry.mockClear()
    const invalidWord = await GET(new Request('https://etymex.test/og?word=bad!!word'))
    expect(await invalidWord.text()).toContain('Discover the roots and origins of words')

    const invalidLang = await GET(new Request('https://etymex.test/og?word=chat&language=xx'))
    expect(await invalidLang.text()).toContain('Discover the roots and origins of words')
    expect(getCachedEntry).not.toHaveBeenCalled()
  })

  test('primary pages use general wording while explicit language pages name their language', async () => {
    const chatEntry = cachedEntry({
      word: 'chat',
      languages: ['en', 'fr'],
      entries: {
        en: etymologyResult({ word: 'chat', language: 'en', definition: 'informal talk' }),
        fr: etymologyResult({ word: 'chat', language: 'fr', definition: 'cat' }),
      },
    })

    getCachedEntry.mockResolvedValueOnce(chatEntry)
    const primary = await GET(new Request('https://etymex.test/og?word=chat'))
    expect(await primary.text()).toContain('the etymology of')

    getCachedEntry.mockResolvedValueOnce(chatEntry)
    const english = await GET(new Request('https://etymex.test/og?word=chat&language=en'))
    expect(await english.text()).toContain('the English etymology of')

    getCachedEntry.mockResolvedValueOnce(chatEntry)
    const french = await GET(new Request('https://etymex.test/og?word=chat&language=fr'))
    expect(await french.text()).toContain('the French etymology of')

    // Requesting an uncached language for an otherwise cached spelling falls back to BrandCard.
    getCachedEntry.mockResolvedValueOnce(chatEntry)
    const missingLanguage = await GET(new Request('https://etymex.test/og?word=chat&language=es'))
    expect(await missingLanguage.text()).toContain('Discover the roots and origins of words')
  })

  test('extracts a concise lineage summary beneath the headword for cached entries', async () => {
    getCachedEntry.mockResolvedValueOnce(
      cachedEntry({
        word: 'perfidious',
        languages: ['en'],
        entries: {
          en: etymologyResult({
            word: 'perfidious',
            language: 'en',
            definition: 'deceitful and untrustworthy',
            ancestryGraph: {
              branches: [
                {
                  root: 'perfidus',
                  stages: [
                    { stage: 'Latin', form: 'perfidus', note: 'faithless' },
                    { stage: 'French', form: 'perfide', note: 'treacherous' },
                  ],
                },
              ],
            },
          }),
        },
      })
    )

    const response = await GET(new Request('https://etymex.test/og?word=perfidious&language=en'))
    const markup = await response.text()
    expect(markup).toContain('>p</span><span>erfidious</span>')
    expect(markup).toContain('Latin perfidus › French › English')
  })

  test('scales down and truncates long phrases gracefully without overflowing', async () => {
    const longPhrase =
      'a remarkably long idiomatic phrase spanning well beyond fifty characters in total length'
    getCachedEntry.mockResolvedValueOnce(
      cachedEntry({
        word: longPhrase,
        languages: ['en'],
        entries: {
          en: etymologyResult({ word: longPhrase, language: 'en' }),
        },
      })
    )

    const response = await GET(
      new Request(`https://etymex.test/og?word=${encodeURIComponent(longPhrase)}`)
    )
    const markup = await response.text()
    expect(markup).toContain('font-size:40px')
    expect(markup).toContain('flex-wrap:wrap')
    expect(markup).toContain('…')
    expect(markup).not.toContain('total length')
  })

  test('uses cached romanization alongside the language label and lineage for native scripts', async () => {
    getCachedEntry.mockResolvedValueOnce(
      cachedEntry({
        word: 'धर्म',
        languages: ['hi', 'sa'],
        entries: {
          hi: etymologyResult({ word: 'धर्म', language: 'hi', transliteration: 'dharm' }),
          sa: etymologyResult({
            word: 'धर्म',
            language: 'sa',
            transliteration: 'dharma',
            ancestryGraph: {
              branches: [
                {
                  root: '*dher-',
                  stages: [
                    { stage: 'Proto-Indo-European', form: '*dher-', note: 'to hold' },
                    { stage: 'Sanskrit', form: 'धर्म', transliteration: 'dharma', note: 'law' },
                  ],
                },
              ],
            },
          }),
        },
      })
    )

    const response = await GET(
      new Request('https://etymex.test/og?word=%E0%A4%A7%E0%A4%B0%E0%A5%8D%E0%A4%AE&language=sa')
    )
    const markup = await response.text()
    expect(getCachedEntry).toHaveBeenLastCalledWith('धर्म')
    expect(markup).toContain('>d</span><span>harma</span>')
    expect(markup).toContain('Sanskrit word origin')
    expect(markup).toContain('Proto-Indo-European *dher- › Sanskrit')
    expect(markup.indexOf('harma</span>')).toBeLessThan(markup.indexOf('Sanskrit word origin'))
    expect(markup).not.toContain('धर्म')
  })

  test('never degenerates to a bare language name when a cached non-Latin word lacks transliteration', async () => {
    getCachedEntry.mockResolvedValueOnce(
      cachedEntry({
        word: '電話',
        languages: ['ja'],
        entries: {
          ja: etymologyResult({
            word: '電話',
            language: 'ja',
            definition: 'telephone; phone call',
          }),
        },
      })
    )

    const response = await GET(
      new Request(`https://etymex.test/og?word=${encodeURIComponent('電話')}&language=ja`)
    )
    const markup = await response.text()
    expect(markup).toContain(
      '>J</span><span>apanese</span></span><span>word</span><span>origin</span>'
    )
    expect(markup).toContain('telephone; phone call')
    expect(markup).not.toContain('電話')
  })
})
