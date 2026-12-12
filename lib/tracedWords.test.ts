import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { SUPPORTED_LANGUAGE_CODES } from './languages'

let currentRedis: unknown = null
mock.module('@/lib/redis', () => ({ getRedis: () => currentRedis }))

afterEach(() => {
  currentRedis = null
})
afterAll(() => {
  currentRedis = null
})

const {
  getCachedFeaturedWords,
  languageCodeFromSlug,
  languageHubPath,
  languageSlugForCode,
  loadFeaturedWords,
  loadTracedWords,
  tracedWordsInLanguage,
  wordPageLanguage,
} = await import('./tracedWords')

describe('traced word snapshot', () => {
  test('throws on Redis failure so the daily snapshot keeps its last good value', async () => {
    const fail = async () => {
      throw new Error('redis down')
    }
    currentRedis = new Proxy({}, { get: () => fail })
    await expect(loadTracedWords()).rejects.toThrow('redis down')
    currentRedis = null
    expect(await loadTracedWords()).toEqual([])
    expect(await loadFeaturedWords()).toEqual([])
    expect(typeof getCachedFeaturedWords).toBe('function')
  })

  test('filters by published language and keeps bare URLs for the primary language', () => {
    const words = [
      { word: 'chat', languages: ['fr' as const, 'en' as const], primaryLanguage: 'fr' as const },
      { word: 'nice', languages: ['en' as const], primaryLanguage: 'en' as const },
      { word: 'legacy' },
    ]
    expect(tracedWordsInLanguage(words, 'en').map(({ word }) => word)).toEqual(['chat', 'nice'])
    expect(tracedWordsInLanguage(words, 'fr').map(({ word }) => word)).toEqual(['chat'])
    expect(wordPageLanguage(words[0], 'fr')).toBeUndefined()
    expect(wordPageLanguage(words[0], 'en')).toBe('en')
  })

  test('language hub slugs round-trip for every supported language', () => {
    expect(SUPPORTED_LANGUAGE_CODES.map(languageSlugForCode)).toEqual([
      'english',
      'italian',
      'spanish',
      'french',
      'portuguese',
      'hindi',
      'urdu',
      'sanskrit',
      'japanese',
    ])
    for (const code of SUPPORTED_LANGUAGE_CODES) {
      expect(languageCodeFromSlug(languageSlugForCode(code))).toBe(code)
    }
    expect(languageCodeFromSlug('Japanese')).toBe('ja')
    expect(languageCodeFromSlug('ja')).toBeNull()
    expect(languageCodeFromSlug('german')).toBeNull()
    expect(languageHubPath('ur')).toBe('/words/urdu')
  })
})
