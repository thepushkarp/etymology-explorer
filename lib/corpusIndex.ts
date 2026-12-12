/**
 * Write-time index of published (crawlable) corpus entries.
 *
 * Every successful durable entry write records the entry's publishable
 * languages here, so discovery surfaces (sitemap, /words hubs, random word,
 * related-word links) enumerate the corpus without SCAN ordering or caps and
 * without ever touching research or synthesis code. This module must stay free
 * of lib/research.ts, lib/llm.ts and lib/openrouterResponses.ts imports, and it
 * must not import lib/cache.ts (which imports this module).
 *
 * Redis layout:
 * - `corpus:v1:words`  ZSET  word -> lastmod epoch ms (time the merged entry last changed)
 * - `corpus:v1:meta`   HASH  word -> JSON CorpusMeta
 * - `corpus:v1:rev:{lang}:{ancestor}` SET of `{word}\t{lang}` descendants
 * - `corpus:v1:revsrc:{word}` JSON array of the reverse keys a word contributed,
 *   so re-indexing and withdrawal remove exactly what the word added.
 */
import { randomUUID } from 'node:crypto'
import type { AncestryStage, EtymologyResult, WordEntry } from './types'
import { getRedis } from './redis'
import { WordEntrySchema } from './schemas/etymology'
import {
  isLanguageCode,
  languageFromName,
  SUPPORTED_LANGUAGE_CODES,
  type LanguageCode,
} from './languages'
import { recentSearchPreview } from './recentSearchPreview'
import { historyEntry } from './resultHistories'
import { canonicalizeWord, isValidWord } from './validation'
import { safeError } from './errorUtils'
import { isAffirmativelyAttestedStage } from './wordLinks'

/** Next.js cache tag of the daily published-corpus snapshot (lib/tracedWords.ts). */
export const CORPUS_SNAPSHOT_TAG = 'traced-words'
export const CORPUS_WORDS_KEY = 'corpus:v1:words'
export const CORPUS_META_KEY = 'corpus:v1:meta'
export const CORPUS_REV_PREFIX = 'corpus:v1:rev:'
export const CORPUS_REV_SOURCE_PREFIX = 'corpus:v1:revsrc:'
/** Durable marker set only after a full backfill SCAN completes cleanly. */
export const CORPUS_BACKFILL_MARKER_KEY = 'corpus:v1:backfilled'
/** Short-TTL owner-token lock coordinating concurrent corpus backfills. */
export const CORPUS_BACKFILL_LOCK_KEY = 'corpus:v1:backfill-lock'
const BACKFILL_LOCK_TTL_SECONDS = 120
// Mirrors ENTRY_PREFIX in lib/cache.ts; duplicated to avoid a circular import.
const DURABLE_ENTRY_PREFIX = 'entry:v1:'
const BACKFILL_SCAN_COUNT = 500
const BACKFILL_READ_BATCH = 100
/** Bounds the reverse keys one entry may contribute. */
export const MAX_REVERSE_KEYS_PER_ENTRY = 32
export const DEFAULT_REVERSE_LIMIT = 12
const MIN_PUBLISHABLE_TEXT_CHARS = 12

export interface CorpusEntry {
  word: string
  /** Publishable languages in entry (priority) order. */
  languages: LanguageCode[]
  /** Canonical language of the bare /word/{word} URL. */
  primaryLanguage: LanguageCode
  /** ISO timestamp of the merged entry's last change (tracedAt). */
  lastmod: string
  transliterations?: Partial<Record<LanguageCode, string>>
  summary?: string
}

type CorpusMeta = Omit<CorpusEntry, 'word'>

export interface FeaturedWord {
  word: string
  language: LanguageCode
  /** Canonical language of bare /word/{word}; links qualify when `language !== primaryLanguage`. */
  primaryLanguage?: LanguageCode
  summary?: string
}

type PublicationScope = Pick<WordEntry, 'researchIncomplete' | 'incomplete' | 'failedLanguages'>

