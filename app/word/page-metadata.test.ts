import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { EtymologyResult, WordEntry } from '@/lib/types'
import type { LanguageCode } from '@/lib/languages'
import { etymologyResult } from '@/lib/testSupport/etymologyResult'

let mockActive = false
let cachedEntry: { entry: WordEntry; stale: boolean } | null = null
let readFails = false
let publishedBatchResult = new Map<string, LanguageCode[]>()
let reverseRelatedResult: Array<{ word: string; language: LanguageCode }> = []
const publishedBatchCalls: string[][] = []
const reverseRelatedCalls: Array<{ word: string; language: LanguageCode }> = []

const realCache = await import('@/lib/cache')
const { EntryReadError } = realCache

mock.module('@/lib/cache', () => ({
  ...realCache,
  EntryReadError,
  getCachedEntry: (...args: Parameters<typeof realCache.getCachedEntry>) => {
    if (!mockActive) return realCache.getCachedEntry(...args)
    if (readFails) return Promise.reject(new EntryReadError('redis down'))
    return Promise.resolve(cachedEntry)
  },
  getCachedEntriesBatch: (...args: Parameters<typeof realCache.getCachedEntriesBatch>) =>
    mockActive ? Promise.resolve(new Map()) : realCache.getCachedEntriesBatch(...args),
  getCachedSpellingEntry: (...args: Parameters<typeof realCache.getCachedSpellingEntry>) =>
    mockActive ? Promise.resolve(null) : realCache.getCachedSpellingEntry(...args),
  etymologyWordTag: (word: string) => (mockActive ? word : realCache.etymologyWordTag(word)),
}))

const realCorpusIndex = await import('@/lib/corpusIndex')
mock.module('@/lib/corpusIndex', () => ({
  ...realCorpusIndex,
  getPublishedLanguagesBatch: (words: string[]) => {
    if (!mockActive) return realCorpusIndex.getPublishedLanguagesBatch(words)
    publishedBatchCalls.push(words)
    return Promise.resolve(publishedBatchResult)
  },
  getReverseRelatedWords: (word: string, language: LanguageCode, limit?: number) => {
    if (!mockActive) return realCorpusIndex.getReverseRelatedWords(word, language, limit)
    reverseRelatedCalls.push({ word, language })
    return Promise.resolve(reverseRelatedResult)
  },
}))

beforeEach(() => {
  mockActive = true
})
afterEach(() => {
  mockActive = false
})
afterAll(() => {
  mockActive = false
})

// Collects work the page schedules for after the response.
const afterTasks: (() => Promise<void>)[] = []
const realNextServer = await import('next/server')
mock.module('next/server', () => ({
  ...realNextServer,
  after: (task: () => Promise<void>) => {
    afterTasks.push(task)
  },
}))

// unstable_cache needs Next's incremental cache runtime; pass functions through
const realNextCache = await import('next/cache')
mock.module('next/cache', () => ({
  ...realNextCache,
  unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
}))

// Records the CDN cache tags each render adds, so entry writes can purge them.
const cacheTags: string[][] = []
const deletedTags: (string | string[])[] = []
mock.module('@vercel/functions', () => ({
  addCacheTag: async (tags: string | string[]) => {
    cacheTags.push(Array.isArray(tags) ? tags : [tags])
  },
  dangerouslyDeleteByTag: async (tags: string | string[]) => {
    deletedTags.push(tags)
  },
}))

const { default: WordPage, generateMetadata } = await import('./[...segments]/page')

const TRACED_AT = '2026-11-10T00:00:00.000Z'
const EXPECTED_VERSION = `1-${Math.floor(Date.parse(TRACED_AT) / 1000)}`

