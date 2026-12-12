import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { AncestryStage, EtymologyResult, WordEntry } from './types'
import type { LanguageCode } from './languages'
import { CONFIG } from './config'
import { etymologyResult } from './testSupport/etymologyResult'

/**
 * Local Upstash-shaped double covering the sorted-set, hash and set commands
 * the corpus index uses. Like @upstash/redis it JSON-serializes non-string
 * values and JSON-parses replies, and HMGET returns a field -> value object.
 */
function createCorpusRedis() {
  const strings = new Map<string, string>()
  const zsets = new Map<string, Map<string, number>>()
  const hashes = new Map<string, Map<string, string>>()
  const sets = new Map<string, Set<string>>()
  const encode = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value))
  const decode = (value: string | undefined | null): unknown => {
    if (value === undefined || value === null) return null
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  const allKeys = () => [...strings.keys(), ...zsets.keys(), ...hashes.keys(), ...sets.keys()]
  const calls: string[] = []
  const persisted: string[] = []
  const track = <T extends (...args: never[]) => unknown>(name: string, fn: T): T =>
    ((...args: Parameters<T>) => {
      calls.push(name)
      return fn(...args)
    }) as T
  return {
    calls,
    strings,
    zsets,
    hashes,
    sets,
    get: track('get', async (key: string) => decode(strings.get(key))),
    set: track('set', async (key: string, value: unknown, opts?: { nx?: boolean }) => {
      if (opts?.nx && strings.has(key)) return null
      strings.set(key, encode(value))
      return 'OK'
    }),
    del: track('del', async (...keys: string[]) => {
      let removed = 0
      for (const key of keys) {
        for (const store of [strings, zsets, hashes, sets]) if (store.delete(key)) removed++
      }
      return removed
    }),
    exists: track('exists', async (key: string) => (allKeys().includes(key) ? 1 : 0)),
    persisted,
    persist: track('persist', async (key: string) => {
      persisted.push(key)
      return strings.has(key) ? 1 : 0
    }),
    mget: track('mget', async (...keys: string[]) => keys.map((key) => decode(strings.get(key)))),
    scan: track('scan', async (cursor: string, opts: { match: string; count?: number }) => {
      const prefix = opts.match.replace(/\*$/, '')
      const matching = allKeys().filter((key) => key.startsWith(prefix))
      const start = Number(cursor)
      const size = 2
      const next = start + size
      return [next >= matching.length ? '0' : String(next), matching.slice(start, next)]
    }),
    zadd: track(
      'zadd',
      async (key: string, { score, member }: { score: number; member: string }) => {
        const zset = zsets.get(key) ?? new Map<string, number>()
        const added = zset.has(member) ? 0 : 1
        zset.set(member, score)
        zsets.set(key, zset)
        return added
      }
    ),
    zrem: track('zrem', async (key: string, ...members: string[]) => {
      const zset = zsets.get(key)
      let removed = 0
      for (const member of members) if (zset?.delete(member)) removed++
      if (zset && !zset.size) zsets.delete(key)
      return removed
    }),
    zcard: track('zcard', async (key: string) => zsets.get(key)?.size ?? 0),
    zrange: track(
      'zrange',
      async (
        key: string,
        start: number,
        stop: number,
        opts?: { rev?: boolean; withScores?: boolean }
      ) => {
        const ordered = [...(zsets.get(key) ?? new Map<string, number>())].sort(
          ([a, x], [b, y]) => x - y || a.localeCompare(b)
        )
        if (opts?.rev) ordered.reverse()
        const slice = ordered.slice(start, stop === -1 ? undefined : stop + 1)
        // Upstash deserializes members, so a word such as "true" arrives as a boolean.
        return slice.flatMap(([member, score]) =>
          opts?.withScores ? [decode(member), score] : [decode(member)]
        )
      }
    ),
    hset: track('hset', async (key: string, values: Record<string, unknown>) => {
      const hash = hashes.get(key) ?? new Map<string, string>()
      for (const [field, value] of Object.entries(values)) hash.set(field, encode(value))
      hashes.set(key, hash)
      return Object.keys(values).length
    }),
    hdel: track('hdel', async (key: string, ...fields: string[]) => {
      const hash = hashes.get(key)
      let removed = 0
      for (const field of fields) if (hash?.delete(field)) removed++
      return removed
    }),
    hgetall: track('hgetall', async (key: string) => {
      const hash = hashes.get(key)
      if (!hash?.size) return null
      return Object.fromEntries([...hash].map(([field, value]) => [field, decode(value)]))
    }),
    hmget: track('hmget', async (key: string, ...fields: string[]) => {
      const hash = hashes.get(key)
      if (!hash || !fields.some((field) => hash.has(field))) return null
      return Object.fromEntries(fields.map((field) => [field, decode(hash.get(field))]))
    }),
    sadd: track('sadd', async (key: string, ...members: string[]) => {
      const set = sets.get(key) ?? new Set<string>()
      const before = set.size
      for (const member of members) set.add(member)
      sets.set(key, set)
      return set.size - before
    }),
    srem: track('srem', async (key: string, ...members: string[]) => {
      const set = sets.get(key)
      let removed = 0
      for (const member of members) if (set?.delete(member)) removed++
      if (set && !set.size) sets.delete(key)
      return removed
    }),
    // Upstash deserializes scalar set members ("true", "false", "null") like ZRANGE.
    smembers: track('smembers', async (key: string) => [...(sets.get(key) ?? [])].map(decode)),
    expire: track('expire', async (key: string) => (allKeys().includes(key) ? 1 : 0)),
    eval: track('eval', async (script: string, keys: string[], args: (string | number)[]) => {
      // Lock lease renewal: if GET(KEYS[1]) == ARGV[1] then EXPIRE else 0
      if (script.includes("redis.call('EXPIRE', KEYS[1]")) {
        return strings.get(keys[0]) === String(args[0]) ? 1 : 0
      }
      // Atomic backfill completion: if GET(KEYS[1]) == ARGV[1] then SET(KEYS[2], '1')
      if (script.includes("redis.call('SET', KEYS[2], '1')")) {
        if (strings.get(keys[0]) !== String(args[0])) return 0
        strings.set(keys[1], '1')
        return 1
      }
      // Atomic lock release: if GET(KEYS[1]) == ARGV[1] then DEL(KEYS[1])
      if (script.includes("return redis.call('DEL', KEYS[1])")) {
        if (strings.get(keys[0]) !== String(args[0])) return 0
        return strings.delete(keys[0]) ? 1 : 0
      }
      // Atomic batch read of (durable, durrev)
      if (script.includes('out[#out + 1]')) {
        const durrevKey = keys[0]
        const out: unknown[] = []
        for (let i = 1; i < keys.length; i++) {
          const word = String(args[i - 1])
          const rawVal = strings.get(keys[i])
          const rawRev = hashes.get(durrevKey)?.get(word)
          out.push(rawVal !== undefined ? decode(rawVal) : null)
          out.push(rawRev !== undefined ? decode(rawRev) : null)
        }
        return out
      }
      // Atomic index write
      if (script.includes("redis.call('ZADD', wordsKey")) {
        const [wordsKey, metaKey, revSrcKey, durableKey, dirtyKey, durrevKey] = keys
        const word = String(args[0])
        const score = Number(args[1])
        const metaJson = String(args[2])
        const requireDurable = String(args[3]) === '1'
        const preserveNewer = String(args[4]) === '1'
        const expectedRev = String(args[5])
        const allMembers = JSON.parse(String(args[6])) as string[]
        const reverseEntries = JSON.parse(String(args[7])) as Array<[string, string[]]>
        const revKeysJson = String(args[8])
        if (requireDurable && !strings.has(durableKey)) {
          return 0
        }
        const currentRev = hashes.get(durrevKey)?.get(word) ?? null
        if (expectedRev !== '') {
          if (currentRev !== expectedRev) return 0
        } else if (requireDurable) {
          if (currentRev !== null) return 0
        }
        const existingScore = zsets.get(wordsKey)?.get(word)
        if (
          preserveNewer &&
          expectedRev === '' &&
          existingScore !== undefined &&
          existingScore > score
        ) {
          return 0
        }
        const prevRaw = strings.get(revSrcKey)
        if (prevRaw) {
          try {
            const prevKeys = JSON.parse(prevRaw)
            if (Array.isArray(prevKeys)) {
              for (const key of prevKeys) {
                const set = sets.get(String(key))
                if (set) {
                  for (const member of allMembers) set.delete(member)
                  if (!set.size) sets.delete(String(key))
                }
              }
            }
          } catch {
            // ignore malformed
          }
        }
        const zset = zsets.get(wordsKey) ?? new Map<string, number>()
        zset.set(word, score)
        zsets.set(wordsKey, zset)
        const hash = hashes.get(metaKey) ?? new Map<string, string>()
        hash.set(word, metaJson)
        hashes.set(metaKey, hash)
        if (reverseEntries.length) {
          for (const [revKey, revMembers] of reverseEntries) {
            const set = sets.get(revKey) ?? new Set<string>()
            for (const member of revMembers) set.add(member)
            sets.set(revKey, set)
          }
          strings.set(revSrcKey, revKeysJson)
        } else {
          strings.delete(revSrcKey)
        }
        sets.get(dirtyKey)?.delete(word)
        if (sets.get(dirtyKey)?.size === 0) sets.delete(dirtyKey)
        return 1
      }
      // Atomic index removal
      if (script.includes("redis.call('ZREM', wordsKey")) {
        const [wordsKey, metaKey, revSrcKey, dirtyKey, durableKey, durrevKey] = keys
        const word = String(args[0])
        const allMembers = JSON.parse(String(args[1])) as string[]
        const requireAbsent = String(args[2]) === '1'
        const expectedRev = String(args[3])
        const requireUnrevisioned = String(args[4]) === '1'
        if (requireAbsent && strings.has(durableKey)) return 0
        const currentRev = hashes.get(durrevKey)?.get(word) ?? null
        if (expectedRev !== '') {
          if (currentRev !== expectedRev) return 0
        } else if (requireUnrevisioned) {
          if (currentRev !== null) return 0
        }
        const prevRaw = strings.get(revSrcKey)
        if (prevRaw) {
          try {
            const prevKeys = JSON.parse(prevRaw)
            if (Array.isArray(prevKeys)) {
              for (const key of prevKeys) {
                const set = sets.get(String(key))
                if (set) {
                  for (const member of allMembers) set.delete(member)
                  if (!set.size) sets.delete(String(key))
                }
              }
            }
          } catch {
            // ignore malformed
          }
        }
        const zset = zsets.get(wordsKey)
        zset?.delete(word)
        if (zset && !zset.size) zsets.delete(wordsKey)
        hashes.get(metaKey)?.delete(word)
        strings.delete(revSrcKey)
        sets.get(dirtyKey)?.delete(word)
        if (sets.get(dirtyKey)?.size === 0) sets.delete(dirtyKey)
        return 1
      }
      throw new Error(`Unexpected Lua script: ${script}`)
    }),
    pipeline: track('pipeline', () => {
      const ops: Array<() => Promise<unknown>> = []
      const builder = {
        srem: (key: string, ...members: string[]) => {
          ops.push(async () => {
            const set = sets.get(key)
            let removed = 0
            for (const member of members) if (set?.delete(member)) removed++
            if (set && !set.size) sets.delete(key)
            return removed
          })
          return builder
        },
        sadd: (key: string, ...members: string[]) => {
          ops.push(async () => {
            const set = sets.get(key) ?? new Set<string>()
            const before = set.size
            for (const member of members) set.add(member)
            sets.set(key, set)
            return set.size - before
          })
          return builder
        },
        zadd: (key: string, { score, member }: { score: number; member: string }) => {
          ops.push(async () => {
            const zset = zsets.get(key) ?? new Map<string, number>()
            const added = zset.has(member) ? 0 : 1
            zset.set(member, score)
            zsets.set(key, zset)
            return added
          })
          return builder
        },
        zrem: (key: string, ...members: string[]) => {
          ops.push(async () => {
            const zset = zsets.get(key)
            let removed = 0
            for (const member of members) if (zset?.delete(member)) removed++
            if (zset && !zset.size) zsets.delete(key)
            return removed
          })
          return builder
        },
        hset: (key: string, values: Record<string, unknown>) => {
          ops.push(async () => {
            const hash = hashes.get(key) ?? new Map<string, string>()
            for (const [field, value] of Object.entries(values)) hash.set(field, encode(value))
            hashes.set(key, hash)
            return Object.keys(values).length
          })
          return builder
        },
        hdel: (key: string, ...fields: string[]) => {
          ops.push(async () => {
            const hash = hashes.get(key)
            let removed = 0
            for (const field of fields) if (hash?.delete(field)) removed++
            return removed
          })
          return builder
        },
        set: (key: string, value: unknown, opts?: { nx?: boolean }) => {
          ops.push(async () => {
            if (opts?.nx && strings.has(key)) return null
            strings.set(key, encode(value))
            return 'OK'
          })
          return builder
        },
        del: (...keys: string[]) => {
          ops.push(async () => {
            let removed = 0
            for (const key of keys) {
              for (const store of [strings, zsets, hashes, sets]) if (store.delete(key)) removed++
            }
            return removed
          })
          return builder
        },
        exec: async () => {
          const results: unknown[] = []
          for (const op of ops) results.push(await op())
          return results
        },
      }
      return builder
    }),
  }
}