/** A trace whose source research was partial stays durable and retraceable but unpublished. */
function isProvisional(entry: PublicationScope | undefined): boolean {
  return !!entry && (entry.researchIncomplete ?? entry.incomplete) === true
}

function hasEtymologyContent(fields: Pick<EtymologyResult, 'lore' | 'roots' | 'ancestryGraph'>) {
  return (
    !!fields.lore?.trim() ||
    !!fields.roots?.length ||
    !!fields.ancestryGraph?.branches?.some((branch) => branch.stages?.length) ||
    !!fields.ancestryGraph?.postMerge?.length
  )
}

/**
 * Narrow publication gate. Excludes only clearly non-publishable results:
 * provisional (partial-research) traces, results without real sources, stub
 * text, and lookup-only shells with no etymological content. Uncertain or
 * unknown-origin accounts, Japanese reading entries, and valid retained
 * histories whose latest sibling or refresh attempt failed remain publishable.
 */
export function isPublishableResult(result: EtymologyResult, entry?: PublicationScope): boolean {
  if (!result || isProvisional(entry)) return false
  if (!result.sources?.some((source) => source && source.name !== 'synthesized')) return false
  const histories = Array.isArray(result.histories) ? result.histories : []
  const texts = new Set(
    [result, ...histories]
      .flatMap((fields) => [fields.definition, fields.lore])
      .map((text) => (typeof text === 'string' ? text.trim() : ''))
      .filter(Boolean)
  )
  const length = [...texts].reduce((total, text) => total + text.length, 0)
  if (length < MIN_PUBLISHABLE_TEXT_CHARS) return false
  return [result, ...histories].some(hasEtymologyContent)
}

/** Publishable languages in the entry's own (priority) order. */
export function getPublishableLanguages(entry: WordEntry): LanguageCode[] {
  if (!entry || typeof entry.word !== 'string' || !isValidWord(entry.word)) return []
  const word = canonicalizeWord(entry.word)
  if (isProvisional(entry)) return []
  return (entry.languages ?? []).filter((language) => {
    const result = entry.entries?.[language]
    return (
      !!result &&
      result.language === language &&
      typeof result.word === 'string' &&
      canonicalizeWord(result.word) === word &&
      isPublishableResult(result, entry)
    )
  })
}

/**
 * Shared canonical primary-language decision for bare `/word/{word}` across
 * the corpus index (sitemap and hubs), word pages (SSR and metadata), and OG
 * cards. Prefers the first publishable language in entry priority order and
 * falls back to `entry.languages[0]` only when no language is publishable.
 */
export function resolvePrimaryPublishedLanguage(
  entry: WordEntry | undefined
): LanguageCode | undefined {
  if (!entry) return undefined
  return getPublishableLanguages(entry)[0] ?? entry.languages?.[0]
}

