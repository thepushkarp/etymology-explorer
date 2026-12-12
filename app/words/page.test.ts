import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Children, isValidElement, type ReactNode } from 'react'
import { WordLink } from '@/components/WordLink'
import { SITE_ORIGIN } from '@/lib/site'
import type { TracedWord } from '@/lib/tracedWords'

const tracedWords: TracedWord[] = [
  {
    word: 'école',
    languages: ['fr'],
    primaryLanguage: 'fr',
    lastmod: '2026-12-03T00:00:00.000Z',
    summary: 'From Latin schola.',
  },
  {
    word: 'chat',
    languages: ['fr', 'en'],
    primaryLanguage: 'fr',
    lastmod: '2026-12-02T00:00:00.000Z',
  },
  {
    word: 'नमस्ते',
    languages: ['hi'],
    primaryLanguage: 'hi',
    lastmod: '2026-12-01T00:00:00.000Z',
    transliterations: { hi: 'namaste' },
  },
  { word: 'سلام', languages: ['ur'], primaryLanguage: 'ur', lastmod: '2026-11-30T00:00:00.000Z' },
  { word: 'nice', languages: ['en'], primaryLanguage: 'en', lastmod: new Date(0).toISOString() },
]
// Spread the real module so other test files importing it keep the pure helpers.
let wordsMockActive = false
const realTracedWords = await import('@/lib/tracedWords')
mock.module('@/lib/tracedWords', () => ({
  ...realTracedWords,
  getTracedWords: () =>
    wordsMockActive ? Promise.resolve(tracedWords) : realTracedWords.getTracedWords(),
}))

beforeEach(() => {
  wordsMockActive = true
})
afterEach(() => {
  wordsMockActive = false
})
afterAll(() => {
  wordsMockActive = false
})

const { default: WordsIndexPage, metadata } = await import('./page')
const {
  default: LanguageHubPage,
  generateMetadata,
  generateStaticParams,
} = await import('./[lang]/page')
const { default: sitemap } = await import('../sitemap')

function elements(node: ReactNode): Array<{ type: unknown; props: Record<string, unknown> }> {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return []
    return [
      child as { type: unknown; props: Record<string, unknown> },
      ...elements(child.props.children),
    ]
  })
}

function jsonLd(tree: ReturnType<typeof elements>) {
  const script = tree.find((element) => element.type === 'script')
  const html = (script?.props.dangerouslySetInnerHTML as { __html: string }).__html
  expect(html).not.toContain('<')
  return JSON.parse(html)
}

const hub = (lang: string) => ({ params: Promise.resolve({ lang }) })

