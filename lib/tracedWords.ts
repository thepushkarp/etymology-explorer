import { unstable_cache } from 'next/cache'
import { getCachedEntry } from '@/lib/cache'
import {
  CORPUS_SNAPSHOT_TAG,
  getFeaturedPublishedWords,
  getPublishedCorpus,
  type FeaturedWord,
} from '@/lib/corpusIndex'
import { PREFERRED_FEATURED_EXAMPLES } from '@/lib/landingExamples'
import { LANGUAGES, SUPPORTED_LANGUAGE_CODES, type LanguageCode } from '@/lib/languages'

/**
 * One published corpus word. Only `word` is guaranteed so older callers and
 * fixtures that pass `{ word }` keep working; the index always fills the rest.
 */
export interface TracedWord {
  word: string
  languages?: LanguageCode[]
  primaryLanguage?: LanguageCode
  lastmod?: string
  transliterations?: Partial<Record<LanguageCode, string>>
  summary?: string
}

export const TRACED_WORDS_TAG = CORPUS_SNAPSHOT_TAG

async function migrateLegacyWord(word: string): Promise<void> {
  await getCachedEntry(word, { throwOnReadError: true, throwOnMigrationError: true })
}

/**
 * The complete published corpus from the write-time index (no word cap, most
 * recently changed first). Redis failures throw, so the cached snapshot below
 * keeps its last good value instead of caching an empty corpus for a day.
 */
export async function loadTracedWords(): Promise<TracedWord[]> {
  return getPublishedCorpus({ migrateLegacyWord })
}

/** Daily corpus snapshot; callers must copy the shared cached array before sorting. */
export const getTracedWords = unstable_cache(loadTracedWords, ['traced-words', 'corpus:v1'], {
  revalidate: 86400,
  tags: [TRACED_WORDS_TAG],
})

/** Published featured words for the homepage (uncached loader for unit tests). */
export async function loadFeaturedWords(): Promise<FeaturedWord[]> {
  return getFeaturedPublishedWords(PREFERRED_FEATURED_EXAMPLES)
}

/** Hourly homepage featured-word snapshot; keeps `/` statically prerendered (ISR). */
export const getCachedFeaturedWords = unstable_cache(
  loadFeaturedWords,
  ['featured-words', 'corpus:v1'],
  {
    revalidate: 3600,
    tags: [TRACED_WORDS_TAG],
  }
)

/** Words that carry a published history in `language`. */
export function tracedWordsInLanguage(words: TracedWord[], language: LanguageCode): TracedWord[] {
  return words.filter((entry) =>
    (entry.languages ?? (entry.primaryLanguage ? [entry.primaryLanguage] : [])).includes(language)
  )
}

/** The page URL language segment: undefined for the bare canonical (primary) URL. */
export function wordPageLanguage(
  entry: TracedWord,
  language: LanguageCode
): LanguageCode | undefined {
  return entry.primaryLanguage === language ? undefined : language
}

/** URL slug of a language hub, e.g. en -> english, ja -> japanese. */
export function languageSlugForCode(code: LanguageCode): string {
  return LANGUAGES[code].englishName.toLowerCase()
}

/** Inverse of languageSlugForCode; null for unknown slugs. */
export function languageCodeFromSlug(slug: string): LanguageCode | null {
  const normalized = slug.trim().toLowerCase()
  return SUPPORTED_LANGUAGE_CODES.find((code) => languageSlugForCode(code) === normalized) ?? null
}

/** Hub path for a language, e.g. /words/japanese. */
export function languageHubPath(code: LanguageCode): string {
  return `/words/${languageSlugForCode(code)}`
}
