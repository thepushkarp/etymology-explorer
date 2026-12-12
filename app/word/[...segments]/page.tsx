import type { Metadata } from 'next'
import { cache } from 'react'
import { unstable_cache } from 'next/cache'
import { addCacheTag, dangerouslyDeleteByTag } from '@vercel/functions'
import { after } from 'next/server'
import { notFound, redirect } from 'next/navigation'
import { CONFIG } from '@/lib/config'
import { SiteFooter } from '@/components/SiteFooter'
import { SiteHeader } from '@/components/SiteHeader'
import { EntryView } from '@/components/EntryView'
import { WordTraceExperience } from '@/components/WordTraceExperience'
import {
  ENTRY_PREFIX,
  EntryReadError,
  entryIsStale,
  etymologyWordTag,
  filterFreshSpellings,
  getCachedEntry,
} from '@/lib/cache'
import { BETA_ROBOTS, isBetaChannel } from '@/lib/channelRobots'
import {
  getPublishableLanguages,
  getPublishedLanguagesBatch,
  getReverseRelatedWords,
  isPublishableResult,
  resolvePrimaryPublishedLanguage,
} from '@/lib/corpusIndex'
import {
  LANGUAGES,
  detectScripts,
  isLanguageCode,
  wordPagePath,
  type LanguageCode,
} from '@/lib/languages'
import { serializeJsonLd } from '@/lib/metadata'
import { historyEntry } from '@/lib/resultHistories'
import { entryPagePath, selectionForWordPath, type EntrySelection } from '@/lib/entrySelection'
import { getLookupGroup } from '@/lib/lookupGroupCache'
import { isKanaWord, lookupGroupForWord } from '@/lib/lookupGroups'
import { entryNavigation } from '@/lib/entryNavigation'
import { SITE_ORIGIN, SITE_SHORT_NAME } from '@/lib/site'
import { languageHubPath } from '@/lib/tracedWords'
import { collectLinkCandidates, type PublishedTargets } from '@/lib/wordLinks'
import type { EtymologyEntry, EtymologyResult, WordEntry } from '@/lib/types'
import { canonicalizeWord, isValidWord } from '@/lib/validation'

// Shareable word pages are served strictly from Redis. One catch-all route is
// required because Next.js cannot place /word/[word] beside
// /word/[language]/[word] with different dynamic parameter names. Keeping the
// variants in this module also makes the cache-only import invariant uniform.
interface WordPageProps {
  params: Promise<{ segments: string[] }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}

interface ResolvedWordRoute {
  language?: LanguageCode
  word: string
}

const DESCRIPTION_MAX_CHARS = 155

function resolveWord(rawParam: string): string | null {
  try {
    const word = canonicalizeWord(decodeURIComponent(rawParam))
    return isValidWord(word) ? word : null
  } catch {
    return null
  }
}

function resolveRouteSegments(segments: string[]): ResolvedWordRoute {
  if (segments.length === 1) {
    const word = resolveWord(segments[0])
    if (!word) notFound()
    return { word }
  }

  if (segments.length !== 2) notFound()
  const language = segments[0].toLowerCase()
  const word = resolveWord(segments[1])
  if (!isLanguageCode(language) || !word) notFound()
  return { language, word }
}

function toUrlSearchParams(
  rawSearchParams: Record<string, string | string[] | undefined> | undefined
): URLSearchParams {
  const query = new URLSearchParams()
  if (!rawSearchParams) return query
  for (const [key, value] of Object.entries(rawSearchParams)) {
    if (typeof value === 'string') query.set(key, value)
    else if (value) for (const item of value) query.append(key, item)
  }
  return query
}

function selectionFromRoute(
  segments: string[],
  rawSearchParams: Record<string, string | string[] | undefined> | undefined
): EntrySelection {
  return selectionForWordPath(
    toUrlSearchParams(rawSearchParams),
    decodeURIComponent(segments.at(-1)!)
  )
}

