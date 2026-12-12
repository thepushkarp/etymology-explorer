import { createHash, randomUUID } from 'node:crypto'
import { revalidateTag } from 'next/cache'
import { after } from 'next/server'
import type { EntrySpelling, EtymologyResult, ScriptTarget, WordEntry } from './types'
import { EtymologyResultSchema, WordEntrySchema } from './schemas/etymology'
import { CONFIG } from './config'
import { getRedis } from './redis'
import { safeError } from './errorUtils'
import { emitSecurityEvent } from './telemetry'
import type { LanguageCode } from './languages'
import {
  candidateLanguages,
  isLanguageCode,
  lexemeKey,
  SUPPORTED_LANGUAGE_CODES,
} from './languages'
import { canonicalizeWord } from './orthography'
import { normalizeScriptTargets } from './scriptTargets'
import { isValidWord } from './validation'
import { pronunciationKey } from './pronunciation'
import {
  CORPUS_DIRTY_KEY,
  CORPUS_DURREV_KEY,
  CORPUS_SNAPSHOT_TAG,
  markCorpusWordDirty,
  recordPublishedEntry,
  removePublishedEntry,
} from './corpusIndex'

/** Apply ±jitter to non-corpus TTLs to prevent synchronized cache stampedes. */
function jitterTTL(ttl: number): number {
  return Math.round(ttl * (1 + (Math.random() * 2 - 1) * CONFIG.cache.ttlJitterPercent))
}

export const ENTRY_PREFIX = 'entry:v1:'
export const ENTRY_SCAN_PATTERN = `${ENTRY_PREFIX}*`
/** Persistent tombstone written atomically on withdrawal and cleared atomically only by an explicit live cacheEntry(). */
export const WITHDRAWN_TOMBSTONE_PREFIX = 'entry:withdrawn:v1:'

// Atomically write a durable entry, clear any withdrawal tombstone, advance the
// durable revision token, and mark the word dirty for index reconciliation.
const WRITE_DURABLE_ENTRY_SCRIPT = `
redis.call('SET', KEYS[1], ARGV[1])
redis.call('DEL', KEYS[2])
redis.call('HSET', KEYS[3], ARGV[2], ARGV[3])
redis.call('SADD', KEYS[4], ARGV[2])
return 1
`

// Atomically persist a withdrawal tombstone, delete durable + legacy keys,
// clear the durable revision token, and mark the word dirty for index removal.
const WITHDRAW_DURABLE_ENTRY_SCRIPT = `
redis.call('SET', KEYS[1], '1')
for i = 4, #KEYS do
  redis.call('DEL', KEYS[i])
end
redis.call('HDEL', KEYS[2], ARGV[1])
redis.call('SADD', KEYS[3], ARGV[1])
return 1
`