type CorpusRedis = ReturnType<typeof createCorpusRedis>
let currentRedis: CorpusRedis | Record<string, unknown> | null = null
mock.module('@/lib/redis', () => ({ getRedis: () => currentRedis }))

const {
  CORPUS_BACKFILL_LOCK_KEY,
  CORPUS_BACKFILL_MARKER_KEY,
  CORPUS_DIRTY_KEY,
  CORPUS_DURREV_KEY,
  CORPUS_META_KEY,
  CORPUS_WORDS_KEY,
  MAX_REVERSE_KEYS_PER_ENTRY,
  backfillPublishedCorpus,
  getFeaturedPublishedWords,
  getPublishableLanguages,
  getPublishedCorpus,
  getPublishedLanguagesBatch,
  getPublishedWordsByLanguage,
  getReverseRelatedWords,
  isPublishableResult,
  markCorpusWordDirty,
  recordPublishedEntry,
  removePublishedEntry,
  resolvePrimaryPublishedLanguage,
  reverseKey,
} = await import('./corpusIndex')

const SOURCE = { name: 'wiktionary' as const, url: 'https://en.wiktionary.org/wiki/x', word: 'x' }

function result(
  word: string,
  language: LanguageCode = 'en',
  fields: Partial<EtymologyResult> = {}
): EtymologyResult {
  return etymologyResult({
    word,
    language,
    definition: `The word ${word}, defined.`,
    lore: `${word} has a documented history in its sources.`,
    sources: [{ ...SOURCE, word }],
    ...fields,
  })
}