// Metadata and page rendering share one in-flight read for every language route.
// Only validated hits enter the 24h Next.js Data Cache (invalidated immediately
// via revalidateTag on writes); misses and transient Redis errors bypass Data Cache
// so an outage can never freeze a word as noindex. Staleness and spelling-proof
// freshness are evaluated dynamically on every read.
const CACHE_MISS = Symbol('word-page-cache-miss')
const READ_FAILED = Symbol('word-page-read-failed')

const loadCachedEntryData = cache(async (word: string) => {
  try {
    return await unstable_cache(
      async () => {
        const result = await getCachedEntry(word, { throwOnReadError: true })
        if (!result) throw CACHE_MISS
        return result.entry
      },
      ['word-page-entry', ENTRY_PREFIX, String(CONFIG.pipelineRevision), word],
      {
        revalidate: CONFIG.wordPageCacheTTL,
        tags: [etymologyWordTag(word)],
      }
    )()
  } catch (error) {
    if (error === CACHE_MISS) return null
    if (error instanceof EntryReadError) return READ_FAILED
    throw error
  }
})

const entryReadFailed = cache(async (word: string) => {
  return (await loadCachedEntryData(word)) === READ_FAILED
})

const loadCachedEntry = cache(async (word: string) => {
  const raw = await loadCachedEntryData(word)
  if (!raw || raw === READ_FAILED) return null
  const entry = filterFreshSpellings(raw)
  return { entry, stale: entryIsStale(entry) }
})

function truncateAtWordBoundary(text: string): string {
  if (text.length <= DESCRIPTION_MAX_CHARS) return text
  const cut = text.slice(0, DESCRIPTION_MAX_CHARS + 1)
  const lastSpace = cut.lastIndexOf(' ')
  const trimmed = (
    lastSpace > 0 ? cut.slice(0, lastSpace) : cut.slice(0, DESCRIPTION_MAX_CHARS)
  ).replace(/[\s,;:.–—-]+$/, '')
  return `${trimmed}…`
}

// Definitions are stored as lowercase fragments ("pleasant, kind, …"); without
// this the snippet runs the definition straight into the lore's first sentence.
function asSentence(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return trimmed
  const capitalized = trimmed[0].toUpperCase() + trimmed.slice(1)
  return /[.!?…]$/.test(capitalized) ? capitalized : `${capitalized}.`
}

function buildDescription(display: EtymologyEntry): string {
  return truncateAtWordBoundary(
    [asSentence(display.definition), display.lore]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
  )
}

function isNonLatinWord(word: string): boolean {
  return detectScripts(word).some((script) => script !== 'Latin')
}

function displayForSelection(
  word: string,
  language: LanguageCode,
  entry: WordEntry,
  result: EtymologyResult,
  selection: EntrySelection
): { display: EtymologyEntry; historyId?: string } {
  const directHistoryId = selection.historyId
    ? result.histories.find(
        (history) =>
          history.id === selection.historyId ||
          history.spellingVariants?.some(
            (variant) => variant.previousHistoryId === selection.historyId
          )
      )?.id
    : undefined
  const selectedHistoryId =
    directHistoryId ??
    entryNavigation({
      word,
      language,
      entry,
      selection,
    }).historyId
  return { display: historyEntry(result, selectedHistoryId), historyId: selectedHistoryId }
}

function activeTransliteration(
  display: EtymologyEntry | undefined,
  result: EtymologyResult | undefined,
  historyId?: string
): string | undefined {
  const fromDisplay = display?.transliteration?.trim()
  if (fromDisplay) return fromDisplay
  if (!historyId || historyId === result?.primaryHistoryId) {
    return result?.transliteration?.trim() || undefined
  }
  return undefined
}

/**
 * Hybrid canonicals: bare /word/{word} is canonical for the primary language,
 * /word/{primary}/{word} points its canonical to /word/{word} (no 308 because
 * primary order can change on retrace), and secondary languages stay self-canonical.
 */