const fixture: EtymologyResult = etymologyResult({
  word: 'perfidious',
  pronunciation: '/pərˈfɪdiəs/',
  definition: 'Deceitful and untrustworthy; treacherous in matters of faith.',
  roots: [
    {
      root: 'fides',
      origin: 'Latin',
      meaning: 'faith, trust',
      relatedWords: ['fidelity', 'confide'],
    },
  ],
  ancestryGraph: {
    branches: [
      {
        root: 'fides',
        stages: [
          { stage: 'Latin', form: 'perfidus', note: 'faithless', confidence: 'high' },
          { stage: 'French', form: 'perfide', note: 'treacherous', confidence: 'medium' },
        ],
      },
    ],
  },
  suggestions: { synonyms: ['treacherous (disloyal)'] },
  lore: 'Perfidious walked out of Latin per fidem decipere — to deceive through trust — and has named betrayers of promises ever since, from Roman rhetoric to the diplomatic insult perfidious Albion.',
  sources: [
    { name: 'etymonline', url: 'https://www.etymonline.com/word/perfidious', word: 'perfidious' },
    { name: 'wiktionary', url: 'https://en.wiktionary.org/wiki/perfidious', word: 'perfidious' },
    { name: 'synthesized' },
    { name: 'wiktionary', url: 'javascript:alert(1)', word: 'perfidious' },
  ],
})

const publishableSource = [
  { name: 'wiktionary' as const, url: 'https://en.wiktionary.org/wiki/test', word: 'test' },
]

function publishableResult(fields: Parameters<typeof etymologyResult>[0]): EtymologyResult {
  return etymologyResult({
    lore: 'Attested across classical and modern dictionaries with documented shifts.',
    sources: publishableSource,
    ...fields,
  })
}

function entryFor(
  results: EtymologyResult[],
  stale = false,
  extra: Partial<WordEntry> = {}
): { entry: WordEntry; stale: boolean } {
  return {
    entry: {
      word: results[0].word,
      languages: results.map((result) => result.language),
      entries: Object.fromEntries(results.map((result) => [result.language, result])),
      otherLanguages: [],
      tracedAt: TRACED_AT,
      revision: 1,
      attemptedLanguages: results.map((result) => result.language),
      ...extra,
    } satisfies WordEntry,
    stale,
  }
}

function paramsFor(
  word: string,
  language?: LanguageCode,
  searchParams: Record<string, string | string[] | undefined> = {}
) {
  return {
    params: Promise.resolve({ segments: language ? [language, word] : [word] }),
    searchParams: Promise.resolve(searchParams),
  }
}

function jsonLdFromPage(page: Awaited<ReturnType<typeof WordPage>>) {
  const children = Array.isArray(page.props.children) ? page.props.children : []
  const script = children.find(
    (child: { type?: unknown; props?: { type?: string } } | null) =>
      child?.type === 'script' && child.props?.type === 'application/ld+json'
  )
  if (!script) return null
  return JSON.parse(script.props.dangerouslySetInnerHTML.__html)
}