function entry(
  word: string,
  results: EtymologyResult[],
  fields: Partial<WordEntry> = {}
): WordEntry {
  return {
    word,
    languages: results.map(({ language }) => language),
    entries: Object.fromEntries(results.map((item) => [item.language, item])),
    otherLanguages: [],
    tracedAt: new Date('2026-12-01T00:00:00Z').toISOString(),
    revision: CONFIG.pipelineRevision,
    ...fields,
  }
}

function failing(): Record<string, unknown> {
  const fail = async () => {
    throw new Error('redis down')
  }
  return new Proxy({}, { get: () => fail })
}

let redis: CorpusRedis
beforeEach(() => {
  redis = createCorpusRedis()
  currentRedis = redis
})
afterEach(() => {
  currentRedis = null
})
afterAll(() => {
  currentRedis = null
})

describe('publication eligibility', () => {
  test('publishes sourced histories, including uncertain origins and Japanese readings', () => {
    expect(isPublishableResult(result('nice'))).toBe(true)
    const unknown = result('dog', 'en', {
      lore: 'The origin of dog is unknown; no source establishes its ancestry.',
    })
    expect(isPublishableResult(unknown)).toBe(true)
    const reading = result('さよなら', 'ja', {
      definition: 'Goodbye.',
      lore: 'From さようなら, a contraction of an older farewell formula.',
      transliteration: 'sayonara',
    })
    expect(isPublishableResult(reading)).toBe(true)
  })

  test('excludes sourceless, stub, shell and provisional results only', () => {
    expect(isPublishableResult(result('nice', 'en', { sources: [] }))).toBe(false)
    expect(isPublishableResult(result('nice', 'en', { sources: [{ name: 'synthesized' }] }))).toBe(
      false
    )
    expect(isPublishableResult(result('nice', 'en', { definition: 'Nice.', lore: '' }))).toBe(false)
    const shell = result('nice', 'en', {
      definition: 'A pleasant, agreeable quality.',
      lore: '',
      roots: [],
      ancestryGraph: { branches: [] },
    })
    expect(isPublishableResult(shell)).toBe(false)
    const rooted = result('nice', 'en', {
      definition: 'A pleasant, agreeable quality.',
      lore: '',
      roots: [{ root: 'nescius', origin: 'Latin', meaning: 'ignorant', relatedWords: [] }],
    })
    expect(isPublishableResult(rooted)).toBe(true)
    const value = result('nice')
    expect(isPublishableResult(value, { researchIncomplete: true })).toBe(false)
    expect(isPublishableResult(value, { incomplete: true })).toBe(false)
    // A failed sibling or refresh attempt does not depublish a valid retained history.
    expect(isPublishableResult(value, { incomplete: true, researchIncomplete: false })).toBe(true)
    expect(
      isPublishableResult(value, {
        incomplete: true,
        researchIncomplete: false,
        failedLanguages: {
          en: {
            kind: 'transient',
            message: 'temporary outage',
            retryAt: '2026-12-01T00:05:00.000Z',
          },
        },
      })
    ).toBe(true)
  })

  test('keeps entry language order, drops unpublishable languages, and resolves primary published language', () => {
    const value = entry('chat', [
      result('chat'),
      result('chat', 'fr'),
      result('chat', 'it', { sources: [] }),
    ])
    expect(getPublishableLanguages(value)).toEqual(['en', 'fr'])
    expect(resolvePrimaryPublishedLanguage(value)).toBe('en')
    const unpublishableEn = entry('chat', [
      result('chat', 'en', { sources: [] }),
      result('chat', 'fr'),
    ])
    expect(getPublishableLanguages(unpublishableEn)).toEqual(['fr'])
    expect(resolvePrimaryPublishedLanguage(unpublishableEn)).toBe('fr')
    expect(
      getPublishableLanguages({ ...value, entries: { ...value.entries, en: result('other') } })
    ).toEqual(['fr'])
    expect(getPublishableLanguages({ ...value, researchIncomplete: true })).toEqual([])
    expect(resolvePrimaryPublishedLanguage({ ...value, researchIncomplete: true })).toBe('en')
  })
})