function lastmodMs(entry: WordEntry): number {
  const parsed = Date.parse(entry.tracedAt)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function buildMeta(entry: WordEntry, languages: LanguageCode[]): CorpusMeta {
  const primaryLanguage = resolvePrimaryPublishedLanguage(entry) ?? languages[0]
  const transliterations: Partial<Record<LanguageCode, string>> = {}
  for (const language of languages) {
    const result = entry.entries[language]!
    const value = (historyEntry(result).transliteration ?? result.transliteration)?.trim()
    if (value) transliterations[language] = value
  }
  const summary = recentSearchPreview({ ...entry, languages: [primaryLanguage] })?.teaser
  return {
    languages,
    primaryLanguage,
    lastmod: new Date(lastmodMs(entry)).toISOString(),
    ...(Object.keys(transliterations).length ? { transliterations } : {}),
    ...(summary ? { summary } : {}),
  }
}

function stagesOf(result: EtymologyResult): AncestryStage[] {
  const graphs = [
    result.ancestryGraph,
    ...(result.histories ?? []).map((history) => history.ancestryGraph),
  ]
  return graphs.flatMap((graph) => [
    ...(graph?.branches ?? []).flatMap((branch) => branch.stages ?? []),
    ...(graph?.postMerge ?? []),
  ])
}

export function reverseKey(language: LanguageCode, ancestor: string): string {
  return `${CORPUS_REV_PREFIX}${language}:${canonicalizeWord(ancestor)}`
}

/** Attested, non-reconstructed stages in a supported language map ancestor -> this word. */
export function reverseRelationships(
  entry: WordEntry,
  languages: LanguageCode[]
): Map<string, Set<string>> {
  const word = canonicalizeWord(entry.word)
  const keys = new Map<string, Set<string>>()
  for (const language of languages) {
    const result = entry.entries[language]
    if (!result) continue
    for (const stage of stagesOf(result)) {
      if (keys.size >= MAX_REVERSE_KEYS_PER_ENTRY) return keys
      if (!isAffirmativelyAttestedStage(stage)) continue
      if (typeof stage.form !== 'string' || typeof stage.stage !== 'string') continue
      const raw = stage.form.trim()
      if (!raw || raw.startsWith('*')) continue
      const stageLanguage = languageFromName(stage.stage)
      if (!stageLanguage) continue
      const form = canonicalizeWord(raw)
      if (!isValidWord(form)) continue
      if (form === word && stageLanguage === language) continue
      const key = reverseKey(stageLanguage, form)
      const members = keys.get(key) ?? new Set<string>()
      members.add(`${word}\t${language}`)
      keys.set(key, members)
    }
  }
  return keys
}

function parseStringArray(value: unknown): string[] {
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      return []
    }
  }
  return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []
}

function membersForWord(word: string): string[] {
  return SUPPORTED_LANGUAGE_CODES.map((language) => `${word}\t${language}`)
}

type Redis = NonNullable<ReturnType<typeof getRedis>>

async function writeIndexedEntry(
  redis: Redis,
  word: string,
  entry: WordEntry,
  languages: LanguageCode[]
): Promise<void> {
  const meta = buildMeta(entry, languages)
  const reverse = reverseRelationships(entry, languages)
  const previous = parseStringArray(await redis.get(`${CORPUS_REV_SOURCE_PREFIX}${word}`))
  const members = membersForWord(word)
  if (typeof redis.pipeline === 'function') {
    const pipeline = redis.pipeline()
    for (const key of previous) pipeline.srem(key, ...members)
    pipeline.zadd(CORPUS_WORDS_KEY, { score: lastmodMs(entry), member: word })
    pipeline.hset(CORPUS_META_KEY, { [word]: JSON.stringify(meta) })
    for (const [key, setMembers] of reverse) {
      const [first, ...rest] = [...setMembers]
      pipeline.sadd(key, first, ...rest)
    }
    if (reverse.size) {
      pipeline.set(`${CORPUS_REV_SOURCE_PREFIX}${word}`, JSON.stringify([...reverse.keys()]))
    } else {
      pipeline.del(`${CORPUS_REV_SOURCE_PREFIX}${word}`)
    }
    await pipeline.exec()
    return
  }
  if (previous.length) {
    await Promise.all(previous.map((key) => redis.srem(key, ...members)))
  }
  await Promise.all([
    redis.zadd(CORPUS_WORDS_KEY, { score: lastmodMs(entry), member: word }),
    redis.hset(CORPUS_META_KEY, { [word]: JSON.stringify(meta) }),
    ...[...reverse].map(([key, setMembers]) => {
      const [first, ...rest] = [...setMembers]
      return redis.sadd(key, first, ...rest)
    }),
    reverse.size
      ? redis.set(`${CORPUS_REV_SOURCE_PREFIX}${word}`, JSON.stringify([...reverse.keys()]))
      : redis.del(`${CORPUS_REV_SOURCE_PREFIX}${word}`),
  ])
}

/** Index or re-index one durable entry; entries with no publishable language are removed. */
export async function recordPublishedEntry(entry: WordEntry): Promise<void> {
  const redis = getRedis()
  if (!redis || !entry || typeof entry.word !== 'string' || !isValidWord(entry.word)) return
  const word = canonicalizeWord(entry.word)
  const languages = getPublishableLanguages(entry)
  if (!languages.length) {
    await removePublishedEntry(word)
    return
  }
  await writeIndexedEntry(redis, word, entry, languages)
}