// Atomically persist a legacy migration only when neither a durable entry nor
// a withdrawal tombstone exists, recording its durable revision and dirty mark.
const MIGRATE_LEGACY_ENTRY_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 or redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
redis.call('SET', KEYS[1], ARGV[1])
redis.call('HSET', KEYS[3], ARGV[2], ARGV[3])
redis.call('SADD', KEYS[4], ARGV[2])
return 1
`
// Legacy prefixes remain readable until their original TTLs have elapsed.
export const LEGACY_ETYMOLOGY_PREFIX = 'etymology:v2.7:'
export const LEGACY_BETA_ETYMOLOGY_PREFIX = 'etymology:beta:v9:'
export const LEGACY_SCAN_PATTERNS = [
  `${LEGACY_ETYMOLOGY_PREFIX}*`,
  `${LEGACY_BETA_ETYMOLOGY_PREFIX}*`,
] as const
const AUDIO_TTL = CONFIG.audioCacheTTL
const SPELLING_ALIAS_PREFIX = 'entry-alias:v1:'
export const MAX_SPELLING_REDIRECTS = 3

export interface SpellingProof extends EntrySpelling {
  targetWord: string
  terminal: { word: string; sourceUrl: string; revisionId?: number | string; verifiedAt: string }
}

function freshSpelling(spelling: EntrySpelling): boolean {
  const age = Date.now() - Date.parse(spelling.verifiedAt)
  return age >= 0 && age <= CONFIG.sourceCacheTTL * 1000
}

function validProof(value: unknown): value is SpellingProof {
  if (!value || typeof value !== 'object') return false
  const proof = value as SpellingProof
  if (
    !isLanguageCode(proof.language) ||
    !['spelling', 'misspelling', 'romanization'].includes(proof.kind) ||
    (proof.kind === 'romanization' && !proof.readingEvidence?.trim()) ||
    typeof proof.word !== 'string' ||
    typeof proof.targetWord !== 'string' ||
    ![proof.word, proof.targetWord].every(
      (word) =>
        isValidWord(word) &&
        canonicalizeWord(word) === word &&
        (candidateLanguages(word).includes(proof.language) ||
          (word === proof.word &&
            proof.kind === 'romanization' &&
            proof.language === 'ja' &&
            /^[\p{Script=Latin}\p{M}'’ -]+$/u.test(word)))
    ) ||
    typeof proof.verifiedAt !== 'string' ||
    !freshSpelling(proof) ||
    !proof.terminal ||
    typeof proof.terminal.verifiedAt !== 'string' ||
    !freshSpelling({ ...proof, verifiedAt: proof.terminal.verifiedAt }) ||
    typeof proof.terminal.word !== 'string' ||
    !isValidWord(proof.terminal.word) ||
    canonicalizeWord(proof.terminal.word) !== proof.terminal.word ||
    (proof.revisionId !== undefined && !['string', 'number'].includes(typeof proof.revisionId))
  )
    return false
  try {
    const url = new URL(proof.sourceUrl)
    const terminal = new URL(proof.terminal.sourceUrl)
    return [url, terminal].every(
      (url) => url.protocol === 'https:' && !url.username && !url.password
    )
  } catch {
    return false
  }
}

function proofChain(
  word: string,
  target: string,
  proofs: SpellingProof[],
  language: LanguageCode
): SpellingProof[] | null {
  const chain: SpellingProof[] = []
  const seen = new Set<string>()
  while (word !== target) {
    if (seen.has(word) || chain.length >= MAX_SPELLING_REDIRECTS) return null
    seen.add(word)
    const matches = proofs.filter(
      (proof) =>
        proof.language === language &&
        proof.word === word &&
        validProof(proof) &&
        proof.terminal.word === target
    )
    if (matches.length !== 1) return null
    chain.push(matches[0])
    word = matches[0].targetWord
  }
  return chain.length ? chain : null
}

export function spellingMetadata(chain: SpellingProof[]): EntrySpelling {
  const first = chain[0]
  return {
    word: first.word,
    language: first.language,
    kind:
      first.kind === 'romanization'
        ? 'romanization'
        : chain.some((proof) => proof.kind === 'misspelling')
          ? 'misspelling'
          : 'spelling',
    ...(first.readingEvidence ? { readingEvidence: first.readingEvidence } : {}),
    sourceUrl: first.sourceUrl,
    ...(first.revisionId !== undefined ? { revisionId: first.revisionId } : {}),
    verifiedAt: new Date(
      Math.min(
        ...chain.flatMap((proof) => [
          Date.parse(proof.verifiedAt),
          Date.parse(proof.terminal.verifiedAt),
        ])
      )
    ).toISOString(),
  }
}

function sameSpellingProof(left: EntrySpelling, right: EntrySpelling): boolean {
  return (
    left.word === right.word &&
    left.language === right.language &&
    left.kind === right.kind &&
    left.readingEvidence === right.readingEvidence &&
    left.sourceUrl === right.sourceUrl &&
    left.revisionId === right.revisionId &&
    left.verifiedAt === right.verifiedAt
  )
}

export function mergeEntrySpellings(entry: WordEntry, incoming: EntrySpelling[]): WordEntry {
  const spellings = new Map<string, EntrySpelling>()
  for (const spelling of [...(entry.spellings ?? []), ...incoming]) {
    if (
      spelling.word !== entry.word &&
      isSpellingEntry(entry, spelling.language) &&
      freshSpelling(spelling)
    ) {
      spellings.set(`${spelling.language}:${spelling.word}`, spelling)
    }
  }
  const otherScripts = normalizeScriptTargets(entry.otherScripts).filter(
    (target) => !spellings.has(`${target.language}:${target.word}`)
  )
  return {
    ...entry,
    spellings: [...spellings.values()],
    ...(entry.otherScripts ? { otherScripts } : {}),
  }
}

export function hasEntrySpellings(entry: WordEntry, spellings: EntrySpelling[]): boolean {
  return spellings.every((spelling) =>
    entry.spellings?.some((stored) => sameSpellingProof(stored, spelling))
  )
}

export function isSpellingEntry(entry: WordEntry, language: LanguageCode): boolean {
  const histories = entry.entries[language]?.histories
  return (
    histories?.length === 1 && histories[0].entryKind !== 'form' && !!histories[0].definition.trim()
  )
}

interface StoredAliasPointer {
  word?: unknown
  revision?: unknown
  proofs?: unknown
}

export async function getCachedSpellingEntry(
  word: string,
  hint?: LanguageCode
): Promise<{ word: string; language: LanguageCode; entry: WordEntry; stale: boolean } | null> {
  const candidates = candidateLanguages(word)
  const language = hint ?? (candidates.length === 1 ? candidates[0] : undefined)
  if (!language || (!candidates.includes(language) && language !== 'ja')) return null
  const redis = getRedis()
  if (!redis) return null
  const normalized = canonicalizeWord(word)
  try {
    const raw = await redis.get<StoredAliasPointer>(
      `${SPELLING_ALIAS_PREFIX}${lexemeKey(language, normalized)}`
    )
    if (
      !raw ||
      ![1, 2].includes(raw.revision as number) ||
      typeof raw.word !== 'string' ||
      !Array.isArray(raw.proofs) ||
      raw.proofs.length > MAX_SPELLING_REDIRECTS ||
      !raw.proofs.every(validProof)
    )
      return null
    const chain = proofChain(normalized, raw.word, raw.proofs, language)
    if (!chain) return null
    // Older romanization pointers did not distinguish model-only discovery
    // from source-defined uniqueness. Durable entry contents remain readable.
    if (raw.revision === 1 && chain.some((proof) => proof.kind === 'romanization')) return null

    const targetKey = `${ENTRY_PREFIX}${canonicalizeWord(raw.word)}`
    const forwardKey = `${SPELLING_ALIAS_PREFIX}${lexemeKey(language, raw.word)}`
    const originalKey = !hint ? `${ENTRY_PREFIX}${normalized}` : null

    let originalRaw: unknown = null
    let targetRaw: unknown = null
    let forward: { word?: unknown } | null = null

    if (typeof redis.mget === 'function') {
      const keys = originalKey ? [originalKey, targetKey, forwardKey] : [targetKey, forwardKey]
      const values = await redis.mget<unknown[]>(...keys)
      if (originalKey) {
        originalRaw = values[0]
        targetRaw = values[1]
        forward = (values[2] as { word?: unknown } | null) ?? null
      } else {
        targetRaw = values[0]
        forward = (values[1] as { word?: unknown } | null) ?? null
      }
    } else {
      const [orig, targ, fwd] = await Promise.all([
        originalKey ? redis.get(originalKey) : Promise.resolve(null),
        redis.get(targetKey),
        redis.get<{ word?: unknown }>(forwardKey),
      ])
      originalRaw = orig
      targetRaw = targ
      forward = fwd
    }

    if (forward && typeof forward.word === 'string' && forward.word !== raw.word) return null

    if (!hint) {
      if (originalRaw) {
        const parsedOriginal = WordEntrySchema.safeParse(originalRaw)
        if (
          parsedOriginal.success &&
          parsedOriginal.data.word === normalized &&
          parsedOriginal.data.languages.some((code) => code !== language)
        ) {
          return null
        }
      } else {
        const original = await getCachedEntry(normalized)
        if (original?.entry.languages.some((code) => code !== language)) return null
      }
    }

    if (!targetRaw || typeof targetRaw !== 'object') return null
    const expectedSpelling = spellingMetadata(chain)

    const parsedTarget = WordEntrySchema.safeParse(targetRaw)
    if (!parsedTarget.success || parsedTarget.data.word !== canonicalizeWord(raw.word)) return null
    const targetEntry = parsedTarget.data as WordEntry
    if (targetEntry.spellings) targetEntry.spellings = targetEntry.spellings.filter(freshSpelling)
    if (
      !isSpellingEntry(targetEntry, language) ||
      !hasEntrySpellings(targetEntry, [expectedSpelling])
    )
      return null
    return { word: raw.word, language, entry: targetEntry, stale: entryIsStale(targetEntry) }
  } catch (error) {
    console.error('[Cache] Spelling alias read failed:', safeError(error))
    return null
  }
}

export async function publishSpellingAliases(
  entry: WordEntry,
  proofs: SpellingProof[]
): Promise<void> {
  const redis = getRedis()
  if (!redis) return
  const writes: Array<{ word: string; key: string; value: object; ttl: number }> = []
  for (const { word, language } of entry.spellings ?? []) {
    if (!isSpellingEntry(entry, language)) continue
    const chain = proofChain(word, entry.word, proofs, language)
    if (!chain || !hasEntrySpellings(entry, [spellingMetadata(chain)])) continue
    const ttl = Math.floor(
      (CONFIG.sourceCacheTTL * 1000 -
        (Date.now() - Date.parse(spellingMetadata(chain).verifiedAt))) /
        1000
    )
    if (ttl <= 0) continue
    writes.push({
      word,
      key: `${SPELLING_ALIAS_PREFIX}${lexemeKey(language, word)}`,
      value: { word: entry.word, revision: 2, proofs: chain },
      ttl,
    })
  }
  const published: string[] = []
  await Promise.all(
    writes.map(async (item) => {
      try {
        await redis.set(item.key, item.value, { ex: item.ttl })
        published.push(item.word)
      } catch (error) {
        console.error('[Cache] Spelling alias write failed:', safeError(error))
      }
    })
  )
  if (published.length) {
    try {
      after(() => {
        for (const word of published) revalidateTag(etymologyWordTag(word), { expire: 0 })
      })
    } catch (error) {
      console.warn('[Cache] Spelling page revalidation skipped:', safeError(error))
    }
  }
}

// Vercel's CDN writes cache tags into the `vercel-cache-tag` HTTP response
// header and rejects tags over 256 UTF-8 bytes or containing commas.
// Percent-encoding keeps every tag within printable ASCII (so Node's HTTP
// header validation accepts non-ASCII scripts and spaces, and Next.js's
// `revalidateTag` leaves the tag unchanged) while hashing encoded tags that
// exceed 256 bytes.
const MAX_CACHE_TAG_BYTES = 256

export function etymologyWordTag(word: string): string {
  const normalized = canonicalizeWord(word)
  const tag = `etymology-word:${encodeURIComponent(normalized.toWellFormed())}`
  if (tag.length <= MAX_CACHE_TAG_BYTES) return tag
  return `etymology-word:sha256:${createHash('sha256').update(normalized).digest('hex')}`
}

/** A Redis failure while reading an entry, as opposed to a word that has no entry. */
export class EntryReadError extends Error {
  constructor(cause: unknown) {
    super('Entry read failed', { cause })
    this.name = 'EntryReadError'
  }
}

/** Walk legacy prose without changing identifiers, source scopes or lexical forms. */
function upgradeLegacyValue(value: unknown, examples = false): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (examples && typeof item === 'string') return { text: item }
      if (
        examples &&
        item &&
        typeof item === 'object' &&
        'en' in item &&
        typeof item.en === 'string' &&
        'local' in item &&
        typeof item.local === 'string'
      ) {
        return { text: item.local, translation: item.en }
      }
      return upgradeLegacyValue(item)
    })
  }
  if (!value || typeof value !== 'object') return value
  if ('en' in value && typeof value.en === 'string' && 'local' in value) return value.en
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, upgradeLegacyValue(item, key === 'examples')])
  )
}

/** Pure legacy migration: invalid siblings cannot discard a usable language entry. */
export function upgradeLegacyEntry(
  word: string,
  legacyValues: Partial<Record<LanguageCode, unknown>>
): WordEntry | null {
  const normalized = canonicalizeWord(word)
  const entries: WordEntry['entries'] = {}
  for (const language of SUPPORTED_LANGUAGE_CODES) {
    const raw = legacyValues[language]
    if (
      !raw ||
      typeof raw !== 'object' ||
      !('word' in raw) ||
      typeof raw.word !== 'string' ||
      canonicalizeWord(raw.word) !== normalized ||
      ('language' in raw && raw.language !== language)
    )
      continue
    const upgraded = upgradeLegacyValue(raw) as Record<string, unknown>
    upgraded.language = language
    // Legacy English entries have one unsplit narrative. Its unresolved
    // display scope records that no source-local history identity was stored;
    // it contributes no evidence and never enters new synthesis research.
    if (upgraded.histories === undefined && upgraded.primaryHistoryId === undefined) {
      const id = `legacy:${language}:${encodeURIComponent(normalized)}`
      upgraded.primaryHistoryId = id
      upgraded.histories = [
        {
          id,
          label: 'Legacy entry',
          entryKind: 'unresolved',
          queryNodeId: `${id}:query`,
          lemmaNodeId: `${id}:query`,
          evidenceScopeIds: [`${id}:unresolved`],
          ...Object.fromEntries(
            [
              'pronunciation',
              'definition',
              'roots',
              'lore',
              'examples',
              'ancestryGraph',
              'partsOfSpeech',
            ]
              .filter((key) => upgraded[key] !== undefined)
              .map((key) => [key, upgraded[key]])
          ),
        },
      ]
    }
    const parsed = EtymologyResultSchema.safeParse(upgraded)
    if (!parsed.success) continue
    const result = parsed.data as EtymologyResult
    entries[result.language] = { ...result, word: normalized }
  }
  const languages = SUPPORTED_LANGUAGE_CODES.filter((language) => entries[language])
  if (!languages.length) return null
  return {
    word: normalized,
    languages,
    entries,
    otherLanguages: [],
    tracedAt: new Date(0).toISOString(),
    revision: 0,
  }
}

export function filterFreshSpellings(entry: WordEntry): WordEntry {
  if (!entry.spellings?.length) return entry
  const fresh = entry.spellings.filter(freshSpelling)
  return fresh.length === entry.spellings.length ? entry : { ...entry, spellings: fresh }
}

export function entryIsStale(entry: WordEntry): boolean {
  const age = Date.now() - Date.parse(entry.freshnessAt ?? entry.tracedAt)
  return (
    entry.revision < CONFIG.pipelineRevision ||
    age >= CONFIG.entryFreshDays * 86400_000 ||
    (entry.incomplete === true && age >= CONFIG.incompleteEtymologyCacheTTL * 1000)
  )
}

/**
 * Durable entries for many words in one read. A word maps to null only when the read
 * succeeded and its key is absent; words missing from the map were not confirmed either way.
 */
export async function getCachedEntriesBatch(
  words: string[]
): Promise<Map<string, WordEntry | null>> {
  const result = new Map<string, WordEntry | null>()
  const redis = getRedis()
  if (!redis || !words.length) return result
  const normalized = [...new Set(words.map(canonicalizeWord))]
  const keys = normalized.map((word) => `${ENTRY_PREFIX}${word}`)
  try {
    const rawValues =
      typeof redis.mget === 'function'
        ? await redis.mget<unknown[]>(...keys)
        : await Promise.all(keys.map((key) => redis.get(key)))
    rawValues.forEach((raw, index) => {
      const word = normalized[index]
      if (!raw) {
        result.set(word, null)
        return
      }
      const parsed = WordEntrySchema.safeParse(raw)
      if (!parsed.success || parsed.data.word !== word) return
      const entry = parsed.data as WordEntry
      if (entry.spellings) entry.spellings = entry.spellings.filter(freshSpelling)
      result.set(word, entry)
    })
  } catch (error) {
    console.error('[Cache] Batch entry get error:', safeError(error))
  }
  return result
}

function legacyEntryKeys(normalized: string): string[] {
  return SUPPORTED_LANGUAGE_CODES.map((language) =>
    language === 'en'
      ? `${LEGACY_ETYMOLOGY_PREFIX}${normalized}`
      : `${LEGACY_BETA_ETYMOLOGY_PREFIX}${language}:${normalized}`
  )
}

/** Validate on read; freshness never removes a word from the durable corpus. */
export async function getCachedEntry(
  word: string,
  options?: { durableOnly?: boolean; throwOnReadError?: boolean; throwOnMigrationError?: boolean }
): Promise<{ entry: WordEntry; stale: boolean } | null> {
  const redis = getRedis()
  if (!redis) return null
  const normalized = canonicalizeWord(word)
  try {
    const raw = await redis.get(`${ENTRY_PREFIX}${normalized}`)
    if (raw) {
      const parsed = WordEntrySchema.safeParse(raw)
      if (!parsed.success) {
        emitSecurityEvent({
          type: 'schema_validation_fail',
          timestamp: Date.now(),
          detail: {
            word: normalized,
            source: 'cache_read',
            issue: parsed.error.issues[0]?.message,
          },
        })
        return null
      }
      if (parsed.data.word !== normalized) return null
      const entry = parsed.data as WordEntry
      if (entry.spellings) entry.spellings = entry.spellings.filter(freshSpelling)
      return { entry, stale: entryIsStale(entry) }
    }

    if (options?.durableOnly) return null
    const tombstoneKey = `${WITHDRAWN_TOMBSTONE_PREFIX}${normalized}`
    if (await redis.exists(tombstoneKey)) return null
    const legacyKeys = legacyEntryKeys(normalized)
    let legacyEntries: Partial<Record<LanguageCode, unknown>>
    let hadLegacyFailure = false
    if (typeof redis.mget === 'function') {
      const values = await redis.mget<unknown[]>(...legacyKeys)
      legacyEntries = Object.fromEntries(
        SUPPORTED_LANGUAGE_CODES.map((language, index) => [language, values[index]])
      )
    } else {
      const legacy = await Promise.allSettled(legacyKeys.map((key) => redis.get(key)))
      hadLegacyFailure = legacy.some((result) => result.status === 'rejected')
      legacyEntries = Object.fromEntries(
        legacy.flatMap((result, index) => {
          if (result.status === 'fulfilled')
            return [[SUPPORTED_LANGUAGE_CODES[index], result.value]]
          console.error('[Cache] Legacy read error:', safeError(result.reason))
          return []
        })
      )
    }
    const entry = upgradeLegacyEntry(normalized, legacyEntries)
    if (!entry) return null
    // Persist only a fully read legacy set. A transient sibling failure must
    // remain recoverable on the next read rather than hiding its old key.
    if (hadLegacyFailure) {
      if (options?.throwOnMigrationError) {
        throw new EntryReadError('Legacy sibling read failed')
      }
      return { entry, stale: true }
    }
    try {
      // Atomically persist only if neither a durable entry nor a withdrawal
      // tombstone exists, so an in-flight legacy read can never resurrect a
      // concurrently withdrawn word or overwrite a competing live trace.
      const durableKey = `${ENTRY_PREFIX}${normalized}`
      const rev = randomUUID()
      if (typeof redis.eval === 'function') {
        const migrated = await redis.eval(
          MIGRATE_LEGACY_ENTRY_SCRIPT,
          [durableKey, tombstoneKey, CORPUS_DURREV_KEY, CORPUS_DIRTY_KEY],
          [JSON.stringify(entry), normalized, rev]
        )
        if (Number(migrated) !== 1) {
          return getCachedEntry(normalized, { ...options, durableOnly: true })
        }
      } else {
        if (await redis.exists(tombstoneKey)) return null
        const stored = await redis.set(durableKey, entry, { nx: true })
        if (stored === null) return getCachedEntry(normalized, { ...options, durableOnly: true })
      }
      await recordPublishedEntry(entry, {
        requireDurable: true,
        preserveNewer: true,
        expectedRev: rev,
      }).catch(async (error) => {
        console.error('[Cache] Corpus index write failed:', safeError(error))
        await markCorpusWordDirty(normalized).catch(() => undefined)
      })
    } catch (error) {
      console.error('[Cache] Legacy migration write error:', safeError(error))
      if (options?.throwOnMigrationError) throw new EntryReadError(error)
    }
    return { entry, stale: true }
  } catch (error) {
    if (error instanceof EntryReadError) throw error
    console.error('[Cache] Entry get error:', safeError(error))
    if (options?.throwOnReadError || options?.throwOnMigrationError) {
      throw new EntryReadError(error)
    }
    return null
  }
}

/** Results arrive validated from synthesis; partial traces remain durable and retraceable. */
export async function cacheEntry(
  word: string,
  entry: WordEntry,
  options?: { incomplete?: boolean; previousSpellings?: EntrySpelling[] }
): Promise<void> {
  const redis = getRedis()
  const normalized = canonicalizeWord(word)
  if (!redis) throw new Error(`Could not store entry "${normalized}": Redis is not configured`)
  const stored =
    options?.incomplete === undefined ? entry : { ...entry, incomplete: options.incomplete }
  const revalidationWords = new Set([normalized])
  const rev = randomUUID()
  const durableKey = `${ENTRY_PREFIX}${normalized}`
  const tombstoneKey = `${WITHDRAWN_TOMBSTONE_PREFIX}${normalized}`
  try {
    const previousSpellings =
      options?.previousSpellings !== undefined
        ? options.previousSpellings
        : (await redis.get<WordEntry>(durableKey))?.spellings
    for (const spelling of [
      ...(Array.isArray(previousSpellings) ? previousSpellings : []),
      ...(stored.spellings ?? []),
    ]) {
      if (typeof spelling?.word === 'string' && isValidWord(spelling.word))
        revalidationWords.add(canonicalizeWord(spelling.word))
    }
    // Durable entries never expire; staleness (pipelineRevision, entryFreshDays)
    // only schedules retraces, and withdrawPublishedEntry() removes a word.
    // Write entry, clear any withdrawal tombstone, advance durrev, and mark
    // dirty atomically so overlapping withdrawals or failed index writes can
    // never desynchronize durable state and index state.
    if (typeof redis.eval === 'function') {
      await redis.eval(
        WRITE_DURABLE_ENTRY_SCRIPT,
        [durableKey, tombstoneKey, CORPUS_DURREV_KEY, CORPUS_DIRTY_KEY],
        [JSON.stringify(stored), normalized, rev]
      )
    } else {
      await redis.set(durableKey, stored)
      await redis.del(tombstoneKey).catch(() => undefined)
    }
  } catch (error) {
    throw new Error(`Could not store entry "${normalized}": ${safeError(error)}`)
  }

  // The corpus index is derived data: a failed index write must never fail
  // the durable write; the word is already in corpus:v1:dirty for reconciliation.
  try {
    await recordPublishedEntry(stored, {
      requireDurable: true,
      expectedRev: rev,
    })
  } catch (error) {
    console.error('[Cache] Corpus index write failed:', safeError(error))
    await markCorpusWordDirty(normalized).catch(() => undefined)
  }

  // Streaming handlers finish before their body writes the entry. after()
  // flushes these deferred invalidations once that body completes; expire: 0
  // makes the next page load see the entry rather than a stale ISR miss.
  try {
    after(() => {
      for (const word of revalidationWords) revalidateTag(etymologyWordTag(word), { expire: 0 })
    })
  } catch (error) {
    console.warn('[Cache] Word page revalidation skipped:', safeError(error))
  }
}

/**
 * Explicitly withdraw a published word: delete its durable entry and all legacy
 * keys (so subsequent reads cannot resurrect it), remove it from the corpus
 * index, and invalidate its word page and corpus snapshot.
 */
export async function withdrawPublishedEntry(word: string): Promise<void> {
  const redis = getRedis()
  const normalized = canonicalizeWord(word)
  if (!redis) throw new Error(`Could not withdraw entry "${normalized}": Redis is not configured`)
  const durableKey = `${ENTRY_PREFIX}${normalized}`
  const tombstoneKey = `${WITHDRAWN_TOMBSTONE_PREFIX}${normalized}`
  const legacyKeys = legacyEntryKeys(normalized)
  try {
    // Atomically set persistent tombstone, delete durable + legacy keys, clear
    // durrev, and mark dirty so neither delayed legacy migrations nor overlapping
    // live traces can corrupt publication state.
    if (typeof redis.eval === 'function') {
      await redis.eval(
        WITHDRAW_DURABLE_ENTRY_SCRIPT,
        [tombstoneKey, CORPUS_DURREV_KEY, CORPUS_DIRTY_KEY, durableKey, ...legacyKeys],
        [normalized]
      )
    } else {
      await redis.set(tombstoneKey, '1')
      await redis.del(durableKey, ...legacyKeys)
    }
  } catch (error) {
    throw new Error(`Could not withdraw entry "${normalized}": ${safeError(error)}`)
  }
  try {
    // Only remove from corpus if the durable key is still absent, so a delayed
    // withdrawal never strips a word that was republished in the meantime.
    await removePublishedEntry(normalized, { requireAbsent: true })
  } catch (error) {
    await markCorpusWordDirty(normalized).catch(() => undefined)
    throw new Error(`Could not withdraw entry "${normalized}": ${safeError(error)}`)
  } finally {
    try {
      after(() => {
        revalidateTag(etymologyWordTag(normalized), { expire: 0 })
        revalidateTag(CORPUS_SNAPSHOT_TAG, { expire: 0 })
      })
    } catch (error) {
      console.warn('[Cache] Word page revalidation skipped:', safeError(error))
    }
  }
}

/**
 * Get cached audio (as base64 string)
 */
export async function getCachedAudio(
  word: string,
  language: LanguageCode = 'en',
  ipa?: string
): Promise<string | null> {
  const redis = getRedis()
  if (!redis) return null

  const key = pronunciationKey(word, language, ipa)
  try {
    return await redis.get<string>(key)
  } catch (error) {
    console.error('[Cache] Audio get error:', safeError(error))
    return null
  }
}

/**
 * Cache audio (as base64 string)
 */
export async function cacheAudio(
  word: string,
  audioBase64: string,
  language: LanguageCode = 'en',
  ipa?: string
): Promise<void> {
  const redis = getRedis()
  if (!redis) return

  const key = pronunciationKey(word, language, ipa)
  try {
    await redis.set(key, audioBase64, { ex: jitterTTL(AUDIO_TTL) })
  } catch (error) {
    console.error('[Cache] Audio set error:', safeError(error))
  }
}

/** Auto misses and explicit language hints have independent admission scopes. */
function negativeKey(word: string, hint?: LanguageCode): string {
  const normalized = canonicalizeWord(word)
  return hint ? `neg:v11:hint:${lexemeKey(hint, normalized)}` : `neg:v11:${normalized}`
}

export interface NegativeCacheMetadata {
  otherScripts?: ScriptTarget[]
}

export async function getNegativeCache(
  word: string,
  hint?: LanguageCode
): Promise<NegativeCacheMetadata | null> {
  const redis = getRedis()
  if (!redis) return null
  try {
    const value = await redis.get(negativeKey(word, hint))
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const otherScripts = normalizeScriptTargets((value as Record<string, unknown>).otherScripts)
    return otherScripts.length ? { otherScripts } : {}
  } catch (error) {
    console.error('[Cache] Negative cache get error:', safeError(error))
    return null
  }
}

/** Transient failures and failed retraces must never suppress a durable entry. */
export async function cacheNegative(
  word: string,
  errorType: string,
  hint?: LanguageCode,
  offers?: ScriptTarget[]
): Promise<void> {
  const redis = getRedis()
  if (!redis || !CONFIG.cache.negativeCacheAdmitOnly.includes(errorType)) return
  try {
    if (await redis.exists(`${ENTRY_PREFIX}${canonicalizeWord(word)}`)) return
    const otherScripts = normalizeScriptTargets(offers)
    await redis.set(negativeKey(word, hint), otherScripts.length ? { otherScripts } : {}, {
      ex: jitterTTL(CONFIG.negativeCacheTTL),
    })
  } catch (error) {
    console.error('[Cache] Negative cache set error:', safeError(error))
  }
}
