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
/** Set of words whose durable mutation has not yet been reflected in the corpus index. */
export const CORPUS_DIRTY_KEY = 'corpus:v1:dirty'
/** Hash of word -> opaque revision UUID written atomically with every durable entry mutation. */
export const CORPUS_DURREV_KEY = 'corpus:v1:durrev'
/** Durable marker set only after a full backfill SCAN completes cleanly. */
export const CORPUS_BACKFILL_MARKER_KEY = 'corpus:v1:backfilled'
/** Short-TTL owner-token lock coordinating concurrent corpus backfills. */
export const CORPUS_BACKFILL_LOCK_KEY = 'corpus:v1:backfill-lock'
const BACKFILL_LOCK_TTL_SECONDS = 120
const BACKFILL_WAIT_ATTEMPTS = 5
const BACKFILL_WAIT_INTERVAL_MS = 200
// Mirrors ENTRY_PREFIX and legacy prefixes in lib/cache.ts; duplicated to avoid a circular import.
const DURABLE_ENTRY_PREFIX = 'entry:v1:'
const LEGACY_ETYMOLOGY_PREFIX = 'etymology:v2.7:'
const LEGACY_BETA_ETYMOLOGY_PREFIX = 'etymology:beta:v9:'
const LEGACY_SCAN_PATTERNS = [
  `${LEGACY_ETYMOLOGY_PREFIX}*`,
  `${LEGACY_BETA_ETYMOLOGY_PREFIX}*`,
] as const
const BACKFILL_SCAN_COUNT = 500
const BACKFILL_READ_BATCH = 100
const BACKFILL_LEGACY_BATCH = 20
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

const RENEW_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
end
return 0
`

const COMPLETE_BACKFILL_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('SET', KEYS[2], '1')
  return 1
end
return 0
`