describe('write-time index', () => {
  const lineage = (stages: Array<Partial<AncestryStage>>) => ({
    branches: [
      {
        root: 'root',
        stages: stages.map((stage) => ({ stage: 'French', form: 'x', note: '', ...stage })),
      },
    ],
  })

  test('records metadata, recency and attested reverse relationships', async () => {
    const chef = entry(
      'chef',
      [
        result('chef', 'en', {
          ancestryGraph: lineage([
            {
              stage: 'Proto-Indo-European',
              form: '*kaput',
              isReconstructed: true,
              confidence: 'high',
            },
            { stage: 'Latin', form: 'caput', confidence: 'high' },
            { stage: 'French', form: 'Chef', confidence: 'high' },
            {
              stage: 'French',
              form: 'chevet',
              evidence: [{ source: 'wiktionary', snippet: 'from French chevet' }],
            },
            { stage: 'French', form: 'unattested' },
            { stage: 'French', form: 'tête', confidence: 'low' },
            { stage: 'English', form: 'chef', confidence: 'high' },
          ]),
        }),
        result('chef', 'fr', { transliteration: '' }),
      ],
      { tracedAt: '2026-12-05T10:00:00.000Z' }
    )
    await recordPublishedEntry(chef)
    expect(redis.calls).toContain('eval')
    expect(redis.zsets.get(CORPUS_WORDS_KEY)?.get('chef')).toBe(Date.parse(chef.tracedAt))
    const meta = JSON.parse(redis.hashes.get(CORPUS_META_KEY)!.get('chef')!)
    expect(meta).toMatchObject({
      languages: ['en', 'fr'],
      primaryLanguage: 'en',
      lastmod: '2026-12-05T10:00:00.000Z',
    })
    expect(meta.summary).toContain('chef has a documented history')
    // Only affirmatively attested French stages in a supported language are indexed;
    // the English self-stage, Latin, reconstructed, unattested and low-confidence forms are not.
    expect([...redis.sets.keys()].sort()).toEqual([
      reverseKey('fr', 'chef'),
      reverseKey('fr', 'chevet'),
    ])
    expect(await getReverseRelatedWords('chef', 'fr')).toEqual([{ word: 'chef', language: 'en' }])
    expect(await getReverseRelatedWords('chevet', 'fr')).toEqual([{ word: 'chef', language: 'en' }])
    expect(await getReverseRelatedWords('unattested', 'fr')).toEqual([])
    expect(await getReverseRelatedWords('chef', 'en')).toEqual([])
  })

  test('re-indexing replaces stale relationships, and unpublishable entries leave the index', async () => {
    const first = entry('nice', [
      result('nice', 'en', {
        ancestryGraph: lineage([{ stage: 'French', form: 'nice', confidence: 'high' }]),
      }),
    ])
    await recordPublishedEntry(first)
    expect(redis.sets.has(reverseKey('fr', 'nice'))).toBe(true)
    await recordPublishedEntry(
      entry('nice', [
        result('nice', 'en', {
          ancestryGraph: lineage([{ stage: 'Spanish', form: 'necio', confidence: 'medium' }]),
        }),
      ])
    )
    expect(redis.sets.has(reverseKey('fr', 'nice'))).toBe(false)
    expect(await getReverseRelatedWords('necio', 'es')).toEqual([{ word: 'nice', language: 'en' }])
    await recordPublishedEntry(entry('nice', [result('nice', 'en', { sources: [] })]))
    expect(redis.zsets.get(CORPUS_WORDS_KEY)?.has('nice')).toBeFalsy()
    expect(redis.hashes.get(CORPUS_META_KEY)?.has('nice')).toBeFalsy()
    expect(redis.sets.size).toBe(0)
    expect(redis.strings.size).toBe(0)
  })

  test('bounds reverse keys per entry and removal cleans every contribution', async () => {
    const stages = Array.from({ length: MAX_REVERSE_KEYS_PER_ENTRY + 10 }, (_, index) => ({
      stage: 'Italian',
      form: `forma${'abcdefghijklmnopqrstuvwxyz'[index % 26]}${'abcdefghijklmnopqrstuvwxyz'[Math.floor(index / 26)]}`,
      confidence: 'high' as const,
    }))
    await recordPublishedEntry(
      entry('form', [result('form', 'en', { ancestryGraph: lineage(stages) })])
    )
    expect(redis.sets.size).toBe(MAX_REVERSE_KEYS_PER_ENTRY)
    await removePublishedEntry(' FORM ')
    expect(redis.sets.size).toBe(0)
    expect(await getPublishedCorpus()).toEqual([])
  })
})

