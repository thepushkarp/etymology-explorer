import { beforeEach, describe, expect, mock, test } from 'bun:test'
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
    smembers: track('smembers', async (key: string) => [...(sets.get(key) ?? [])]),
  }
}

type CorpusRedis = ReturnType<typeof createCorpusRedis>
let currentRedis: CorpusRedis | Record<string, unknown> | null = null
mock.module('@/lib/redis', () => ({ getRedis: () => currentRedis }))

const {
  CORPUS_META_KEY,
  CORPUS_WORDS_KEY,
  MAX_REVERSE_KEYS_PER_ENTRY,
  getFeaturedPublishedWords,
  getPublishableLanguages,
  getPublishedCorpus,
  getPublishedLanguagesBatch,
  getPublishedWordsByLanguage,
  getReverseRelatedWords,
  isPublishableResult,
  recordPublishedEntry,
  removePublishedEntry,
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
    // A failed sibling language does not make the successful history provisional.
    expect(isPublishableResult(value, { incomplete: true, researchIncomplete: false })).toBe(true)
  })

  test('keeps entry language order and drops mismatched or unpublishable languages', () => {
    const value = entry('chat', [
      result('chat'),
      result('chat', 'fr'),
      result('chat', 'it', { sources: [] }),
    ])
    expect(getPublishableLanguages(value)).toEqual(['en', 'fr'])
    expect(
      getPublishableLanguages({ ...value, entries: { ...value.entries, en: result('other') } })
    ).toEqual(['fr'])
    expect(getPublishableLanguages({ ...value, researchIncomplete: true })).toEqual([])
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
            { stage: 'Proto-Indo-European', form: '*kaput', isReconstructed: true },
            { stage: 'Latin', form: 'caput' },
            { stage: 'French', form: 'Chef' },
            { stage: 'French', form: 'tête', confidence: 'low' },
            { stage: 'English', form: 'chef' },
          ]),
        }),
        result('chef', 'fr', { transliteration: '' }),
      ],
      { tracedAt: '2026-12-05T10:00:00.000Z' }
    )
    await recordPublishedEntry(chef)
    expect(redis.zsets.get(CORPUS_WORDS_KEY)?.get('chef')).toBe(Date.parse(chef.tracedAt))
    const meta = JSON.parse(redis.hashes.get(CORPUS_META_KEY)!.get('chef')!)
    expect(meta).toMatchObject({
      languages: ['en', 'fr'],
      primaryLanguage: 'en',
      lastmod: '2026-12-05T10:00:00.000Z',
    })
    expect(meta.summary).toContain('chef has a documented history')
    // Only the attested French stage in a supported language is indexed; the
    // English self-stage, Latin, reconstructed and low-confidence forms are not.
    expect([...redis.sets.keys()]).toEqual([reverseKey('fr', 'chef')])
    expect(await getReverseRelatedWords('chef', 'fr')).toEqual([{ word: 'chef', language: 'en' }])
    expect(await getReverseRelatedWords('chef', 'en')).toEqual([])
  })

  test('re-indexing replaces stale relationships, and unpublishable entries leave the index', async () => {
    const first = entry('nice', [
      result('nice', 'en', { ancestryGraph: lineage([{ stage: 'French', form: 'nice' }]) }),
    ])
    await recordPublishedEntry(first)
    expect(redis.sets.has(reverseKey('fr', 'nice'))).toBe(true)
    await recordPublishedEntry(
      entry('nice', [
        result('nice', 'en', { ancestryGraph: lineage([{ stage: 'Spanish', form: 'necio' }]) }),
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
    expect(featured[0]).toMatchObject({ word: 'nice', language: 'en' })
    expect(featured[0].summary).toContain('nice has a documented history')
    expect(featured.map(({ word }) => word)).toEqual(['nice', 'gatto', '津波', 'chat'])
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
