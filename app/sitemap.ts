import type { MetadataRoute } from 'next'
import { SITE_ORIGIN } from '@/lib/site'
import { SUPPORTED_LANGUAGE_CODES, wordPagePath } from '@/lib/languages'
import { getTracedWords, languageHubPath, tracedWordsInLanguage } from '@/lib/tracedWords'

export const revalidate = 86400

const STATIC_PAGES: MetadataRoute.Sitemap = [
  { url: SITE_ORIGIN, changeFrequency: 'weekly', priority: 1 },
  { url: `${SITE_ORIGIN}/words`, changeFrequency: 'daily', priority: 0.8 },
  { url: `${SITE_ORIGIN}/learn/what-is-etymology`, changeFrequency: 'monthly', priority: 0.7 },
  { url: `${SITE_ORIGIN}/faq`, changeFrequency: 'monthly', priority: 0.8 },
  { url: `${SITE_ORIGIN}/about/methodology`, changeFrequency: 'monthly', priority: 0.7 },
]

/** Only real index timestamps become lastmod; an absent or epoch value is omitted. */
function lastModified(lastmod?: string): { lastModified?: Date } {
  const time = lastmod ? Date.parse(lastmod) : NaN
  return Number.isFinite(time) && time > 0 ? { lastModified: new Date(time) } : {}
}

function latest(values: Array<string | undefined>): string | undefined {
  let best: string | undefined
  let bestTime = 0
  for (const value of values) {
    const time = value ? Date.parse(value) : NaN
    if (Number.isFinite(time) && time > bestTime) {
      best = value
      bestTime = time
    }
  }
  return best
}

// Bare /word/{word} is canonical for the entry's primary language; every
// secondary published language has its own canonical /word/{lang}/{word}.
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const words = [...(await getTracedWords())].sort((a, b) => a.word.localeCompare(b.word))

  const hubEntries: MetadataRoute.Sitemap = SUPPORTED_LANGUAGE_CODES.flatMap((language) => {
    const published = tracedWordsInLanguage(words, language)
    if (!published.length) return []
    return [
      {
        url: `${SITE_ORIGIN}${languageHubPath(language)}`,
        changeFrequency: 'daily' as const,
        priority: 0.7,
        ...lastModified(latest(published.map(({ lastmod }) => lastmod))),
      },
    ]
  })

  const wordEntries: MetadataRoute.Sitemap = words.flatMap(
    ({ word, lastmod, languages, primaryLanguage }) => [
      {
        url: `${SITE_ORIGIN}${wordPagePath(word)}`,
        changeFrequency: 'monthly' as const,
        priority: 0.6,
        ...lastModified(lastmod),
      },
      ...(languages ?? [])
        .filter((language) => primaryLanguage && language !== primaryLanguage)
        .map((language) => ({
          url: `${SITE_ORIGIN}${wordPagePath(word, language)}`,
          changeFrequency: 'monthly' as const,
          priority: 0.5,
          ...lastModified(lastmod),
        })),
    ]
  )

  return [...STATIC_PAGES, ...hubEntries, ...wordEntries]
}