describe('merged corpus discovery pages', () => {
  test('the index folds Latin accents, groups other scripts, and links only primary pages', async () => {
    const tree = elements(await WordsIndexPage())
    const headings = tree.filter((element) => element.type === 'h2')
    expect(headings.map((heading) => heading.props.children)).toEqual([
      'C',
      'E',
      'N',
      'Arabic',
      'Devanagari',
    ])
    const links = tree.filter((element) => element.type === WordLink)
    expect(links.map((link) => link.props.word).sort()).toEqual(
      tracedWords.map(({ word }) => word).sort()
    )
    expect(links.every((link) => link.props.language === undefined)).toBe(true)
    const urdu = links.find((link) => link.props.word === 'سلام')!
    expect(urdu.props.lang).toBe('ur')
    expect((urdu.props.children as { type: unknown }).type).toBe('bdi')
  })

  test('the index links all nine language hubs with counts and complete social metadata', async () => {
    const tree = elements(await WordsIndexPage())
    const hubs = tree.filter(
      (element) =>
        typeof element.props.href === 'string' && element.props.href.startsWith('/words/')
    )
    expect(hubs.map((link) => link.props.href)).toEqual([
      '/words/english',
      '/words/italian',
      '/words/spanish',
      '/words/french',
      '/words/portuguese',
      '/words/hindi',
      '/words/urdu',
      '/words/sanskrit',
      '/words/japanese',
    ])
    const counts = tree
      .filter(
        (element) =>
          element.type === 'span' &&
          element.props.className === 'text-faint' &&
          !element.props['aria-hidden']
      )
      .map((element) => (element.props.children as unknown[]).join(''))
    expect(counts.slice(0, 4)).toEqual(['(2)', '(0)', '(0)', '(2)'])
    expect(metadata.openGraph).toMatchObject({
      url: '/words',
      siteName: 'EtymEx',
      type: 'website',
      images: [{ url: '/og', width: 1200, height: 630 }],
    })
    expect(metadata.twitter).toMatchObject({ card: 'summary_large_image', images: ['/og'] })
    const graph = jsonLd(tree)['@graph']
    expect(graph[0]['@type']).toBe('DefinedTermSet')
    expect(graph[0].hasDefinedTerm).toHaveLength(tracedWords.length)
    expect(graph[1]['@type']).toBe('BreadcrumbList')
  })

  test('language hubs link primary entries bare and secondary entries by language', async () => {
    expect(generateStaticParams()).toHaveLength(9)
    const tree = elements(await LanguageHubPage(hub('english')))
    const links = tree.filter((element) => element.type === WordLink)
    expect(links.map((link) => [link.props.word, link.props.language])).toEqual([
      ['chat', 'en'],
      ['nice', undefined],
    ])
    expect(links.every((link) => link.props.lang === 'en')).toBe(true)
    const graph = jsonLd(tree)['@graph']
    expect(graph[0].hasDefinedTerm.map((term: { url: string }) => term.url)).toEqual([
      `${SITE_ORIGIN}/word/en/chat`,
      `${SITE_ORIGIN}/word/nice`,
    ])
    expect(graph[1].itemListElement.at(-1)).toMatchObject({
      name: 'English',
      item: `${SITE_ORIGIN}/words/english`,
    })
  })

  test('right-to-left and Devanagari hubs carry direction, language and transliteration', async () => {
    const urdu = elements(await LanguageHubPage(hub('urdu')))
    const list = urdu.find((element) => element.type === 'ul')!
    expect(list.props).toMatchObject({ lang: 'ur', dir: 'rtl' })
    const hindi = elements(await LanguageHubPage(hub('hindi')))
    expect(hindi.find((element) => element.type === 'ul')!.props.dir).toBeUndefined()
    const transliteration = hindi.find((element) => element.props.lang === 'hi-Latn')
    expect(transliteration?.props.dir).toBe('ltr')
  })

  test('hubs are indexable only with published words, and unknown slugs are not found', async () => {
    const english = await generateMetadata(hub('english'))
    expect(english.robots).toBeUndefined()
    expect(english.alternates?.canonical).toBe('/words/english')
    expect(english.openGraph).toMatchObject({ siteName: 'EtymEx', url: '/words/english' })
    expect((await generateMetadata(hub('sanskrit'))).robots).toEqual({ index: false, follow: true })
    const previousChannel = process.env.NEXT_PUBLIC_APP_CHANNEL
    process.env.NEXT_PUBLIC_APP_CHANNEL = 'beta'
    try {
      expect((await generateMetadata(hub('sanskrit'))).robots).toEqual({
        index: false,
        follow: false,
      })
      expect((await generateMetadata(hub('english'))).robots).toEqual({
        index: false,
        follow: false,
      })
    } finally {
      if (previousChannel === undefined) delete process.env.NEXT_PUBLIC_APP_CHANNEL
      else process.env.NEXT_PUBLIC_APP_CHANNEL = previousChannel
    }
    await expect(LanguageHubPage(hub('german'))).rejects.toThrow()
    await expect(generateMetadata(hub('en'))).rejects.toThrow()
  })

  test('the sitemap emits canonical primary and secondary URLs with honest lastmod', async () => {
    const entries = await sitemap()
    const urls = entries.map(({ url }) => url)
    for (const { word } of tracedWords) {
      expect(urls).toContain(`${SITE_ORIGIN}/word/${encodeURIComponent(word)}`)
    }
    expect(urls).toContain(`${SITE_ORIGIN}/word/en/chat`)
    expect(urls).not.toContain(`${SITE_ORIGIN}/word/fr/chat`)
    expect(urls.filter((url) => url.includes('/word/'))).toHaveLength(tracedWords.length + 1)
    for (const page of ['', '/words', '/learn/what-is-etymology', '/faq', '/about/methodology']) {
      expect(urls).toContain(`${SITE_ORIGIN}${page}`)
    }
    expect(urls.filter((url) => url.includes('/words/')).sort()).toEqual([
      `${SITE_ORIGIN}/words/english`,
      `${SITE_ORIGIN}/words/french`,
      `${SITE_ORIGIN}/words/hindi`,
      `${SITE_ORIGIN}/words/urdu`,
    ])
    const byUrl = new Map(entries.map((entry) => [entry.url, entry]))
    expect(byUrl.get(`${SITE_ORIGIN}/word/en/chat`)?.lastModified).toEqual(
      new Date('2026-12-02T00:00:00.000Z')
    )
    expect(byUrl.get(`${SITE_ORIGIN}/words/french`)?.lastModified).toEqual(
      new Date('2026-12-03T00:00:00.000Z')
    )
    expect(byUrl.get(`${SITE_ORIGIN}/word/nice`)?.lastModified).toBeUndefined()
  })
})
