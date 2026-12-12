import { describe, expect, spyOn, test } from 'bun:test'
import { NextRequest } from 'next/server'
import { tryToParsePath } from 'next/dist/lib/try-to-parse-path'
import {
  config,
  isNonProductionRequest,
  legacySearchRedirect,
  parseWordRoute,
  proxy,
} from './proxy'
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

describe('beta and preview noindex protection', () => {
  test('omits X-Robots-Tag on production etymex.com and local dev hosts', async () => {
    const previousChannel = process.env.NEXT_PUBLIC_APP_CHANNEL
    delete process.env.NEXT_PUBLIC_APP_CHANNEL
    try {
      for (const url of [
        'https://etymex.com/',
        'https://etymex.com/word/chat',
        'https://etymex.com/og?word=chat',
        'https://etymex.com/sitemap.xml',
        'https://etymex.com/llms.txt',
        'http://localhost:3000/word/chat',
        'http://127.0.0.1:3000/word/chat',
      ]) {
        const response = await proxy(new NextRequest(url))
        expect(response.headers.get('x-robots-tag')).toBeNull()
      }

      const withPort = await proxy(
        new NextRequest('https://etymex.com/word/chat', { headers: { host: 'etymex.com:443' } })
      )
      expect(withPort.headers.get('x-robots-tag')).toBeNull()
    } finally {
      if (previousChannel === undefined) delete process.env.NEXT_PUBLIC_APP_CHANNEL
      else process.env.NEXT_PUBLIC_APP_CHANNEL = previousChannel
    }
  })

  test('attaches X-Robots-Tag: noindex, nofollow on beta.etymex.com and preview hosts for all surfaces', async () => {
    const previousChannel = process.env.NEXT_PUBLIC_APP_CHANNEL
    delete process.env.NEXT_PUBLIC_APP_CHANNEL
    try {
      const hosts = [
        'https://beta.etymex.com',
        'https://etymex-git-feat-seo.vercel.app',
        'https://www.etymex.com',
      ]
      const paths = ['/', '/word/chat', '/og?word=chat', '/sitemap.xml', '/llms.txt']

      for (const origin of hosts) {
        for (const path of paths) {
          const response = await proxy(new NextRequest(`${origin}${path}`))
          expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow')
        }
      }

      const viaHeader = await proxy(
        new NextRequest('https://etymex.com/word/chat', {
          headers: { 'x-forwarded-host': 'beta.etymex.com:443' },
        })
      )
      expect(viaHeader.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    } finally {
      if (previousChannel === undefined) delete process.env.NEXT_PUBLIC_APP_CHANNEL
      else process.env.NEXT_PUBLIC_APP_CHANNEL = previousChannel
    }
  })

  test('attaches X-Robots-Tag: noindex, nofollow whenever NEXT_PUBLIC_APP_CHANNEL is beta', async () => {
    const previousChannel = process.env.NEXT_PUBLIC_APP_CHANNEL
    process.env.NEXT_PUBLIC_APP_CHANNEL = 'beta'
    try {
      expect(isNonProductionRequest(new NextRequest('https://etymex.com/'))).toBe(true)
      expect(isNonProductionRequest(new NextRequest('http://localhost:3000/'))).toBe(true)

      const response = await proxy(new NextRequest('https://etymex.com/word/chat'))
      expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow')

      const notFound = await proxy(new NextRequest('https://etymex.com/word/bad!!word'))
      expect(notFound.status).toBe(404)
      expect(notFound.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    } finally {
      if (previousChannel === undefined) delete process.env.NEXT_PUBLIC_APP_CHANNEL
      else process.env.NEXT_PUBLIC_APP_CHANNEL = previousChannel
    }
  })

  test('VERCEL_ENV=preview stays non-production even with spoofed X-Forwarded-Host: etymex.com', async () => {
    const previousChannel = process.env.NEXT_PUBLIC_APP_CHANNEL
    const previousVercelEnv = process.env.VERCEL_ENV
    delete process.env.NEXT_PUBLIC_APP_CHANNEL
    process.env.VERCEL_ENV = 'preview'
    try {
      const spoofed = new NextRequest('https://etymex.com/word/chat', {
        headers: { 'x-forwarded-host': 'etymex.com', host: 'etymex.com' },
      })
      expect(isNonProductionRequest(spoofed)).toBe(true)
      const response = await proxy(spoofed)
      expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    } finally {
      if (previousChannel === undefined) delete process.env.NEXT_PUBLIC_APP_CHANNEL
      else process.env.NEXT_PUBLIC_APP_CHANNEL = previousChannel
      if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV
      else process.env.VERCEL_ENV = previousVercelEnv
    }
  })
})

describe('proxy config.matcher', () => {
  test('matches malformed /word URLs ending in static-looking extensions while skipping real assets', () => {
    const regexes = config.matcher.map((pattern) => {
      const parsed = tryToParsePath(pattern)
      expect(parsed.error).toBeUndefined()
      expect(parsed.regexStr).toBeDefined()
      return new RegExp(parsed.regexStr!)
    })
    const match = (path: string) => regexes.some((regex) => regex.test(path))
    for (const path of [
      '/word',
      '/word/',
      '/word/chat',
      '/word/test.png',
      '/word/test.json',
      '/word/bad.svg',
      '/word/a/b/c.jpg',
      '/sitemap.xml',
      '/llms.txt',
      '/robots.txt',
    ]) {
      expect(match(path)).toBe(true)
    }
    for (const asset of [
      '/_next/static/chunks/app.js',
      '/_next/image',
      '/favicon.ico',
      '/favicon.svg',
      '/fonts/libre.woff2',
      '/og.png',
    ]) {
      expect(match(asset)).toBe(false)
    }
  })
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