/** Remove a word and every reverse relationship it contributed. */
export async function removePublishedEntry(word: string): Promise<void> {
  const redis = getRedis()
  if (!redis) return
  const normalized = canonicalizeWord(word)
  const previous = parseStringArray(await redis.get(`${CORPUS_REV_SOURCE_PREFIX}${normalized}`))
  const members = membersForWord(normalized)
  if (typeof redis.pipeline === 'function') {
    const pipeline = redis.pipeline()
    for (const key of previous) pipeline.srem(key, ...members)
    pipeline.zrem(CORPUS_WORDS_KEY, normalized)
    pipeline.hdel(CORPUS_META_KEY, normalized)
    pipeline.del(`${CORPUS_REV_SOURCE_PREFIX}${normalized}`)
    await pipeline.exec()
    return
  }
  if (previous.length) {
    await Promise.all(previous.map((key) => redis.srem(key, ...members)))
  }
  await Promise.all([
    redis.zrem(CORPUS_WORDS_KEY, normalized),
    redis.hdel(CORPUS_META_KEY, normalized),
    redis.del(`${CORPUS_REV_SOURCE_PREFIX}${normalized}`),
  ])
}

function parseMeta(word: string, value: unknown): CorpusEntry | null {
  let raw = value
  if (typeof value === 'string') {
    try {
      raw = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (!raw || typeof raw !== 'object') return null
  const meta = raw as Partial<CorpusMeta>
  const languages = Array.isArray(meta.languages)
    ? SUPPORTED_LANGUAGE_CODES.filter((code) => meta.languages!.includes(code))
    : []
  if (!languages.length || !isLanguageCode(meta.primaryLanguage)) return null
  if (!languages.includes(meta.primaryLanguage)) return null
  const lastmod =
    typeof meta.lastmod === 'string' && Number.isFinite(Date.parse(meta.lastmod))
      ? meta.lastmod
      : new Date(0).toISOString()
  const transliterations: Partial<Record<LanguageCode, string>> = {}
  if (meta.transliterations && typeof meta.transliterations === 'object') {
    for (const [code, text] of Object.entries(meta.transliterations)) {
      if (isLanguageCode(code) && languages.includes(code) && typeof text === 'string' && text)
        transliterations[code] = text
    }
  }
  return {
    word,
    languages: [meta.primaryLanguage, ...languages.filter((code) => code !== meta.primaryLanguage)],
    primaryLanguage: meta.primaryLanguage,
    lastmod,
    ...(Object.keys(transliterations).length ? { transliterations } : {}),
    ...(typeof meta.summary === 'string' && meta.summary ? { summary: meta.summary } : {}),
  }
}

async function readExistingMeta(redis: Redis, word: string): Promise<CorpusEntry | null> {
  const values = await redis.hmget<Record<string, unknown>>(CORPUS_META_KEY, word)
  return values ? parseMeta(word, values[word]) : null
}

/**
 * Rebuild the index from every durable entry (no batch cap) and clear the
 * expiry of entries written under the old one-year TTL. Coordinated with an
 * owner-token lock; the durable completion marker is set only after a full
 * SCAN completes cleanly without errors. Errors propagate.
 */
export async function backfillPublishedCorpus(): Promise<number> {
  const redis = getRedis()
  if (!redis) return 0
  const token = randomUUID()
  const acquired = await redis.set(CORPUS_BACKFILL_LOCK_KEY, token, {
    nx: true,
    ex: BACKFILL_LOCK_TTL_SECONDS,
  })
  if (acquired !== 'OK') return 0
  let indexed = 0
  try {
    if (await redis.exists(CORPUS_BACKFILL_MARKER_KEY)) return 0
    let cursor = '0'
    do {
      const [nextCursor, keys] = await redis.scan(cursor, {
        match: `${DURABLE_ENTRY_PREFIX}*`,
        count: BACKFILL_SCAN_COUNT,
      })
      cursor = String(nextCursor)
      for (let start = 0; start < keys.length; start += BACKFILL_READ_BATCH) {
        const batch = keys.slice(start, start + BACKFILL_READ_BATCH).map(String)
        const values = await redis.mget<unknown[]>(...batch)
        await Promise.all(
          values.map(async (value, index) => {
            if (!value) return
            const durableKey = batch[index]
            const parsed = WordEntrySchema.safeParse(value)
            const word = durableKey.slice(DURABLE_ENTRY_PREFIX.length)
            if (!parsed.success || parsed.data.word !== word) return
            // Entries written before durable entries stopped expiring still carry
            // their one-year TTL; the one-time backfill clears it.
            await redis.persist(durableKey)
            // Re-verify the durable entry still exists (not concurrently withdrawn)
            // and never overwrite a newer live corpus:v1:meta record.
            const liveRaw = await redis.get(durableKey)
            if (!liveRaw) return
            const liveParsed = WordEntrySchema.safeParse(liveRaw)
            if (!liveParsed.success || liveParsed.data.word !== word) return
            const entry = liveParsed.data as WordEntry
            const languages = getPublishableLanguages(entry)
            if (!languages.length) return
            const existingMeta = await readExistingMeta(redis, word)
            if (existingMeta && Date.parse(existingMeta.lastmod) > lastmodMs(entry)) return
            await writeIndexedEntry(redis, word, entry, languages)
            indexed++
          })
        )
      }
    } while (cursor !== '0')
    await redis.set(CORPUS_BACKFILL_MARKER_KEY, 1)
    return indexed
  } finally {
    try {
      if ((await redis.get(CORPUS_BACKFILL_LOCK_KEY)) === token) {
        await redis.del(CORPUS_BACKFILL_LOCK_KEY)
      }
    } catch {
      // Lock auto-expires via TTL — safe to ignore
    }
  }
}

function pairs(value: unknown[]): Array<[string, number]> {
  const result: Array<[string, number]> = []
  for (let index = 0; index + 1 < value.length; index += 2) {
    result.push([String(value[index]), Number(value[index + 1])])
  }
  return result
}

/**
 * The complete published corpus, most recently changed first. Redis errors
 * propagate so callers wrapped in unstable_cache keep their last good snapshot;
 * only an unconfigured Redis (local/CI) yields an empty corpus.
 */
export async function getPublishedCorpus(): Promise<CorpusEntry[]> {
  const redis = getRedis()
  if (!redis) return []
  if (!(await redis.exists(CORPUS_BACKFILL_MARKER_KEY))) {
    await backfillPublishedCorpus()
  }
  const [ranked, meta] = await Promise.all([
    redis.zrange<unknown[]>(CORPUS_WORDS_KEY, 0, -1, { rev: true, withScores: true }),
    redis.hgetall<Record<string, unknown>>(CORPUS_META_KEY),
  ])
  const entries: CorpusEntry[] = []
  const seen = new Set<string>()
  for (const [member] of pairs(ranked ?? [])) {
    const word = canonicalizeWord(member)
    if (seen.has(word) || !isValidWord(word)) continue
    const parsed = parseMeta(word, meta?.[member] ?? meta?.[word])
    if (!parsed) continue
    seen.add(word)
    entries.push(parsed)
  }
  return entries
}

async function readMetaBatch(words: string[]): Promise<Map<string, CorpusEntry>> {
  const result = new Map<string, CorpusEntry>()
  const redis = getRedis()
  const normalized = [
    ...new Set(words.filter((word) => typeof word === 'string').map(canonicalizeWord)),
  ].filter(isValidWord)
  if (!redis || !normalized.length) return result
  const values = await redis.hmget<Record<string, unknown>>(CORPUS_META_KEY, ...normalized)
  if (!values) return result
  for (const word of normalized) {
    const parsed = parseMeta(word, values[word])
    if (parsed) result.set(word, parsed)
  }
  return result
}

/** Published languages per word in one HMGET; fails open to an empty map for link gating. */
export async function getPublishedLanguagesBatch(
  words: string[]
): Promise<Map<string, LanguageCode[]>> {
  try {
    const meta = await readMetaBatch(words)
    return new Map([...meta].map(([word, entry]) => [word, entry.languages]))
  } catch (error) {
    console.error('[Corpus] Published language lookup failed:', safeError(error))
    return new Map()
  }
}

/** Published words whose attested ancestry passes through `word` in `language`. */
export async function getReverseRelatedWords(
  word: string,
  language: LanguageCode,
  limit = DEFAULT_REVERSE_LIMIT
): Promise<Array<{ word: string; language: LanguageCode }>> {
  const redis = getRedis()
  if (!redis || typeof word !== 'string' || !isValidWord(word) || limit <= 0) return []
  const normalized = canonicalizeWord(word)
  try {
    const members = await redis.smembers<unknown[]>(reverseKey(language, normalized))
    const related = new Map<string, { word: string; language: LanguageCode }>()
    for (const member of members ?? []) {
      const [descendant, code] = String(member).split('\t')
      if (!descendant || !isLanguageCode(code) || !isValidWord(descendant)) continue
      const canonical = canonicalizeWord(descendant)
      if (canonical === normalized && code === language) continue
      related.set(`${code}:${canonical}`, { word: canonical, language: code })
    }
    return [...related.values()]
      .sort((a, b) => a.word.localeCompare(b.word) || a.language.localeCompare(b.language))
      .slice(0, limit)
  } catch (error) {
    console.error('[Corpus] Reverse relationship read failed:', safeError(error))
    return []
  }
}

/** Published entries that have a history in `language`. Errors propagate like getPublishedCorpus. */
export async function getPublishedWordsByLanguage(lang: LanguageCode): Promise<CorpusEntry[]> {
  return (await getPublishedCorpus()).filter((entry) => entry.languages.includes(lang))
}

/**
 * Preferred words that are published, then recent published words spread
 * across primary languages. Fails open to whatever was gathered.
 */
export async function getFeaturedPublishedWords(
  preferred: Array<{ word: string; language?: LanguageCode }> = [],
  limit = 6
): Promise<FeaturedWord[]> {
  const featured: FeaturedWord[] = []
  const redis = getRedis()
  if (!redis || limit <= 0) return featured
  const taken = new Set<string>()
  const push = (entry: CorpusEntry, language: LanguageCode) => {
    if (taken.has(entry.word) || featured.length >= limit) return
    taken.add(entry.word)
    featured.push({
      word: entry.word,
      language,
      primaryLanguage: entry.primaryLanguage,
      ...(entry.summary && language === entry.primaryLanguage ? { summary: entry.summary } : {}),
    })
  }
  try {
    if (preferred.length) {
      const meta = await readMetaBatch(preferred.map(({ word }) => word))
      for (const { word, language } of preferred) {
        if (typeof word !== 'string' || !isValidWord(word)) continue
        const entry = meta.get(canonicalizeWord(word))
        if (!entry || (language && !entry.languages.includes(language))) continue
        push(entry, language ?? entry.primaryLanguage)
      }
    }
    if (featured.length >= limit) return featured
    const recent = (
      await redis.zrange<unknown[]>(CORPUS_WORDS_KEY, 0, Math.max(limit * 8, 24) - 1, {
        rev: true,
      })
    )
      .map(String)
      .filter((word) => !taken.has(canonicalizeWord(word)))
    const meta = await readMetaBatch(recent)
    const candidates = recent
      .map((word) => meta.get(canonicalizeWord(word)))
      .filter((entry): entry is CorpusEntry => !!entry)
    // First pass: one word per primary language; second pass: fill by recency.
    const languagesUsed = new Set(featured.map(({ language }) => language))
    for (const entry of candidates) {
      if (languagesUsed.has(entry.primaryLanguage)) continue
      languagesUsed.add(entry.primaryLanguage)
      push(entry, entry.primaryLanguage)
    }
    for (const entry of candidates) push(entry, entry.primaryLanguage)
  } catch (error) {
    console.error('[Corpus] Featured word lookup failed:', safeError(error))
  }
  return featured
}