function canonicalWordRoute(
  word: string,
  routeLanguage: LanguageCode | undefined,
  entry: WordEntry | undefined
): { canonicalLanguage: LanguageCode | undefined; canonicalPath: string } {
  const primaryLanguage = resolvePrimaryPublishedLanguage(entry)
  const canonicalLanguage =
    routeLanguage && routeLanguage === primaryLanguage ? undefined : routeLanguage
  return { canonicalLanguage, canonicalPath: wordPagePath(word, canonicalLanguage) }
}

function validIsoDate(value: string | undefined): string | undefined {
  const time = value ? Date.parse(value) : NaN
  return Number.isFinite(time) && time > 0 ? new Date(time).toISOString() : undefined
}

function ogVersion(entry: WordEntry): string {
  const tracedMs = Date.parse(entry.tracedAt)
  const stamp = Number.isFinite(tracedMs) && tracedMs > 0 ? Math.floor(tracedMs / 1000) : 0
  return `${entry.revision}-${stamp}`
}

function titleWord(word: string, transliteration: string | undefined): string {
  return transliteration && isNonLatinWord(word) ? `${word} (${transliteration})` : word
}

function buildHeading(wordLabel: string, routeLanguage: LanguageCode | undefined): string {
  return routeLanguage
    ? `${LANGUAGES[routeLanguage].englishName} etymology of ${wordLabel}`
    : `Etymology of ${wordLabel}`
}

function validHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.toString()
      : undefined
  } catch {
    return undefined
  }
}

