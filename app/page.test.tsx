import { afterEach, describe, expect, mock, test } from 'bun:test'
import * as navigation from 'next/navigation'
import { renderToStaticMarkup } from 'react-dom/server'
import * as corpusIndex from '@/lib/corpusIndex'
import type { FeaturedWord } from '@/lib/corpusIndex'
import { homeStructuredData } from '@/components/JsonLd'
import { PREFERRED_FEATURED_EXAMPLES } from '@/lib/landingExamples'

type Featured = typeof corpusIndex.getFeaturedPublishedWords
let featuredOverride: Featured | null = null
const featuredCalls: unknown[][] = []
const realGetFeatured = corpusIndex.getFeaturedPublishedWords

// Delegates to the real index unless a test overrides it, so other suites
// sharing this process keep the genuine module.
mock.module('@/lib/corpusIndex', () => ({
  ...corpusIndex,
  getFeaturedPublishedWords: (...args: Parameters<Featured>) => {
    if (!featuredOverride) return realGetFeatured(...args)
    featuredCalls.push(args)
    return featuredOverride(...args)
  },
}))
const router = { push() {}, replace() {}, prefetch() {}, back() {}, forward() {}, refresh() {} }
mock.module('next/navigation', () => ({ ...navigation, useRouter: () => router }))

const page = await import('./page')

afterEach(() => {
  featuredOverride = null
  featuredCalls.length = 0
})

async function renderHome(): Promise<string> {
  return renderToStaticMarkup(await page.default())
}

function jsonLd(html: string) {
  const match = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)
  expect(match).not.toBeNull()
  return JSON.parse(match![1])
}

describe('homepage', () => {
  test('is cache-only with hourly revalidation', () => {
    expect(page.revalidate).toBe(3600)
    expect(page.metadata.alternates?.canonical).toBe('/')
  })

  test('server-renders published featured words as word links', async () => {
    const featured: FeaturedWord[] = [
      { word: 'serendipity', language: 'en', summary: 'coined by Horace Walpole in 1754' },
    ]
    featuredOverride = async () => featured
    const html = await renderHome()
    expect(featuredCalls).toEqual([[PREFERRED_FEATURED_EXAMPLES]])
    expect(html).toContain('href="/word/serendipity"')
    expect(html).toContain('coined by Horace Walpole in 1754')
  })

  test('falls back to curated examples when the corpus index throws', async () => {
    featuredOverride = async () => {
      throw new Error('redis down')
    }
    const html = await renderHome()
    expect(html).toContain('href="/word/nice"')
    expect(html).toContain('Start here')
  })

  test('emits WebSite and WebApplication JSON-LD without the retired SearchAction', async () => {
    featuredOverride = async () => []
    const data = jsonLd(await renderHome())
    expect(data).toEqual(homeStructuredData())
    const types = data['@graph'].map((node: { '@type': string }) => node['@type'])
    expect(types).toEqual(['WebSite', 'WebApplication'])
    for (const node of data['@graph']) {
      expect(node.name).toBe('EtymEx')
      expect(node.alternateName).toBe('Etymology Explorer')
      expect(node.url).toBe('https://etymex.com')
      expect(node.potentialAction).toBeUndefined()
    }
    expect(JSON.stringify(data)).not.toContain('SearchAction')
    expect(JSON.stringify(data)).not.toContain('?q=')
  })
})
