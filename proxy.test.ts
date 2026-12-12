import { describe, expect, spyOn, test } from 'bun:test'
import { NextRequest } from 'next/server'
import { legacySearchRedirect, parseWordRoute, proxy } from './proxy'
import * as entryCache from './lib/cache'
import { etymologyResult } from './lib/testSupport/etymologyResult'

const redirect = (path: string) => legacySearchRedirect(new URL(path, 'https://etymex.com'))

test('known spelling pages redirect GET and HEAD without caching mutable identity', async () => {
  const result = etymologyResult({ word: '津波', language: 'ja' })
  const lookup = spyOn(entryCache, 'getCachedSpellingEntry').mockResolvedValue({
    word: result.word,
    language: 'ja',
    stale: false,
    entry: {
      word: result.word,
      languages: ['ja'],
      entries: { ja: result },
      otherLanguages: [],
      tracedAt: new Date().toISOString(),
      revision: 1,
    },
  })
  try {
    for (const method of ['GET', 'HEAD']) {
      const response = await proxy(new NextRequest('https://etymex.com/word/ja/つなみ', { method }))
      expect(response.status).toBe(307)
      expect(response.headers.get('location')).toBe(
        `https://etymex.com/word/ja/${encodeURIComponent('津波')}`
      )
      expect(response.headers.get('cache-control')).toBe('private, no-store')
    }
    expect(lookup).toHaveBeenCalledWith('つなみ', 'ja')
    const selected = await proxy(
      new NextRequest('https://etymex.com/word/ja/つなみ?lookup=tsunami&history=first')
    )
    expect(selected.headers.get('location')).toBe(
      `https://etymex.com/word/ja/${encodeURIComponent('津波')}?lookup=tsunami&history=first`
    )
    lookup.mockClear()
    const badEncoding = await proxy(new NextRequest('https://etymex.com/word/ja/%E0%A4%A'))
    expect(badEncoding.status).toBe(404)
    const unknownLang = await proxy(new NextRequest('https://etymex.com/word/unknown/つなみ'))
    expect(unknownLang.status).toBe(404)
    const validEn = await proxy(new NextRequest('https://etymex.com/word/en/hello'))
    expect(validEn.status).toBe(200)
    const validHi = await proxy(new NextRequest('https://etymex.com/word/hi/पानी'))
    expect(validHi.status).toBe(200)
    expect(lookup).not.toHaveBeenCalled()
  } finally {
    lookup.mockRestore()
  }
})

describe('malformed /word route 404 hygiene', () => {
  test('returns immediate HTTP 404 for malformed /word paths without entering Suspense', async () => {
    const invalidPaths = [
      '/word',
      '/word/',
      '/word/not%20a%20word!!',
      '/word/%0Ahello',
      `/word/${'a'.repeat(121)}`,
      '/word/ja/%E0%A4%A',
      '/word/unknown/chat',
      '/word/en/too/many/segments',
    ]

    for (const path of invalidPaths) {
      const getResponse = await proxy(new NextRequest(`https://etymex.com${path}`))
      expect(getResponse.status).toBe(404)
      expect(getResponse.headers.get('x-robots-tag')).toBe('noindex')
      expect(getResponse.headers.get('content-security-policy')).toContain("default-src 'self'")

      const headResponse = await proxy(
        new NextRequest(`https://etymex.com${path}`, { method: 'HEAD' })
      )
      expect(headResponse.status).toBe(404)
      expect(await headResponse.text()).toBe('')
    }
  })

  test('preserves valid single-segment, multi-segment, phrase, affix, non-Latin, and /words routes', async () => {
    const lookup = spyOn(entryCache, 'getCachedSpellingEntry').mockResolvedValue(null)
    try {
      const validPaths = [
        '/word/chat',
        '/word/fr/chat',
        '/word/ja/%E9%9B%BB%E8%A9%B1',
        '/word/en/ice%20cream',
        '/word/pan-',
        '/word/-ness',
        '/words',
        '/words/fr',
      ]

      for (const path of validPaths) {
        const response = await proxy(new NextRequest(`https://etymex.com${path}`))
        expect(response.status).toBe(200)
      }
    } finally {
      lookup.mockRestore()
    }
  })

  test('parseWordRoute distinguishes /words from /word routes', () => {
    expect(parseWordRoute('/words')).toEqual({ kind: 'not_word_route' })
    expect(parseWordRoute('/words/fr')).toEqual({ kind: 'not_word_route' })
    expect(parseWordRoute('/word/fr/chat')).toEqual({ kind: 'valid', word: 'chat', language: 'fr' })
    expect(parseWordRoute('/word/en/ice%20cream')).toEqual({
      kind: 'valid',
      word: 'ice cream',
      language: 'en',
    })
    expect(parseWordRoute('/word/ja/%E9%9B%BB%E8%A9%B1')).toEqual({
      kind: 'valid',
      word: '電話',
      language: 'ja',
    })
  })
})

describe('legacy /?q= redirect', () => {
  test('canonicalizes and encodes the word', () => {
    expect(redirect('/?q=nice')).toBe('/word/nice')
    expect(redirect('/?q=Red%20%20Herring')).toBe('/word/red%20herring')
    expect(redirect('/?q=%0Ared%20herring')).toBeNull()
    expect(redirect('/?q=%20%20CafÉ%20')).toBe(`/word/${encodeURIComponent('café')}`)
  })

  test('leaves bare /, invalid words, and other paths alone', () => {
    expect(redirect('/')).toBeNull()
    expect(redirect('/?q=not%20a%20word!!')).toBeNull()
    expect(redirect('/faq?q=nice')).toBeNull()
  })
})