describe('corpus reads', () => {
  test('enumerates the complete corpus by recency without a word cap', async () => {
    const letters = (index: number) =>
      [index % 26, Math.floor(index / 26) % 26, Math.floor(index / 676)]
        .map((digit) => 'abcdefghijklmnopqrstuvwxyz'[digit])
        .join('')
    const words = Array.from({ length: 1205 }, (_, index) => `word${letters(index)}`)
    await Promise.all(
      words.map((word, index) =>
        recordPublishedEntry(
          entry(word, [result(word)], {
            tracedAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
          })
        )
      )
    )
    const corpus = await getPublishedCorpus()
    expect(corpus).toHaveLength(1205)
    expect(corpus[0].word).toBe(words.at(-1)!)
    expect(corpus[0]).toMatchObject({ languages: ['en'], primaryLanguage: 'en' })
  })

  test('keeps deserialized members such as "true" and multilingual metadata', async () => {
    await recordPublishedEntry(entry('true', [result('true')]))
    await recordPublishedEntry(
      entry('नमस्ते', [result('नमस्ते', 'hi', { transliteration: 'namaste' })])
    )
    const corpus = await getPublishedCorpus()
    expect(corpus.map(({ word }) => word).sort()).toEqual(['true', 'नमस्ते'])
    expect(corpus.find(({ word }) => word === 'नमस्ते')?.transliterations).toEqual({ hi: 'namaste' })
    expect((await getPublishedWordsByLanguage('hi')).map(({ word }) => word)).toEqual(['नमस्ते'])
  })

  test('backfills an empty index from durable entries once', async () => {
    redis.strings.set('entry:v1:chat', JSON.stringify(entry('chat', [result('chat', 'fr')])))
    redis.strings.set('entry:v1:nice', JSON.stringify(entry('nice', [result('nice')])))
    redis.strings.set(
      'entry:v1:stub',
      JSON.stringify(entry('stub', [result('stub', 'en', { sources: [] })]))
    )
    redis.strings.set('entry:v1:bad', JSON.stringify({ word: 'bad' }))
    redis.strings.set('entry:v1:mismatch', JSON.stringify(entry('other', [result('other')])))
    const corpus = await getPublishedCorpus()
    expect(corpus.map(({ word }) => word).sort()).toEqual(['chat', 'nice'])
    expect(corpus.find(({ word }) => word === 'chat')?.primaryLanguage).toBe('fr')
    // Every valid durable entry loses its legacy one-year expiry, published or not.
    expect(redis.persisted.sort()).toEqual(['entry:v1:chat', 'entry:v1:nice', 'entry:v1:stub'])
  })

  test('an empty backfill is remembered so requests do not rescan', async () => {
    expect(await getPublishedCorpus()).toEqual([])
    const scans = redis.calls.filter((call) => call === 'scan').length
    expect(await getPublishedCorpus()).toEqual([])
    expect(redis.calls.filter((call) => call === 'scan').length).toBe(scans)
    expect(redis.strings.has(CORPUS_BACKFILL_MARKER_KEY)).toBe(true)
    expect(redis.strings.has(CORPUS_BACKFILL_LOCK_KEY)).toBe(false)
  })

  test('live write before first corpus read still triggers backfill via completion marker', async () => {
    // Pre-existing durable entry not yet in corpus:v1:words
    redis.strings.set('entry:v1:legacy', JSON.stringify(entry('legacy', [result('legacy')])))
    // Live write populates corpus:v1:words (ZCARD becomes 1) before first corpus read
    await recordPublishedEntry(entry('fresh', [result('fresh')]))
    expect(redis.zsets.get(CORPUS_WORDS_KEY)?.size).toBe(1)
    expect(redis.strings.has(CORPUS_BACKFILL_MARKER_KEY)).toBe(false)

    const corpus = await getPublishedCorpus()
    expect(corpus.map(({ word }) => word).sort()).toEqual(['fresh', 'legacy'])
    expect(redis.strings.has(CORPUS_BACKFILL_MARKER_KEY)).toBe(true)
  })

  test('interrupted backfill does not set completion marker, releases lock, and retries cleanly', async () => {
    redis.strings.set('entry:v1:alpha', JSON.stringify(entry('alpha', [result('alpha')])))
    redis.strings.set('entry:v1:beta', JSON.stringify(entry('beta', [result('beta')])))
    redis.strings.set('entry:v1:gamma', JSON.stringify(entry('gamma', [result('gamma')])))
    const originalScan = redis.scan
    let scanCalls = 0
    redis.scan = async (...args) => {
      scanCalls++
      if (scanCalls === 2) throw new Error('redis outage mid-scan')
      return originalScan(...args)
    }

    await expect(getPublishedCorpus()).rejects.toThrow('redis outage mid-scan')
    expect(redis.strings.has(CORPUS_BACKFILL_MARKER_KEY)).toBe(false)
    expect(redis.strings.has(CORPUS_BACKFILL_LOCK_KEY)).toBe(false)

    // Restore scan: retry completes backfill for all entries and writes durable marker
    redis.scan = originalScan
    const corpus = await getPublishedCorpus()
    expect(corpus.map(({ word }) => word).sort()).toEqual(['alpha', 'beta', 'gamma'])
    expect(redis.strings.has(CORPUS_BACKFILL_MARKER_KEY)).toBe(true)
  })

  test('backfill scans legacy prefixes, skips already-durable words, and aborts without marker on migration error', async () => {
    redis.strings.set('entry:v1:nice', JSON.stringify(entry('nice', [result('nice')])))
    redis.strings.set('etymology:v2.7:nice', JSON.stringify(result('nice')))
    redis.strings.set('etymology:v2.7:cat', JSON.stringify(result('cat')))
    redis.strings.set('etymology:beta:v9:fr:chat', JSON.stringify(result('chat', 'fr')))
    redis.strings.set('etymology:beta:v9:it:chat', JSON.stringify(result('chat', 'it')))
    redis.strings.set('etymology:beta:v9:en:ignored', JSON.stringify(result('ignored')))
    redis.strings.set('etymology:beta:v9:xx:badlang', JSON.stringify(result('badlang')))

    // Without migrateLegacyWord, legacy-only keys must refuse to mark backfill complete.
    await expect(getPublishedCorpus()).rejects.toThrow('migrateLegacyWord')
    expect(redis.strings.has(CORPUS_BACKFILL_MARKER_KEY)).toBe(false)
    expect(redis.strings.has(CORPUS_BACKFILL_LOCK_KEY)).toBe(false)

    // Transient error during legacy migration aborts without setting completion marker.
    await expect(
      getPublishedCorpus({
        migrateLegacyWord: async (word) => {
          if (word === 'chat') throw new Error('legacy migration timeout')
        },
      })
    ).rejects.toThrow('legacy migration timeout')
    expect(redis.strings.has(CORPUS_BACKFILL_MARKER_KEY)).toBe(false)
    expect(redis.strings.has(CORPUS_BACKFILL_LOCK_KEY)).toBe(false)

    // Successful migration invokes migrateLegacyWord once per unique legacy-only word,
    // never redundantly for already-durable `nice`, then marks completion.
    const migrated: string[] = []
    const corpus = await getPublishedCorpus({
      migrateLegacyWord: async (word) => {
        migrated.push(word)
        const lang = word === 'chat' ? 'fr' : 'en'
        const built = entry(word, [result(word, lang)])
        redis.strings.set(`entry:v1:${word}`, JSON.stringify(built))
        await recordPublishedEntry(built)
      },
    })
    expect(migrated.sort()).toEqual(['cat', 'chat'])
    expect(corpus.map(({ word }) => word).sort()).toEqual(['cat', 'chat', 'nice'])
    expect(redis.strings.has(CORPUS_BACKFILL_MARKER_KEY)).toBe(true)
  })

  test('concurrent backfill throws instead of returning an incomplete corpus, and succeeds once marker appears', async () => {
    redis.strings.set('entry:v1:chat', JSON.stringify(entry('chat', [result('chat')])))
    redis.strings.set(CORPUS_BACKFILL_LOCK_KEY, 'other-worker-token')
    expect(await backfillPublishedCorpus()).toBe(0)
    expect(redis.strings.has(CORPUS_BACKFILL_MARKER_KEY)).toBe(false)
    expect(redis.strings.get(CORPUS_BACKFILL_LOCK_KEY)).toBe('other-worker-token')

    // Readers MUST NOT receive an empty/partial corpus while backfill is held by another worker.
    await expect(getPublishedCorpus({ waitAttempts: 2, waitIntervalMs: 1 })).rejects.toThrow(
      'Corpus backfill in progress'
    )

    // When the other worker finishes and writes the marker during the poll window, read succeeds.
    await recordPublishedEntry(entry('chat', [result('chat')]))
    const originalExists = redis.exists
    let checks = 0
    redis.exists = async (key: string) => {
      if (key === CORPUS_BACKFILL_MARKER_KEY && ++checks >= 3) {
        redis.strings.set(CORPUS_BACKFILL_MARKER_KEY, '1')
      }
      return originalExists(key)
    }
    const corpus = await getPublishedCorpus({ waitAttempts: 4, waitIntervalMs: 1 })
    expect(corpus.map(({ word }) => word)).toEqual(['chat'])
  })

  test('backfill aborts without setting marker or deleting successor lock if lock lease is lost mid-scan', async () => {
    redis.strings.set('entry:v1:alpha', JSON.stringify(entry('alpha', [result('alpha')])))
    redis.strings.set('entry:v1:beta', JSON.stringify(entry('beta', [result('beta')])))
    redis.strings.set('entry:v1:gamma', JSON.stringify(entry('gamma', [result('gamma')])))
    const originalScan = redis.scan
    let scanCalls = 0
    redis.scan = async (...args) => {
      const res = await originalScan(...args)
      scanCalls++
      if (scanCalls === 1) {
        // Another worker acquires the lock after ours supposedly expired
        redis.strings.set(CORPUS_BACKFILL_LOCK_KEY, 'successor-token')
      }
      return res
    }

    await expect(backfillPublishedCorpus()).rejects.toThrow('Corpus backfill lock lost')
    expect(redis.strings.has(CORPUS_BACKFILL_MARKER_KEY)).toBe(false)
    // Atomic release must NOT delete the successor's lock
    expect(redis.strings.get(CORPUS_BACKFILL_LOCK_KEY)).toBe('successor-token')
  })

  test('backfill atomically preserves newer live meta and never resurrects a word withdrawn after mget', async () => {
    const older = entry('nice', [result('nice', 'en', { lore: 'Old lore text before retrace.' })], {
      tracedAt: '2026-12-01T00:00:00.000Z',
    })
    const newer = entry(
      'nice',
      [result('nice', 'en', { lore: 'Newer live lore text from retrace.' })],
      { tracedAt: '2026-12-05T00:00:00.000Z' }
    )
    redis.strings.set('entry:v1:nice', JSON.stringify(older))
    redis.strings.set(
      'entry:v1:withdrawn',
      JSON.stringify(entry('withdrawn', [result('withdrawn')]))
    )
    await recordPublishedEntry(newer)

    // Interleave withdrawal AFTER backfill already read `withdrawn` from mget,
    // right as the atomic Lua index write runs.
    const originalEval = redis.eval
    redis.eval = async (script: string, keys: string[], args: (string | number)[]) => {
      if (script.includes("redis.call('ZADD', wordsKey") && args[0] === 'withdrawn') {
        redis.strings.delete('entry:v1:withdrawn')
      }
      return originalEval(script, keys, args)
    }

    const corpus = await getPublishedCorpus()
    expect(corpus.map(({ word }) => word)).toEqual(['nice'])
    expect(corpus[0].lastmod).toBe('2026-12-05T00:00:00.000Z')
    expect(corpus[0].summary).toContain('Newer live lore text')
  })

  test('reconciles dirty words from failed live index writes even after backfill marker is set', async () => {
    redis.strings.set(CORPUS_BACKFILL_MARKER_KEY, '1')
    const missed = entry('missed', [result('missed', 'en')])
    redis.strings.set('entry:v1:missed', JSON.stringify(missed))
    await markCorpusWordDirty('missed')
    // Also simulate a failed withdrawal removal for a word whose durable key is gone
    await recordPublishedEntry(entry('ghost', [result('ghost', 'en')]))
    await markCorpusWordDirty('ghost')
    expect(redis.sets.get(CORPUS_DIRTY_KEY)?.size).toBe(2)

    const corpus = await getPublishedCorpus()
    expect(corpus.map(({ word }) => word)).toEqual(['missed'])
    expect(redis.sets.has(CORPUS_DIRTY_KEY)).toBe(false)
  })

  test('reconciles JSON-deserialized dirty words ("true", "false", "null") for both live writes and withdrawals', async () => {
    redis.strings.set(CORPUS_BACKFILL_MARKER_KEY, '1')
    // Live writes whose immediate index update failed: "true" and "false"
    for (const word of ['true', 'false']) {
      redis.strings.set(`entry:v1:${word}`, JSON.stringify(entry(word, [result(word, 'en')])))
      await redis.hset(CORPUS_DURREV_KEY, { [word]: `rev-${word}` })
      await markCorpusWordDirty(word)
    }
    // Withdrawn word whose immediate index removal failed: "null" (durable key absent)
    await recordPublishedEntry(entry('null', [result('null', 'en')]))
    await markCorpusWordDirty('null')

    // Confirm the test double reproduces Upstash scalar deserialization (boolean / null)
    const rawDirty = await redis.smembers(CORPUS_DIRTY_KEY)
    expect(rawDirty).toContain(true)
    expect(rawDirty).toContain(false)
    expect(rawDirty).toContain(null)

    const corpus = await getPublishedCorpus()
    expect(corpus.map(({ word }) => word).sort()).toEqual(['false', 'true'])
    expect(redis.sets.has(CORPUS_DIRTY_KEY)).toBe(false)
  })

  test('stale backfill snapshot cannot overwrite or clear dirty marker of a newer durable revision whose index write failed', async () => {
    const older = entry('nice', [result('nice', 'en', { lore: 'Stale lore from entry A.' })], {
      tracedAt: '2026-12-01T00:00:00.000Z',
    })
    const newer = entry('nice', [result('nice', 'en', { lore: 'Fresh lore from entry B.' })], {
      tracedAt: '2026-12-05T00:00:00.000Z',
    })
    redis.strings.set('entry:v1:nice', JSON.stringify(older))

    // Interleave a live write of entry B (whose index write failed, leaving it in dirty
    // with durrev = rev-B and NO entry in corpus:v1:words) AFTER backfill read entry A,
    // right before backfill submits A to ATOMIC_INDEX_WRITE_SCRIPT.
    const originalEval = redis.eval
    let injectedNewer = false
    redis.eval = async (script: string, keys: string[], args: (string | number)[]) => {
      if (!injectedNewer && script.includes("redis.call('ZADD', wordsKey") && args[0] === 'nice') {
        injectedNewer = true
        redis.strings.set('entry:v1:nice', JSON.stringify(newer))
        await redis.hset(CORPUS_DURREV_KEY, { nice: 'rev-B' })
        await redis.sadd(CORPUS_DIRTY_KEY, 'nice')
      }
      return originalEval(script, keys, args)
    }

    // Backfill rejects stale A (leaving dirty intact), then getPublishedCorpus reconciles dirty B!
    const corpus = await getPublishedCorpus()
    expect(injectedNewer).toBe(true)
    expect(corpus).toHaveLength(1)
    expect(corpus[0].lastmod).toBe('2026-12-05T00:00:00.000Z')
    expect(corpus[0].summary).toContain('Fresh lore from entry B')
    expect(redis.sets.has(CORPUS_DIRTY_KEY)).toBe(false)

    // A stale unpublishable snapshot (rev-old) cannot remove a newer publishable revision (rev-B).
    await recordPublishedEntry(entry('nice', [result('nice', 'en', { sources: [] })]), {
      requireDurable: true,
      expectedRev: 'rev-old',
    })
    expect(redis.zsets.get(CORPUS_WORDS_KEY)?.has('nice')).toBe(true)
  })

  test('reconciliation accepts an authoritative matching durable revision even when its score is lower than an obsolete index record', async () => {
    redis.strings.set(CORPUS_BACKFILL_MARKER_KEY, '1')
    // Obsolete indexed entry B with a higher tracedAt score left behind after failed withdrawal removal
    const obsoleteB = entry('nice', [result('nice', 'en', { lore: 'Obsolete entry B lore.' })], {
      tracedAt: '2026-12-10T00:00:00.000Z',
    })
    await recordPublishedEntry(obsoleteB)

    // Subsequent authoritative durable entry C with a lower timestamp and matching durrev = rev-C
    const currentC = entry(
      'nice',
      [result('nice', 'en', { lore: 'Authoritative entry C lore.' })],
      {
        tracedAt: '2026-12-02T00:00:00.000Z',
      }
    )
    redis.strings.set('entry:v1:nice', JSON.stringify(currentC))
    await redis.hset(CORPUS_DURREV_KEY, { nice: 'rev-C' })
    await redis.sadd(CORPUS_DIRTY_KEY, 'nice')

    const corpus = await getPublishedCorpus()
    expect(corpus).toHaveLength(1)
    expect(corpus[0].lastmod).toBe('2026-12-02T00:00:00.000Z')
    expect(corpus[0].summary).toContain('Authoritative entry C lore')
    expect(redis.sets.has(CORPUS_DIRTY_KEY)).toBe(false)
  })

  test('rethrows Redis failures so cached snapshots survive, and is empty without Redis', async () => {
    currentRedis = failing()
    await expect(getPublishedCorpus()).rejects.toThrow('redis down')
    await expect(getPublishedWordsByLanguage('en')).rejects.toThrow('redis down')
    currentRedis = null
    expect(await getPublishedCorpus()).toEqual([])
  })

  test('batch language lookup uses one HMGET and fails open', async () => {
    await recordPublishedEntry(entry('chat', [result('chat'), result('chat', 'fr')]))
    redis.calls.length = 0
    const languages = await getPublishedLanguagesBatch([' Chat ', 'absent', 'chat'])
    expect([...languages]).toEqual([['chat', ['en', 'fr']]])
    expect(redis.calls).toEqual(['hmget'])
    expect((await getPublishedLanguagesBatch(['absent'])).size).toBe(0)
    currentRedis = failing()
    expect((await getPublishedLanguagesBatch(['chat'])).size).toBe(0)
    expect(await getReverseRelatedWords('chat', 'fr')).toEqual([])
    expect(await getFeaturedPublishedWords([{ word: 'chat' }])).toEqual([])
    currentRedis = null
    expect((await getPublishedLanguagesBatch(['chat'])).size).toBe(0)
  })

  test('reverse relationships exclude self, deduplicate, and honour the limit', async () => {
    redis.sets.set(
      reverseKey('fr', 'chef'),
      new Set([
        'chef\tfr',
        'chef\ten',
        'chief\ten',
        'chief\ten',
        'bad\tzz',
        'a\nb\ten',
        'kerchief\ten',
      ])
    )
    expect(await getReverseRelatedWords('Chef', 'fr')).toEqual([
      { word: 'chef', language: 'en' },
      { word: 'chief', language: 'en' },
      { word: 'kerchief', language: 'en' },
    ])
    expect(await getReverseRelatedWords('chef', 'fr', 1)).toEqual([
      { word: 'chef', language: 'en' },
    ])
  })

  test('featured words prefer published picks, then recent words across languages', async () => {
    const add = (word: string, language: LanguageCode, minute: number) =>
      recordPublishedEntry(
        entry(word, [result(word, language)], {
          tracedAt: new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(),
        })
      )
    await add('nice', 'en', 1)
    await add('cat', 'en', 2)
    await add('dog', 'en', 3)
    await add('chat', 'fr', 4)
    await add('津波', 'ja', 5)
    await add('gatto', 'it', 6)
    const featured = await getFeaturedPublishedWords(
      [{ word: 'absent' }, { word: 'nice' }, { word: 'chat', language: 'en' }],
      4
    )
    expect(featured[0]).toMatchObject({ word: 'nice', language: 'en', primaryLanguage: 'en' })
    expect(featured[0].summary).toContain('nice has a documented history')
    expect(featured.map(({ word }) => word)).toEqual(['nice', 'gatto', '津波', 'chat'])
    await recordPublishedEntry(
      entry('bilingual', [result('bilingual', 'en'), result('bilingual', 'fr')])
    )
    const secondaryFeatured = await getFeaturedPublishedWords(
      [{ word: 'bilingual', language: 'fr' }],
      1
    )
    expect(secondaryFeatured).toEqual([
      { word: 'bilingual', language: 'fr', primaryLanguage: 'en' },
    ])
    expect((await getFeaturedPublishedWords([], 6)).map(({ word }) => word)).toEqual([
      'gatto',
      '津波',
      'chat',
      'dog',
      'cat',
      'nice',
    ])
  })
})