function buildWordJsonLd({
  word,
  language,
  canonicalPath,
  heading,
  description,
  display,
  transliteration,
  modifiedTime,
}: {
  word: string
  language: LanguageCode
  canonicalPath: string
  heading: string
  description: string
  display: EtymologyEntry
  transliteration?: string
  modifiedTime?: string
}) {
  const canonicalUrl = `${SITE_ORIGIN}${canonicalPath}`
  const termId = `${canonicalUrl}#term`
  const termName = display.sourceTitle ?? word
  const alternateName = transliteration || undefined
  const citations = [
    ...new Set(
      display.sources
        .filter((source) => source.name !== 'synthesized')
        .map((source) => validHttpUrl(source.url))
        .filter((url): url is string => Boolean(url))
    ),
  ]

  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'DefinedTerm',
        '@id': termId,
        name: termName,
        ...(alternateName ? { alternateName } : {}),
        inLanguage: language,
        description,
        url: canonicalUrl,
        inDefinedTermSet: `${SITE_ORIGIN}/words`,
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE_ORIGIN}/` },
          { '@type': 'ListItem', position: 2, name: 'Words', item: `${SITE_ORIGIN}/words` },
          {
            '@type': 'ListItem',
            position: 3,
            name: LANGUAGES[language].englishName,
            item: `${SITE_ORIGIN}${languageHubPath(language)}`,
          },
          { '@type': 'ListItem', position: 4, name: termName, item: canonicalUrl },
        ],
      },
      {
        '@type': 'WebPage',
        '@id': canonicalUrl,
        url: canonicalUrl,
        name: heading,
        inLanguage: 'en',
        ...(modifiedTime ? { dateModified: modifiedTime } : {}),
        mainEntity: { '@id': termId },
        ...(citations.length ? { citation: citations } : {}),
      },
    ],
  }
}

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: WordPageProps['params']
  searchParams?: WordPageProps['searchParams']
}): Promise<Metadata> {
  const [resolvedParams, rawSearchParams] = await Promise.all([
    params,
    searchParams ?? Promise.resolve(undefined),
  ])
  const { language, word } = resolveRouteSegments(resolvedParams.segments)
  const selection = selectionFromRoute(resolvedParams.segments, rawSearchParams)
  const cached = await loadCachedEntry(word)
  const readFailed = !cached && (await entryReadFailed(word))
  const selectedLanguage = language ?? resolvePrimaryPublishedLanguage(cached?.entry)
  const result = selectedLanguage ? cached?.entry.entries[selectedLanguage] : undefined
  const selected =
    cached && result && selectedLanguage
      ? displayForSelection(word, selectedLanguage, cached.entry, result, selection)
      : undefined
  const display = selected?.display
  const transliteration = activeTransliteration(display, result, selected?.historyId)
  const { canonicalLanguage, canonicalPath } = canonicalWordRoute(word, language, cached?.entry)
  const languageNames = cached?.entry.languages.map((code) => LANGUAGES[code].englishName)
  const heading = buildHeading(titleWord(word, transliteration), language)
  const title = `${heading}${!language && languageNames?.length ? ` — ${languageNames.join(', ')}` : ''} — ${SITE_SHORT_NAME}`
  const beta = isBetaChannel()

  if (!cached || !result || !display) {
    // A transient Redis outage must never tell search engines to drop a known word.
    const robots = beta ? BETA_ROBOTS : readFailed ? undefined : { index: false, follow: true }
    return {
      title: { absolute: title },
      description: `The ${language ? `${LANGUAGES[language].englishName} ` : ''}etymology of “${word}” has not been traced yet. Run a live trace on ${SITE_SHORT_NAME} to follow it back to its roots.`,
      ...(robots ? { robots } : {}),
      alternates: { canonical: canonicalPath },
    }
  }

  const publishable = isPublishableResult(result, cached.entry)
  const robots = beta ? BETA_ROBOTS : publishable ? undefined : { index: false, follow: true }
  const description = buildDescription(display)
  const languageQuery = canonicalLanguage ? `&language=${canonicalLanguage}` : ''
  const ogImage = `/og?word=${encodeURIComponent(word)}${languageQuery}&v=${encodeURIComponent(ogVersion(cached.entry))}`
  const modifiedTime = validIsoDate(cached.entry.tracedAt) ?? validIsoDate(cached.entry.freshnessAt)

  return {
    title: { absolute: title },
    description,
    ...(robots ? { robots } : {}),
    alternates: { canonical: canonicalPath },
    openGraph: {
      title,
      description,
      url: canonicalPath,
      siteName: SITE_SHORT_NAME,
      type: 'article',
      ...(modifiedTime ? { modifiedTime } : {}),
      images: [{ url: ogImage, width: 1200, height: 630, alt: heading }],
    },
    twitter: { card: 'summary_large_image', title, description, images: [ogImage] },
  }
}

// next.config.ts lets Vercel's CDN keep /word/* responses for a day. Tagging
// each response with the word's tag means the revalidateTag(..., { expire: 0 })
// that every entry write already runs also deletes the CDN copy, so a word
// traced live shows its entry on the next load instead of the untraced page.
async function tagWordPage(word: string, lookup: string | undefined) {
  try {
    const tags = [etymologyWordTag(word)]
    if (lookup && lookup !== word) tags.push(etymologyWordTag(lookup))
    await addCacheTag(tags)
  } catch (error) {
    // Outside Vercel there is no CDN to tag; never fail the page over it.
    console.warn('[WordPage] Cache tag skipped:', error)
  }
}

// A page can't change its own response headers, so a miss caused by a failed
// Redis read would otherwise sit on the CDN for a day under the next.config.ts
// header. Once the response has gone out, delete that CDN copy by the word's
// tag; the short wait lets the CDN finish storing the response first.
const CDN_DELETE_DELAY_MS = 2000

function dropCdnCopyAfterResponse(word: string) {
  after(async () => {
    await new Promise((resolve) => setTimeout(resolve, CDN_DELETE_DELAY_MS))
    try {
      await dangerouslyDeleteByTag(etymologyWordTag(word))
    } catch (error) {
      console.warn('[WordPage] CDN delete skipped:', error)
    }
  })
}

export default async function WordPage({ params, searchParams }: WordPageProps) {
  const [resolvedParams, rawSearchParams] = await Promise.all([params, searchParams])
  const { language, word } = resolveRouteSegments(resolvedParams.segments)
  const selection = selectionFromRoute(resolvedParams.segments, rawSearchParams)
  await tagWordPage(word, selection.lookup)
  const [cached, externalGroup] = await Promise.all([
    loadCachedEntry(word),
    selection.lookup && selection.lookup !== word
      ? getLookupGroup(selection.lookup)
      : Promise.resolve(undefined),
  ])
  if (!cached && (await entryReadFailed(word))) dropCdnCopyAfterResponse(word)
  const selectedLanguage = language ?? resolvePrimaryPublishedLanguage(cached?.entry)
  const result = selectedLanguage ? cached?.entry.entries[selectedLanguage] : undefined
  const rawLookupGroup =
    selection.lookup && selection.lookup !== word
      ? externalGroup
      : cached?.entry || isKanaWord(word)
        ? await getLookupGroup(
            selection.lookup ?? word,
            selection.lookup ? undefined : cached?.entry
          )
        : undefined
  const lookupGroup = lookupGroupForWord(word, rawLookupGroup)
  const first = selectedLanguage
    ? entryNavigation({
        word,
        language: selectedLanguage,
        entry: cached?.entry,
        group: lookupGroup,
        selection,
      }).defaultTarget
    : undefined
  if (first) {
    redirect(
      entryPagePath(first.word, first.language, {
        // The destination must consume intent for the original searched spelling.
        lookup: selection.lookup ?? word,
        historyId: first.historyId,
      })
    )
  }

  if (!cached || !result || !selectedLanguage) {
    return (
      <WordTraceExperience
        key={`${language ?? 'auto'}:${word}`}
        word={word}
        language={language}
        initialEntry={cached?.entry}
        stale={cached?.stale}
        selection={selection}
        lookupGroup={lookupGroup}
      />
    )
  }

  const candidates = collectLinkCandidates(result)
  const [publishedMap, reverseRelated] = await Promise.all([
    getPublishedLanguagesBatch(candidates),
    getReverseRelatedWords(word, selectedLanguage),
  ])
  const publishedTargets: PublishedTargets = Object.fromEntries(publishedMap)
  const ownPublishable = getPublishableLanguages(cached.entry)
  if (ownPublishable.length) publishedTargets[canonicalizeWord(cached.entry.word)] = ownPublishable

  const publishable = isPublishableResult(result, cached.entry)
  const { display, historyId } = displayForSelection(
    word,
    selectedLanguage,
    cached.entry,
    result,
    selection
  )
  const transliteration = activeTransliteration(display, result, historyId)
  const { canonicalPath } = canonicalWordRoute(word, language, cached.entry)
  const jsonLd = publishable
    ? buildWordJsonLd({
        word,
        language: selectedLanguage,
        canonicalPath,
        heading: buildHeading(titleWord(word, transliteration), language),
        description: buildDescription(display),
        display,
        transliteration,
        modifiedTime: validIsoDate(cached.entry.tracedAt) ?? validIsoDate(cached.entry.freshnessAt),
      })
    : undefined

  return (
    <>
      <SiteHeader showSearch />
      <main className="mx-auto w-full max-w-3xl px-4 pt-14 sm:px-6 sm:pt-20">
        <EntryView
          entry={cached.entry}
          language={selectedLanguage}
          primaryLanguage={resolvePrimaryPublishedLanguage(cached.entry)}
          stale={cached.stale}
          selection={selection}
          lookupGroup={lookupGroup}
          publishedTargets={publishedTargets}
          reverseRelated={reverseRelated}
          languageSummaries={!language && cached.entry.languages.length > 1}
        />
      </main>
      <SiteFooter />
      {jsonLd && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }}
        />
      )}
    </>
  )
}