describe('/word/[word] generateMetadata', () => {
  test('uncached English and other-language phrases have canonical noindex pages', async () => {
    cachedEntry = null
    const english = await generateMetadata(paramsFor(' Red%20%20Herring '))
    expect(english.alternates?.canonical).toBe('/word/red%20herring')
    expect(english.robots).toEqual({ index: false, follow: true })
    const french = await generateMetadata({
      params: Promise.resolve({ segments: ['fr', 'Pomme%20de%20terre'] }),
    })
    expect(french.alternates?.canonical).toBe('/word/fr/pomme%20de%20terre')
    expect(french.robots).toEqual({ index: false, follow: true })
    await expect(generateMetadata(paramsFor('%0Ared%20herring'))).rejects.toThrow()
  })

  test('cache hit: indexable metadata with canonical, description, modifiedTime, and cache-busted OG', async () => {
    cachedEntry = entryFor([fixture])
    const metadata = await generateMetadata(paramsFor('perfidious'))
    const expectedOg = `/og?word=perfidious&v=${EXPECTED_VERSION}`

    expect(metadata.title).toEqual({ absolute: 'Etymology of perfidious — English — EtymEx' })
    expect(metadata.alternates?.canonical).toBe('/word/perfidious')
    expect(metadata.robots).toBeUndefined()

    expect(metadata.description).toStartWith('Deceitful and untrustworthy')
    expect(metadata.description).toEndWith('…')
    expect(metadata.description?.length).toBeLessThanOrEqual(156)

    expect(metadata.openGraph).toMatchObject({
      siteName: 'EtymEx',
      type: 'article',
      modifiedTime: TRACED_AT,
      url: '/word/perfidious',
      images: [
        {
          url: expectedOg,
          width: 1200,
          height: 630,
          alt: 'Etymology of perfidious',
        },
      ],
    })
    const twitter = metadata.twitter as
      { card?: string; title?: string; description?: string; images?: unknown } | undefined
    expect(twitter?.card).toBe('summary_large_image')
    expect(twitter?.title).toBe('Etymology of perfidious — English — EtymEx')
    expect(twitter?.description).toBe(metadata.description ?? undefined)
    expect(twitter?.images).toEqual([expectedOg])
  })

  test('cache hit: canonicalizes mixed-case and percent-encoded params', async () => {
    cachedEntry = entryFor([publishableResult({ ...fixture, word: 'café' })])
    const metadata = await generateMetadata(paramsFor('Caf%C3%89'))

    expect(metadata.alternates?.canonical).toBe(`/word/${encodeURIComponent('café')}`)
    expect(metadata.title).toEqual({ absolute: 'Etymology of café — English — EtymEx' })
  })

  test('cache miss: noindex metadata with live-trace description', async () => {
    cachedEntry = null
    const metadata = await generateMetadata(paramsFor('zymurgology'))

    expect(metadata.robots).toEqual({ index: false, follow: true })
    expect(metadata.alternates?.canonical).toBe('/word/zymurgology')
    expect(metadata.title).toEqual({ absolute: 'Etymology of zymurgology — EtymEx' })
    expect(metadata.description).toContain('has not been traced yet')
    expect(metadata.openGraph).toBeUndefined()
  })

  test('READ_FAILED omits noindex so transient Redis outages never drop indexed words', async () => {
    cachedEntry = null
    readFails = true
    try {
      const metadata = await generateMetadata(paramsFor('perfidious'))
      expect(metadata.robots).toBeUndefined()
      expect(metadata.alternates?.canonical).toBe('/word/perfidious')
    } finally {
      readFails = false
    }
  })

  test('unpublishable cached entries (provisional, sourceless, stub) emit noindex and omit JSON-LD', async () => {
    cachedEntry = entryFor([fixture], false, { researchIncomplete: true })
    const provisionalMeta = await generateMetadata(paramsFor('perfidious'))
    expect(provisionalMeta.robots).toEqual({ index: false, follow: true })
    const provisionalPage = await WordPage(paramsFor('perfidious'))
    expect(jsonLdFromPage(provisionalPage)).toBeNull()

    cachedEntry = entryFor([etymologyResult({ word: 'stubby', definition: 'short', sources: [] })])
    const sourcelessMeta = await generateMetadata(paramsFor('stubby'))
    expect(sourcelessMeta.robots).toEqual({ index: false, follow: true })
    const sourcelessPage = await WordPage(paramsFor('stubby'))
    expect(jsonLdFromPage(sourcelessPage)).toBeNull()
  })

  test('beta channel emits noindex, nofollow on cache hits and read failures while keeping canonicals', async () => {
    const previous = process.env.NEXT_PUBLIC_APP_CHANNEL
    process.env.NEXT_PUBLIC_APP_CHANNEL = 'beta'
    try {
      cachedEntry = entryFor([fixture])
      const hit = await generateMetadata(paramsFor('perfidious'))
      expect(hit.robots).toEqual({ index: false, follow: false })
      expect(hit.alternates?.canonical).toBe('/word/perfidious')

      cachedEntry = null
      readFails = true
      const failed = await generateMetadata(paramsFor('perfidious'))
      expect(failed.robots).toEqual({ index: false, follow: false })
    } finally {
      readFails = false
      if (previous === undefined) delete process.env.NEXT_PUBLIC_APP_CHANNEL
      else process.env.NEXT_PUBLIC_APP_CHANNEL = previous
    }
  })

  test('searchParams ?history= selects the requested history in metadata description', async () => {
    const base = publishableResult({
      word: 'bank',
      definition: 'A financial institution.',
      lore: 'Italian banca, the moneylender’s bench.',
    })
    const riverHistory = {
      ...base.histories[0],
      id: 'history:en:bank:2',
      label: 'river bank',
      definition: 'The sloping edge of a river.',
      lore: 'Old Norse bakki, a ridge or riverbank.',
    }
    const multi: EtymologyResult = {
      ...base,
      histories: [base.histories[0], riverHistory],
    }
    cachedEntry = entryFor([multi])

    const selected = await generateMetadata(
      paramsFor('bank', undefined, { history: 'history:en:bank:2' })
    )
    expect(selected.description).toContain('The sloping edge of a river.')
    expect(selected.description).toContain('Old Norse bakki')
    expect(selected.alternates?.canonical).toBe('/word/bank')

    const fallback = await generateMetadata(
      paramsFor('bank', undefined, { history: 'nonexistent' })
    )
    expect(fallback.description).toContain('A financial institution.')
  })

  test('non-Latin words with verified transliteration include it in title and DefinedTerm alternateName', async () => {
    const denwa = publishableResult({
      word: '電話',
      language: 'ja',
      transliteration: 'denwa',
      definition: 'telephone',
      lore: 'A Meiji-era Japanese wasei-kango coinage combining 電 (electricity) and 話 (speech).',
      sources: [{ name: 'wiktionary', url: 'https://en.wiktionary.org/wiki/電話', word: '電話' }],
    })
    cachedEntry = entryFor([denwa])

    const bare = await generateMetadata(paramsFor(encodeURIComponent('電話')))
    expect(bare.title).toEqual({ absolute: 'Etymology of 電話 (denwa) — Japanese — EtymEx' })
    expect(bare.alternates?.canonical).toBe(`/word/${encodeURIComponent('電話')}`)

    const prefixed = await generateMetadata(paramsFor(encodeURIComponent('電話'), 'ja'))
    expect(prefixed.title).toEqual({ absolute: 'Japanese etymology of 電話 (denwa) — EtymEx' })
    // Primary language-prefixed route points canonical to the bare URL.
    expect(prefixed.alternates?.canonical).toBe(`/word/${encodeURIComponent('電話')}`)

    const page = await WordPage(paramsFor(encodeURIComponent('電話')))
    const jsonLd = jsonLdFromPage(page)
    const term = jsonLd['@graph'].find(
      (node: { '@type': string }) => node['@type'] === 'DefinedTerm'
    )
    expect(term.name).toBe('電話')
    expect(term.alternateName).toBe('denwa')
    expect(term.inLanguage).toBe('ja')

    // Latin-script entries do not append transliteration to the page title.
    cachedEntry = entryFor([
      publishableResult({ ...fixture, word: 'cafe', transliteration: 'kafe' }),
    ])
    const latin = await generateMetadata(paramsFor('cafe'))
    expect(latin.title).toEqual({ absolute: 'Etymology of cafe — English — EtymEx' })
  })

  test('publishable word pages emit DefinedTerm, BreadcrumbList, and WebPage JSON-LD with grounded citations', async () => {
    cachedEntry = entryFor([fixture])
    const page = await WordPage(paramsFor('perfidious'))
    const jsonLd = jsonLdFromPage(page)
    expect(jsonLd).toBeTruthy()
    expect(jsonLd['@context']).toBe('https://schema.org')

    const graph = jsonLd['@graph'] as Array<Record<string, unknown>>
    const term = graph.find((node) => node['@type'] === 'DefinedTerm')
    expect(term).toMatchObject({
      '@type': 'DefinedTerm',
      name: 'perfidious',
      inLanguage: 'en',
      inDefinedTermSet: 'https://etymex.com/words',
      url: 'https://etymex.com/word/perfidious',
    })
    expect(term?.alternateName).toBeUndefined()

    const breadcrumbs = graph.find((node) => node['@type'] === 'BreadcrumbList') as {
      itemListElement: Array<{ '@type': string; position: number; name: string; item: string }>
    }
    expect(breadcrumbs.itemListElement).toEqual([
      { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://etymex.com/' },
      { '@type': 'ListItem', position: 2, name: 'Words', item: 'https://etymex.com/words' },
      {
        '@type': 'ListItem',
        position: 3,
        name: 'English',
        item: 'https://etymex.com/words/english',
      },
      {
        '@type': 'ListItem',
        position: 4,
        name: 'perfidious',
        item: 'https://etymex.com/word/perfidious',
      },
    ])

    const webPage = graph.find((node) => node['@type'] === 'WebPage')
    expect(webPage).toMatchObject({
      '@type': 'WebPage',
      url: 'https://etymex.com/word/perfidious',
      dateModified: TRACED_AT,
      citation: [
        'https://www.etymonline.com/word/perfidious',
        'https://en.wiktionary.org/wiki/perfidious',
      ],
    })
  })

  test('batches one published-target lookup and fetches reverse relationships for EntryView', async () => {
    publishedBatchCalls.length = 0
    reverseRelatedCalls.length = 0
    publishedBatchResult = new Map([
      ['fidelity', ['en']],
      ['perfide', ['fr']],
    ])
    reverseRelatedResult = [{ word: 'perfidy', language: 'en' }]
    cachedEntry = entryFor([fixture])

    const page = await WordPage(paramsFor('perfidious'))
    expect(publishedBatchCalls).toHaveLength(1)
    expect(publishedBatchCalls[0]).toContain('fidelity')
    expect(publishedBatchCalls[0]).toContain('confide')
    expect(publishedBatchCalls[0]).toContain('treacherous')
    expect(publishedBatchCalls[0]).toContain('perfide')
    expect(reverseRelatedCalls).toEqual([{ word: 'perfidious', language: 'en' }])

    const entryViewProps = page.props.children[1].props.children.props
    expect(entryViewProps.publishedTargets).toMatchObject({
      fidelity: ['en'],
      perfide: ['fr'],
      perfidious: ['en'],
    })
    expect(entryViewProps.reverseRelated).toEqual([{ word: 'perfidy', language: 'en' }])
    expect(entryViewProps.languageSummaries).toBe(false)
  })

  test('merged primary page uses the primary language, enables sibling summaries, and lists every language', async () => {
    const french = publishableResult({ word: 'chat', language: 'fr', definition: 'A cat.' })
    const italian = publishableResult({
      word: 'chat',
      language: 'it',
      definition: 'An online chat.',
    })
    cachedEntry = entryFor([french, italian], true)
    const metadata = await generateMetadata(paramsFor('chat'))
    expect(metadata.title).toEqual({ absolute: 'Etymology of chat — French, Italian — EtymEx' })
    expect(metadata.description).toStartWith('A cat.')
    expect(metadata.robots).toBeUndefined()
    const page = await WordPage(paramsFor('chat'))
    const main = page.props.children[1]
    expect(main.props.children.props).toMatchObject({
      entry: cachedEntry.entry,
      language: 'fr',
      stale: true,
      languageSummaries: true,
    })
  })

  test('tags each word page with its word so entry writes purge the CDN copy', async () => {
    cachedEntry = null
    cacheTags.length = 0
    await WordPage(paramsFor('zymurgology'))
    expect(cacheTags).toEqual([['zymurgology']])
    expect(afterTasks).toHaveLength(0)
  })

  test('tags non-ASCII word and distinct lookup query parameters without duplicating matching lookup', async () => {
    cachedEntry = null
    cacheTags.length = 0
    await WordPage(paramsFor(encodeURIComponent('ワイフ'), 'ja', { lookup: 'ワイフ' }))
    await WordPage(paramsFor('waifu', 'en', { lookup: 'ワイフ' }))
    expect(cacheTags).toEqual([['ワイフ'], ['waifu', 'ワイフ']])
  })

  test('deletes the CDN copy of a page rendered after a failed read', async () => {
    cachedEntry = null
    readFails = true
    afterTasks.length = 0
    deletedTags.length = 0
    try {
      await WordPage(paramsFor('zymurgology'))
    } finally {
      readFails = false
    }
    expect(afterTasks).toHaveLength(1)
    await afterTasks[0]()
    expect(deletedTags).toEqual(['zymurgology'])
  })

  test('hybrid canonicals: primary language route points to bare /word/{word}; secondary stays self-canonical', async () => {
    cachedEntry = entryFor([
      publishableResult({ word: 'chat', language: 'en', definition: 'Informal talk.' }),
      publishableResult({ word: 'chat', language: 'fr', definition: 'A cat.' }),
    ])

    const primaryPrefixed = await generateMetadata(paramsFor('chat', 'en'))
    expect(primaryPrefixed.alternates?.canonical).toBe('/word/chat')
    expect(primaryPrefixed.openGraph?.url).toBe('/word/chat')
    expect(primaryPrefixed.openGraph?.images).toEqual([
      {
        url: `/og?word=chat&v=${EXPECTED_VERSION}`,
        width: 1200,
        height: 630,
        alt: 'English etymology of chat',
      },
    ])
    const primaryPage = await WordPage(paramsFor('chat', 'en'))
    expect(primaryPage.props.children[1].props.children.props.language).toBe('en')
    expect(primaryPage.props.children[1].props.children.props.languageSummaries).toBe(false)

    const secondary = await generateMetadata(paramsFor('chat', 'fr'))
    expect(secondary.title).toEqual({ absolute: 'French etymology of chat — EtymEx' })
    expect(secondary.alternates?.canonical).toBe('/word/fr/chat')
    expect(secondary.openGraph?.images).toEqual([
      {
        url: `/og?word=chat&language=fr&v=${EXPECTED_VERSION}`,
        width: 1200,
        height: 630,
        alt: 'French etymology of chat',
      },
    ])
    const secondaryPage = await WordPage(paramsFor('chat', 'fr'))
    const secondaryJsonLd = jsonLdFromPage(secondaryPage)
    const secondaryTerm = secondaryJsonLd['@graph'].find(
      (node: { '@type': string }) => node['@type'] === 'DefinedTerm'
    )
    expect(secondaryTerm.url).toBe('https://etymex.com/word/fr/chat')
    expect(secondaryTerm.inLanguage).toBe('fr')
  })

  test('explicit language routes adjust canonical when primary order changes without redirecting', async () => {
    const italian = publishableResult({ word: 'sale', language: 'it', definition: 'Salt.' })
    const english = publishableResult({
      word: 'sale',
      language: 'en',
      definition: 'A transaction.',
    })

    cachedEntry = entryFor([italian])
    const asPrimary = await generateMetadata(paramsFor('sale', 'it'))
    expect(asPrimary.alternates?.canonical).toBe('/word/sale')
    expect(asPrimary.title).toEqual({ absolute: 'Italian etymology of sale — EtymEx' })
    const primaryPage = await WordPage(paramsFor('sale', 'it'))
    expect(primaryPage.props.children[1].props.children.props.language).toBe('it')

    cachedEntry = entryFor([english, italian])
    const asSecondary = await generateMetadata(paramsFor('sale', 'it'))
    expect(asSecondary.alternates?.canonical).toBe('/word/it/sale')
    expect(asSecondary.title).toEqual({ absolute: 'Italian etymology of sale — EtymEx' })
    const secondaryPage = await WordPage(paramsFor('sale', 'it'))
    expect(secondaryPage.props.children[1].props.children.props.language).toBe('it')

    cachedEntry = null
    const uncached = await generateMetadata(paramsFor('chat', 'en'))
    expect(uncached.alternates?.canonical).toBe('/word/en/chat')
    expect(uncached.robots).toEqual({ index: false, follow: true })
  })

  test('missing requested languages retain cached siblings for the noindex trace experience', async () => {
    cachedEntry = entryFor([publishableResult({ word: 'chat', language: 'fr' })], true)
    const metadata = await generateMetadata(paramsFor('chat', 'en'))
    expect(metadata.alternates?.canonical).toBe('/word/en/chat')
    expect(metadata.robots).toEqual({ index: false, follow: true })
    const page = await WordPage(paramsFor('chat', 'en'))
    expect(page.props).toMatchObject({
      word: 'chat',
      language: 'en',
      initialEntry: cachedEntry.entry,
      stale: true,
    })
  })

  test('omits JSON-LD citation when scoped history sources are empty rather than borrowing another history', async () => {
    const base = publishableResult({
      word: 'bank',
      definition: 'A financial institution.',
      lore: 'Italian banca, the moneylender’s bench.',
      sources: [
        {
          name: 'wiktionary',
          url: 'https://en.wiktionary.org/wiki/bank',
          word: 'bank',
          historyIds: ['history:en:bank:1'],
        },
      ],
    })
    const riverHistory = {
      ...base.histories[0],
      id: 'history:en:bank:2',
      label: 'river bank',
      definition: 'The sloping edge of a river.',
      lore: 'Old Norse bakki, a ridge or riverbank.',
    }
    const multi: EtymologyResult = {
      ...base,
      histories: [base.histories[0], riverHistory],
    }
    cachedEntry = entryFor([multi])

    const primaryPage = await WordPage(paramsFor('bank'))
    const primaryWebPage = (
      jsonLdFromPage(primaryPage)['@graph'] as Array<Record<string, unknown>>
    ).find((node) => node['@type'] === 'WebPage')
    expect(primaryWebPage?.citation).toEqual(['https://en.wiktionary.org/wiki/bank'])

    const secondHistoryPage = await WordPage(
      paramsFor('bank', undefined, { history: 'history:en:bank:2' })
    )
    const secondWebPage = (
      jsonLdFromPage(secondHistoryPage)['@graph'] as Array<Record<string, unknown>>
    ).find((node) => node['@type'] === 'WebPage')
    expect(secondWebPage?.citation).toBeUndefined()
  })

  test('unifies primary published language across bare, primary, and secondary routes when first stored language is unpublishable', async () => {
    const unpublishableEn = etymologyResult({
      word: 'chat',
      language: 'en',
      definition: 'Informal talk.',
      sources: [],
    })
    const publishableFr = publishableResult({
      word: 'chat',
      language: 'fr',
      definition: 'A cat.',
    })
    cachedEntry = entryFor([unpublishableEn, publishableFr])

    const bareMeta = await generateMetadata(paramsFor('chat'))
    expect(bareMeta.alternates?.canonical).toBe('/word/chat')
    expect(bareMeta.robots).toBeUndefined()
    expect(bareMeta.description).toStartWith('A cat.')
    const barePage = await WordPage(paramsFor('chat'))
    expect(barePage.props.children[1].props.children.props.language).toBe('fr')
    expect(barePage.props.children[1].props.children.props.primaryLanguage).toBe('fr')

    const frMeta = await generateMetadata(paramsFor('chat', 'fr'))
    expect(frMeta.alternates?.canonical).toBe('/word/chat')
    expect(frMeta.robots).toBeUndefined()

    const enMeta = await generateMetadata(paramsFor('chat', 'en'))
    expect(enMeta.alternates?.canonical).toBe('/word/en/chat')
    expect(enMeta.robots).toEqual({ index: false, follow: true })
  })

  test('retained valid history stays publishable even when its latest retrace failed', async () => {
    const retainedEn = publishableResult({
      word: 'chat',
      language: 'en',
      definition: 'Informal talk.',
    })
    const publishableFr = publishableResult({
      word: 'chat',
      language: 'fr',
      definition: 'A cat.',
    })
    cachedEntry = entryFor([retainedEn, publishableFr], true, {
      incomplete: true,
      researchIncomplete: false,
      failedLanguages: {
        en: {
          kind: 'transient',
          message: 'Temporary source failure.',
          retryAt: '2026-12-01T00:05:00.000Z',
        },
      },
    })

    const bareMeta = await generateMetadata(paramsFor('chat'))
    expect(bareMeta.alternates?.canonical).toBe('/word/chat')
    expect(bareMeta.robots).toBeUndefined()
    expect(bareMeta.description).toStartWith('Informal talk.')

    const enMeta = await generateMetadata(paramsFor('chat', 'en'))
    expect(enMeta.alternates?.canonical).toBe('/word/chat')
    expect(enMeta.robots).toBeUndefined()

    const frMeta = await generateMetadata(paramsFor('chat', 'fr'))
    expect(frMeta.alternates?.canonical).toBe('/word/fr/chat')
    expect(frMeta.robots).toBeUndefined()
  })

  test('invalid word: rejects via notFound', async () => {
    cachedEntry = null
    await expect(generateMetadata(paramsFor('not%20a%20word%21%21'))).rejects.toThrow()
  })

  test('malformed percent-encoding: rejects via notFound', async () => {
    cachedEntry = null
    await expect(generateMetadata(paramsFor('%E0%A4%A'))).rejects.toThrow()
  })
})