const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`

const READ_DURABLE_WITH_REV_SCRIPT = `
local durrevKey = KEYS[1]
local out = {}
for i = 2, #KEYS do
  local word = ARGV[i - 1]
  out[#out + 1] = redis.call('GET', KEYS[i]) or false
  out[#out + 1] = redis.call('HGET', durrevKey, word) or false
end
return out
`

const ATOMIC_INDEX_WRITE_SCRIPT = `
local wordsKey = KEYS[1]
local metaKey = KEYS[2]
local revSrcKey = KEYS[3]
local durableKey = KEYS[4]
local dirtyKey = KEYS[5]
local durrevKey = KEYS[6]

local word = ARGV[1]
local score = tonumber(ARGV[2])
local metaJson = ARGV[3]
local requireDurable = ARGV[4] == '1'
local preserveNewer = ARGV[5] == '1'
local expectedRev = ARGV[6]
local allMembers = cjson.decode(ARGV[7])
local reverseEntries = cjson.decode(ARGV[8])
local revKeysJson = ARGV[9]

if requireDurable and redis.call('EXISTS', durableKey) == 0 then
  return 0
end

local currentRev = redis.call('HGET', durrevKey, word)
if expectedRev ~= '' then
  if currentRev ~= expectedRev then
    return 0
  end
elseif requireDurable then
  if currentRev ~= false then
    return 0
  end
end

if preserveNewer and expectedRev == '' then
  local existingScore = redis.call('ZSCORE', wordsKey, word)
  if existingScore and tonumber(existingScore) > score then
    return 0
  end
end

local prevRaw = redis.call('GET', revSrcKey)
if prevRaw then
  local ok, prevKeys = pcall(cjson.decode, prevRaw)
  if ok and type(prevKeys) == 'table' then
    for _, key in ipairs(prevKeys) do
      if type(key) == 'string' and #allMembers > 0 then
        redis.call('SREM', key, unpack(allMembers))
      end
    end
  end
end

redis.call('ZADD', wordsKey, score, word)
redis.call('HSET', metaKey, word, metaJson)

if #reverseEntries > 0 then
  for _, pair in ipairs(reverseEntries) do
    local revKey = pair[1]
    local revMembers = pair[2]
    if type(revKey) == 'string' and type(revMembers) == 'table' and #revMembers > 0 then
      redis.call('SADD', revKey, unpack(revMembers))
    end
  end
  redis.call('SET', revSrcKey, revKeysJson)
else
  redis.call('DEL', revSrcKey)
end

redis.call('SREM', dirtyKey, word)
return 1
`

const ATOMIC_INDEX_REMOVE_SCRIPT = `
local wordsKey = KEYS[1]
local metaKey = KEYS[2]
local revSrcKey = KEYS[3]
local dirtyKey = KEYS[4]
local durableKey = KEYS[5]
local durrevKey = KEYS[6]

local word = ARGV[1]
local allMembers = cjson.decode(ARGV[2])
local requireAbsent = ARGV[3] == '1'
local expectedRev = ARGV[4]
local requireUnrevisioned = ARGV[5] == '1'

if requireAbsent and redis.call('EXISTS', durableKey) == 1 then
  return 0
end

local currentRev = redis.call('HGET', durrevKey, word)
if expectedRev ~= '' then
  if currentRev ~= expectedRev then
    return 0
  end
elseif requireUnrevisioned then
  if currentRev ~= false then
    return 0
  end
end

local prevRaw = redis.call('GET', revSrcKey)
if prevRaw then
  local ok, prevKeys = pcall(cjson.decode, prevRaw)
  if ok and type(prevKeys) == 'table' then
    for _, key in ipairs(prevKeys) do
      if type(key) == 'string' and #allMembers > 0 then
        redis.call('SREM', key, unpack(allMembers))
      end
    end
  end
end

redis.call('ZREM', wordsKey, word)
redis.call('HDEL', metaKey, word)
redis.call('DEL', revSrcKey)
redis.call('SREM', dirtyKey, word)
return 1
`

export interface IndexWriteOptions {
  /** Abort atomically if `entry:v1:{word}` no longer exists (e.g. concurrent withdrawal). */
  requireDurable?: boolean
  /** Abort atomically if `corpus:v1:words` already holds a strictly newer score. */
  preserveNewer?: boolean
  /** Require `corpus:v1:durrev[word]` to match this exact durable revision UUID before mutating or clearing dirty. */
  expectedRev?: string
}

export interface IndexRemoveOptions {
  /** Abort atomically if `entry:v1:{word}` exists (e.g. newly republished before delayed withdrawal). */
  requireAbsent?: boolean
  /** Require `corpus:v1:durrev[word]` to match this exact durable revision UUID before removing. */
  expectedRev?: string
  /** Require `corpus:v1:durrev[word]` to be absent (for pre-durrev legacy entries). */
  requireUnrevisioned?: boolean
}

function parseJsonIfString(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

async function readDurableBatchWithRev(
  redis: Redis,
  words: string[]
): Promise<Array<{ word: string; raw: unknown; rev: string }>> {
  if (!words.length) return []
  const keys = words.map((word) => `${DURABLE_ENTRY_PREFIX}${word}`)
  if (typeof redis.eval === 'function') {
    const rawPairs = (await redis.eval(
      READ_DURABLE_WITH_REV_SCRIPT,
      [CORPUS_DURREV_KEY, ...keys],
      words
    )) as unknown[]
    return words.map((word, index) => {
      const raw = parseJsonIfString(rawPairs?.[index * 2] ?? null)
      const revVal = rawPairs?.[index * 2 + 1]
      const rev = typeof revVal === 'string' && revVal.length ? revVal : ''
      return { word, raw, rev }
    })
  }
  const [values, revMap] = await Promise.all([
    redis.mget<unknown[]>(...keys),
    redis.hmget<Record<string, unknown>>(CORPUS_DURREV_KEY, ...words),
  ])
  return words.map((word, index) => {
    const revVal = revMap?.[word]
    const rev = typeof revVal === 'string' && revVal.length ? revVal : ''
    return { word, raw: values[index] ?? null, rev }
  })
}

async function writeIndexedEntry(
  redis: Redis,
  word: string,
  entry: WordEntry,
  languages: LanguageCode[],
  options: IndexWriteOptions = {}
): Promise<boolean> {
  const meta = buildMeta(entry, languages)
  const reverse = reverseRelationships(entry, languages)
  const score = lastmodMs(entry)
  const members = membersForWord(word)
  const durableKey = `${DURABLE_ENTRY_PREFIX}${word}`
  if (typeof redis.eval === 'function') {
    const written = await redis.eval(
      ATOMIC_INDEX_WRITE_SCRIPT,
      [
        CORPUS_WORDS_KEY,
        CORPUS_META_KEY,
        `${CORPUS_REV_SOURCE_PREFIX}${word}`,
        durableKey,
        CORPUS_DIRTY_KEY,
        CORPUS_DURREV_KEY,
      ],
      [
        word,
        String(score),
        JSON.stringify(meta),
        options.requireDurable ? '1' : '0',
        options.preserveNewer ? '1' : '0',
        options.expectedRev ?? '',
        JSON.stringify(members),
        JSON.stringify([...reverse].map(([key, setMembers]) => [key, [...setMembers]])),
        JSON.stringify([...reverse.keys()]),
      ]
    )
    return Number(written) === 1
  }
  const previous = parseStringArray(await redis.get(`${CORPUS_REV_SOURCE_PREFIX}${word}`))
  if (typeof redis.pipeline === 'function') {
    const pipeline = redis.pipeline()
    for (const key of previous) pipeline.srem(key, ...members)
    pipeline.zadd(CORPUS_WORDS_KEY, { score, member: word })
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
    return true
  }
  if (previous.length) {
    await Promise.all(previous.map((key) => redis.srem(key, ...members)))
  }
  await Promise.all([
    redis.zadd(CORPUS_WORDS_KEY, { score, member: word }),
    redis.hset(CORPUS_META_KEY, { [word]: JSON.stringify(meta) }),
    ...[...reverse].map(([key, setMembers]) => {
      const [first, ...rest] = [...setMembers]
      return redis.sadd(key, first, ...rest)
    }),
    reverse.size
      ? redis.set(`${CORPUS_REV_SOURCE_PREFIX}${word}`, JSON.stringify([...reverse.keys()]))
      : redis.del(`${CORPUS_REV_SOURCE_PREFIX}${word}`),
  ])
  return true
}

/** Record a word whose live index write/removal failed so the next corpus read reconciles it. */
export async function markCorpusWordDirty(word: string): Promise<void> {
  const redis = getRedis()
  if (!redis || typeof word !== 'string' || !isValidWord(word)) return
  await redis.sadd(CORPUS_DIRTY_KEY, canonicalizeWord(word))
}

/** Index or re-index one durable entry; entries with no publishable language are removed. */
export async function recordPublishedEntry(
  entry: WordEntry,
  options?: IndexWriteOptions
): Promise<void> {
  const redis = getRedis()
  if (!redis || !entry || typeof entry.word !== 'string' || !isValidWord(entry.word)) return
  const word = canonicalizeWord(entry.word)
  const languages = getPublishableLanguages(entry)
  if (!languages.length) {
    await removePublishedEntry(word, {
      ...(options?.expectedRev ? { expectedRev: options.expectedRev } : {}),
      ...(options?.requireDurable && !options?.expectedRev ? { requireUnrevisioned: true } : {}),
    })
    return
  }
  await writeIndexedEntry(redis, word, entry, languages, options)
}

/** Remove a word and every reverse relationship it contributed atomically. */
export async function removePublishedEntry(
  word: string,
  options?: IndexRemoveOptions
): Promise<void> {
  const redis = getRedis()
  if (!redis) return
  const normalized = canonicalizeWord(word)
  const members = membersForWord(normalized)
  const durableKey = `${DURABLE_ENTRY_PREFIX}${normalized}`
  if (typeof redis.eval === 'function') {
    await redis.eval(
      ATOMIC_INDEX_REMOVE_SCRIPT,
      [
        CORPUS_WORDS_KEY,
        CORPUS_META_KEY,
        `${CORPUS_REV_SOURCE_PREFIX}${normalized}`,
        CORPUS_DIRTY_KEY,
        durableKey,
        CORPUS_DURREV_KEY,
      ],
      [
        normalized,
        JSON.stringify(members),
        options?.requireAbsent ? '1' : '0',
        options?.expectedRev ?? '',
        options?.requireUnrevisioned ? '1' : '0',
      ]
    )
    return
  }
  const previous = parseStringArray(await redis.get(`${CORPUS_REV_SOURCE_PREFIX}${normalized}`))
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

async function renewBackfillLock(redis: Redis, token: string): Promise<boolean> {
  if (typeof redis.eval === 'function') {
    const renewed = await redis.eval(
      RENEW_LOCK_SCRIPT,
      [CORPUS_BACKFILL_LOCK_KEY],
      [token, BACKFILL_LOCK_TTL_SECONDS]
    )
    return Number(renewed) === 1
  }
  if ((await redis.get(CORPUS_BACKFILL_LOCK_KEY)) !== token) return false
  if (typeof redis.expire === 'function') {
    await redis.expire(CORPUS_BACKFILL_LOCK_KEY, BACKFILL_LOCK_TTL_SECONDS)
  }
  return true
}

async function completeBackfillIfLockHeld(redis: Redis, token: string): Promise<boolean> {
  if (typeof redis.eval === 'function') {
    const completed = await redis.eval(
      COMPLETE_BACKFILL_SCRIPT,
      [CORPUS_BACKFILL_LOCK_KEY, CORPUS_BACKFILL_MARKER_KEY],
      [token]
    )
    return Number(completed) === 1
  }
  if ((await redis.get(CORPUS_BACKFILL_LOCK_KEY)) !== token) return false
  await redis.set(CORPUS_BACKFILL_MARKER_KEY, 1)
  return true
}

async function releaseBackfillLock(redis: Redis, token: string): Promise<void> {
  try {
    if (typeof redis.eval === 'function') {
      await redis.eval(RELEASE_LOCK_SCRIPT, [CORPUS_BACKFILL_LOCK_KEY], [token])
      return
    }
    if ((await redis.get(CORPUS_BACKFILL_LOCK_KEY)) === token) {
      await redis.del(CORPUS_BACKFILL_LOCK_KEY)
    }
  } catch {
    // Lock auto-expires via TTL — safe to ignore
  }
}

function wordFromLegacyCacheKey(key: string): string | null {
  if (key.startsWith(LEGACY_ETYMOLOGY_PREFIX)) {
    const word = key.slice(LEGACY_ETYMOLOGY_PREFIX.length)
    return isValidWord(word) ? canonicalizeWord(word) : null
  }
  if (!key.startsWith(LEGACY_BETA_ETYMOLOGY_PREFIX)) return null
  const suffix = key.slice(LEGACY_BETA_ETYMOLOGY_PREFIX.length)
  const separator = suffix.indexOf(':')
  if (separator <= 0) return null
  const language = suffix.slice(0, separator)
  if (!SUPPORTED_LANGUAGE_CODES.some((code) => code !== 'en' && code === language)) return null
  const word = suffix.slice(separator + 1)
  return isValidWord(word) ? canonicalizeWord(word) : null
}

export interface BackfillOptions {
  /** Cache-only migration callback for legacy-only keys (`etymology:v2.7:*`, `etymology:beta:v9:*`). */
  migrateLegacyWord?: (word: string) => Promise<void>
}

/**
 * Rebuild the index from every durable entry (no batch cap), migrate any
 * remaining legacy-only entries (`etymology:v2.7:*`, `etymology:beta:v9:*`),
 * and clear the expiry of entries written under the old one-year TTL.
 * Coordinated with an atomic owner-token lease renewed on every SCAN step and
 * legacy migration batch; the durable completion marker is set atomically only
 * if the lock is still held after all scans and migrations complete cleanly
 * without errors. Errors propagate.
 */
export async function backfillPublishedCorpus(options?: BackfillOptions): Promise<number> {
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
    const seenDurableWords = new Set<string>()
    let cursor = '0'
    do {
      if (!(await renewBackfillLock(redis, token))) {
        throw new Error('Corpus backfill lock lost')
      }
      const [nextCursor, keys] = await redis.scan(cursor, {
        match: `${DURABLE_ENTRY_PREFIX}*`,
        count: BACKFILL_SCAN_COUNT,
      })
      cursor = String(nextCursor)
      for (let start = 0; start < keys.length; start += BACKFILL_READ_BATCH) {
        const batchKeys = keys.slice(start, start + BACKFILL_READ_BATCH).map(String)
        const batchWords = batchKeys.map((key) => key.slice(DURABLE_ENTRY_PREFIX.length))
        const snapshots = await readDurableBatchWithRev(redis, batchWords)
        await Promise.all(
          snapshots.map(async ({ word, raw, rev }, index) => {
            if (!raw) return
            const durableKey = batchKeys[index]
            const parsed = WordEntrySchema.safeParse(raw)
            if (!parsed.success || parsed.data.word !== word) return
            seenDurableWords.add(canonicalizeWord(word))
            // Entries written before durable entries stopped expiring still carry
            // their one-year TTL; the one-time backfill clears it.
            await redis.persist(durableKey)
            const entry = parsed.data as WordEntry
            const languages = getPublishableLanguages(entry)
            if (!languages.length) return
            const wrote = await writeIndexedEntry(redis, word, entry, languages, {
              requireDurable: true,
              preserveNewer: true,
              ...(rev ? { expectedRev: rev } : {}),
            })
            if (wrote) indexed++
          })
        )
      }
    } while (cursor !== '0')

    // Discover legacy-only entries so they are migrated into durable entries
    // and indexed before the one-time completion marker is permanently set.
    const legacyWords = new Set<string>()
    for (const pattern of LEGACY_SCAN_PATTERNS) {
      let legacyCursor = '0'
      do {
        if (!(await renewBackfillLock(redis, token))) {
          throw new Error('Corpus backfill lock lost')
        }
        const [nextCursor, keys] = await redis.scan(legacyCursor, {
          match: pattern,
          count: BACKFILL_SCAN_COUNT,
        })
        legacyCursor = String(nextCursor)
        for (const key of keys) {
          const word = wordFromLegacyCacheKey(String(key))
          if (word && !seenDurableWords.has(word)) legacyWords.add(word)
        }
      } while (legacyCursor !== '0')
    }

    if (legacyWords.size > 0) {
      if (!options?.migrateLegacyWord) {
        throw new Error('Legacy corpus entries require migrateLegacyWord during backfill')
      }
      const pending = [...legacyWords]
      for (let start = 0; start < pending.length; start += BACKFILL_LEGACY_BATCH) {
        if (!(await renewBackfillLock(redis, token))) {
          throw new Error('Corpus backfill lock lost')
        }
        const batch = pending.slice(start, start + BACKFILL_LEGACY_BATCH)
        await Promise.all(batch.map((word) => options.migrateLegacyWord!(word)))
        indexed += batch.length
      }
    }

    if (!(await completeBackfillIfLockHeld(redis, token))) {
      throw new Error('Corpus backfill lock lost')
    }
    return indexed
  } finally {
    await releaseBackfillLock(redis, token)
  }
}

/**
 * Upstash's automatic JSON deserialization turns scalar Redis members such as
 * "true", "false", or "null" into JS booleans or null. Convert scalar members
 * back to their original string form while ignoring non-scalar values.
 */
function redisMemberToString(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'boolean' || typeof value === 'number' || value === null) {
    return String(value)
  }
  return null
}

async function reconcileDirtyCorpusWords(redis: Redis): Promise<void> {
  const dirtyRaw = await redis.smembers<unknown[]>(CORPUS_DIRTY_KEY)
  if (!dirtyRaw?.length) return
  const dirtyWords = [
    ...new Set(
      dirtyRaw
        .map(redisMemberToString)
        .filter((item): item is string => item !== null)
        .map(canonicalizeWord)
        .filter(isValidWord)
    ),
  ]
  if (!dirtyWords.length) return
  for (let start = 0; start < dirtyWords.length; start += BACKFILL_READ_BATCH) {
    const batch = dirtyWords.slice(start, start + BACKFILL_READ_BATCH)
    const snapshots = await readDurableBatchWithRev(redis, batch)
    await Promise.all(
      snapshots.map(async ({ word, raw, rev }) => {
        if (!raw) {
          await removePublishedEntry(word, { requireAbsent: true })
          return
        }
        const parsed = WordEntrySchema.safeParse(raw)
        if (!parsed.success || parsed.data.word !== word) {
          await removePublishedEntry(word, {
            ...(rev ? { expectedRev: rev } : { requireUnrevisioned: true }),
          })
          return
        }
        const entry = parsed.data as WordEntry
        const languages = getPublishableLanguages(entry)
        if (!languages.length) {
          await removePublishedEntry(word, {
            ...(rev ? { expectedRev: rev } : { requireUnrevisioned: true }),
          })
          return
        }
        await writeIndexedEntry(redis, word, entry, languages, {
          requireDurable: true,
          preserveNewer: true,
          ...(rev ? { expectedRev: rev } : {}),
        })
      })
    )
  }
}

function pairs(value: unknown[]): Array<[string, number]> {
  const result: Array<[string, number]> = []
  for (let index = 0; index + 1 < value.length; index += 2) {
    const member = redisMemberToString(value[index])
    if (member !== null) result.push([member, Number(value[index + 1])])
  }
  return result
}

/**
 * The complete published corpus, most recently changed first. Redis errors
 * and in-progress backfills propagate so callers wrapped in unstable_cache
 * keep their last good snapshot instead of caching an incomplete corpus; only
 * an unconfigured Redis (local/CI) yields an empty corpus.
 */
export async function getPublishedCorpus(options?: {
  waitAttempts?: number
  waitIntervalMs?: number
  migrateLegacyWord?: (word: string) => Promise<void>
}): Promise<CorpusEntry[]> {
  const redis = getRedis()
  if (!redis) return []
  if (!(await redis.exists(CORPUS_BACKFILL_MARKER_KEY))) {
    await backfillPublishedCorpus({ migrateLegacyWord: options?.migrateLegacyWord })
    if (!(await redis.exists(CORPUS_BACKFILL_MARKER_KEY))) {
      const waitAttempts = options?.waitAttempts ?? BACKFILL_WAIT_ATTEMPTS
      const waitIntervalMs = options?.waitIntervalMs ?? BACKFILL_WAIT_INTERVAL_MS
      let completed = false
      for (let attempt = 0; attempt < waitAttempts; attempt++) {
        if (waitIntervalMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, waitIntervalMs))
        }
        if (await redis.exists(CORPUS_BACKFILL_MARKER_KEY)) {
          completed = true
          break
        }
      }
      if (!completed) {
        throw new Error('Corpus backfill in progress')
      }
    }
  }
  await reconcileDirtyCorpusWords(redis)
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
export async function getPublishedWordsByLanguage(
  lang: LanguageCode,
  options?: BackfillOptions
): Promise<CorpusEntry[]> {
  return (await getPublishedCorpus(options)).filter((entry) => entry.languages.includes(lang))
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
      .map(redisMemberToString)
      .filter((word): word is string => word !== null && !taken.has(canonicalizeWord(word)))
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
