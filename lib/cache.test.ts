import { validateHeaderValue } from 'node:http'
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { EtymologyResult, WordEntry } from './types'
import type { SpellingProof } from './cache'
import { CONFIG } from './config'
import { pronunciationKey } from './pronunciation'
import { etymologyResult } from './testSupport/etymologyResult'

interface FakeRedis {
  set: ReturnType<typeof mock>
  get: ReturnType<typeof mock>
  exists: ReturnType<typeof mock>
  scan: ReturnType<typeof mock>
  del: ReturnType<typeof mock>
  zadd: ReturnType<typeof mock>
  zrem: ReturnType<typeof mock>
  hset: ReturnType<typeof mock>
  hdel: ReturnType<typeof mock>
  sadd: ReturnType<typeof mock>
  srem: ReturnType<typeof mock>
  eval?: ReturnType<typeof mock>
}
let currentRedis: FakeRedis | null = null
const revalidateTagMock = mock(() => undefined)
const afterMock = mock((task: () => void) => task())
mock.module('@/lib/redis', () => ({ getRedis: () => currentRedis }))
mock.module('next/cache', () => ({
  unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
  revalidateTag: revalidateTagMock,
}))
const realNextServer = await import('next/server')
mock.module('next/server', () => ({ ...realNextServer, after: afterMock }))
const {
  cacheAudio,
  cacheEntry,
  cacheNegative,
  EntryReadError,
  etymologyWordTag,
  getCachedAudio,
  getCachedEntriesBatch,
  getCachedEntry,
  getNegativeCache,
  upgradeLegacyEntry,
  getCachedSpellingEntry,
  mergeEntrySpellings,
  spellingMetadata,
  publishSpellingAliases,
  WITHDRAWN_TOMBSTONE_PREFIX,
  withdrawPublishedEntry,
} = await import('./cache')
const { CORPUS_DIRTY_KEY, CORPUS_DURREV_KEY, CORPUS_META_KEY, CORPUS_WORDS_KEY } =
  await import('./corpusIndex')

const RESULT = etymologyResult({ word: 'nice', definition: 'Pleasant.', lore: 'An old story.' })
function entry(result: EtymologyResult = RESULT, fields: Partial<WordEntry> = {}): WordEntry {
  return {
    word: result.word,
    languages: [result.language],
    entries: { [result.language]: result },
    otherLanguages: [],
    tracedAt: new Date().toISOString(),
    revision: CONFIG.pipelineRevision,
    ...fields,
  }
}
function fakeRedis(overrides: Partial<FakeRedis> = {}): FakeRedis {
  return {
    set: mock(async () => 'OK'),
    get: mock(async () => null),
    exists: mock(async () => 0),
    scan: mock(async () => ['0', []]),
    del: mock(async () => 1),
    zadd: mock(async () => 1),
    zrem: mock(async () => 1),
    hset: mock(async () => 1),
    hdel: mock(async () => 1),
    sadd: mock(async () => 1),
    srem: mock(async () => 1),
    ...overrides,
  }
}
beforeEach(() => {
  revalidateTagMock.mockClear()
  afterMock.mockClear()
  currentRedis = null
})
afterEach(() => {
  currentRedis = null
})
afterAll(() => {
  currentRedis = null
})

describe('durable entries', () => {
  test('rōmaji aliases require reading proof and preserve the independent English spelling', async () => {
    const verifiedAt = new Date().toISOString()
    const proof: SpellingProof = {
      word: 'sayonara',
      targetWord: 'さよなら',
      language: 'ja',
      kind: 'romanization',
      readingEvidence: 'さよなら has the source reading sayonara',
      sourceUrl: 'https://en.wiktionary.org/wiki/さよなら',
      verifiedAt,
      terminal: {
        word: 'さよなら',
        sourceUrl: 'https://en.wiktionary.org/wiki/さよなら',
        verifiedAt,
      },
    }
    const japanese = mergeEntrySpellings(
      entry(etymologyResult({ word: 'さよなら', language: 'ja', definition: 'Goodbye.' })),
      [spellingMetadata([proof])]
    )
    const english = entry(etymologyResult({ word: 'sayonara', language: 'en' }))
    const values = new Map<string, unknown>()
    currentRedis = fakeRedis({
      get: mock(async (key: string) => values.get(key) ?? null),
      set: mock(async (key: string, value: unknown) => {
        values.set(key, structuredClone(value))
        return 'OK'
      }),
    })
    await cacheEntry(japanese.word, japanese)
    await cacheEntry(english.word, english)
    await publishSpellingAliases(japanese, [proof])
    expect((await getCachedSpellingEntry('sayonara', 'ja'))?.word).toBe('さよなら')
    expect(await getCachedSpellingEntry('sayonara', 'en')).toBeNull()
    expect(await getCachedSpellingEntry('sayonara')).toBeNull()
    expect((await getCachedEntry('sayonara'))?.entry.entries.en?.word).toBe('sayonara')
    values.set('entry-alias:v1:ja:sayonara', { word: 'さよなら', revision: 1, proofs: [proof] })
    expect(await getCachedSpellingEntry('sayonara', 'ja')).toBeNull()
    expect((await getCachedEntry('さよなら'))?.entry.word).toBe('さよなら')
    values.set('entry-alias:v1:ja:sayonara', {
      word: 'さよなら',
      revision: 2,
      proofs: [{ ...proof, readingEvidence: undefined }],
    })
    expect(await getCachedSpellingEntry('sayonara', 'ja')).toBeNull()
  })

  test('spelling redirects require fresh source and terminal proof, membership, and language scope', async () => {
    const verifiedAt = new Date(Date.now() - 1000).toISOString()
    const proof: SpellingProof = {
      word: 'つなみ',
      targetWord: '津波',
      language: 'ja',
      kind: 'spelling',
      sourceUrl: 'https://en.wiktionary.org/wiki/つなみ',
      verifiedAt,
      terminal: { word: '津波', sourceUrl: 'https://en.wiktionary.org/wiki/津波', verifiedAt },
    }
    const owner = mergeEntrySpellings(
      entry(etymologyResult({ word: '津波', language: 'ja', definition: 'Tsunami.' })),
      [spellingMetadata([proof])]
    )
    const values = new Map<string, unknown>()
    currentRedis = fakeRedis({
      get: mock(async (key: string) => values.get(key) ?? null),
      set: mock(async (key: string, value: unknown) => {
        values.set(key, structuredClone(value))
        return 'OK'
      }),
    })
    await cacheEntry(owner.word, owner)
    await publishSpellingAliases(owner, [proof])
    expect((await getCachedSpellingEntry('つなみ', 'ja'))?.entry.word).toBe('津波')
    expect(revalidateTagMock).toHaveBeenCalledWith(etymologyWordTag('つなみ'), { expire: 0 })
    expect((await getCachedSpellingEntry('つなみ'))?.word).toBe('津波')
    values.delete('entry:v1:津波')
    currentRedis.get.mockClear()
    expect(await getCachedSpellingEntry('つなみ', 'ja')).toBeNull()
    expect(currentRedis.get.mock.calls.some(([key]) => String(key).startsWith('etymology:'))).toBe(
      false
    )
    values.set('entry:v1:津波', owner)
    values.set('etymology:v2.7:つなみ', etymologyResult({ word: 'つなみ', language: 'en' }))
    expect(await getCachedSpellingEntry('つなみ')).toBeNull()
    expect((await getCachedSpellingEntry('つなみ', 'ja'))?.word).toBe('津波')
    expect(await getCachedSpellingEntry('つなみ', 'en')).toBeNull()
    values.set('entry:v1:津波', { ...owner, spellings: [] })
    expect(await getCachedSpellingEntry('つなみ', 'ja')).toBeNull()
    values.set('entry:v1:津波', owner)
    const old = new Date(Date.now() - (CONFIG.sourceCacheTTL + 1) * 1000).toISOString()
    values.set('entry-alias:v1:ja:つなみ', {
      word: '津波',
      revision: 1,
      proofs: [{ ...proof, terminal: { ...proof.terminal, verifiedAt: old } }],
    })
    expect(await getCachedSpellingEntry('つなみ', 'ja')).toBeNull()
    values.set('entry:v1:津波', {
      ...owner,
      spellings: owner.spellings!.map((spelling) => ({ ...spelling, verifiedAt: old })),
    })
    expect((await getCachedEntry('津波'))?.entry.spellings).toEqual([])
    await cacheEntry('津波', { ...owner, spellings: [] })
    expect(revalidateTagMock).toHaveBeenLastCalledWith(etymologyWordTag('つなみ'), { expire: 0 })
  })
  test('keeps complete and incomplete traces without expiry and invalidates one word tag', async () => {
    currentRedis = fakeRedis()
    const value = entry()
    await cacheEntry('  NiCe ', value, { incomplete: true })
    expect(currentRedis.set).toHaveBeenCalledWith('entry:v1:nice', { ...value, incomplete: true })
    expect(currentRedis.set.mock.calls[0]).toHaveLength(2)
    expect(revalidateTagMock).toHaveBeenCalledWith('etymology-word:nice', { expire: 0 })
    expect(etymologyWordTag('cafe\u0301')).toBe('etymology-word:caf%C3%A9')
    await cacheEntry('nice', value)
    expect(currentRedis.set).toHaveBeenLastCalledWith('entry:v1:nice', value)
  })

  test('indexes publishable entries after the durable write and tolerates index failures', async () => {
    const sourced = etymologyResult({
      word: 'nice',
      definition: 'Pleasant.',
      lore: 'From Old French nice, from Latin nescius.',
      sources: [{ name: 'wiktionary', url: 'https://en.wiktionary.org/wiki/nice', word: 'nice' }],
    })
    currentRedis = fakeRedis()
    const value = entry(sourced)
    await cacheEntry('nice', value)
    expect(currentRedis.zadd).toHaveBeenCalledWith(CORPUS_WORDS_KEY, {
      score: Date.parse(value.tracedAt),
      member: 'nice',
    })
    expect(currentRedis.hset).toHaveBeenCalledWith(CORPUS_META_KEY, {
      nice: expect.stringContaining('"primaryLanguage":"en"'),
    })
    // A provisional retrace remains durable but leaves the published index.
    currentRedis = fakeRedis()
    await cacheEntry('nice', { ...value, researchIncomplete: true }, { incomplete: true })
    expect(currentRedis.set).toHaveBeenCalledWith('entry:v1:nice', {
      ...value,
      researchIncomplete: true,
      incomplete: true,
    })
    expect(currentRedis.zadd).not.toHaveBeenCalled()
    expect(currentRedis.zrem).toHaveBeenCalledWith(CORPUS_WORDS_KEY, 'nice')
    expect(currentRedis.hdel).toHaveBeenCalledWith(CORPUS_META_KEY, 'nice')
    currentRedis = fakeRedis({
      zadd: mock(async () => {
        throw new Error('index down')
      }),
    })
    await expect(cacheEntry('nice', value)).resolves.toBeUndefined()
    expect(currentRedis.set).toHaveBeenCalledWith('entry:v1:nice', value)
    expect(currentRedis.del).toHaveBeenCalledWith(`${WITHDRAWN_TOMBSTONE_PREFIX}nice`)
    expect(currentRedis.sadd).toHaveBeenCalledWith(CORPUS_DIRTY_KEY, 'nice')
    expect(revalidateTagMock).toHaveBeenLastCalledWith('etymology-word:nice', { expire: 0 })
  })

  test('explicit withdrawal sets persistent tombstone, deletes durable and legacy keys, leaves the index, and always revalidates', async () => {
    currentRedis = fakeRedis()
    await withdrawPublishedEntry(' NiCe ')
    expect(currentRedis.set).toHaveBeenCalledWith(`${WITHDRAWN_TOMBSTONE_PREFIX}nice`, '1')
    expect(currentRedis.del).toHaveBeenCalledWith(
      'entry:v1:nice',
      'etymology:v2.7:nice',
      'etymology:beta:v9:it:nice',
      'etymology:beta:v9:es:nice',
      'etymology:beta:v9:fr:nice',
      'etymology:beta:v9:pt:nice',
      'etymology:beta:v9:hi:nice',
      'etymology:beta:v9:ur:nice',
      'etymology:beta:v9:sa:nice',
      'etymology:beta:v9:ja:nice'
    )
    expect(currentRedis.zrem).toHaveBeenCalledWith(CORPUS_WORDS_KEY, 'nice')
    expect(currentRedis.hdel).toHaveBeenCalledWith(CORPUS_META_KEY, 'nice')
    expect(revalidateTagMock).toHaveBeenCalledWith('etymology-word:nice', { expire: 0 })
    expect(revalidateTagMock).toHaveBeenCalledWith('traced-words', { expire: 0 })

    // A withdrawn word with pre-existing legacy keys must not resurrect on getCachedEntry().
    const store = new Map<string, unknown>([
      ['entry:v1:nice', entry()],
      ['etymology:v2.7:nice', RESULT],
      ['etymology:beta:v9:fr:nice', etymologyResult({ word: 'nice', language: 'fr' })],
    ])
    currentRedis = fakeRedis({
      get: mock(async (key: string) => store.get(key) ?? null),
      set: mock(async (key: string, value: unknown) => {
        store.set(key, value)
        return 'OK'
      }),
      exists: mock(async (key: string) => (store.has(key) ? 1 : 0)),
      del: mock(async (...keys: string[]) => {
        let count = 0
        for (const key of keys) if (store.delete(key)) count++
        return count
      }),
    })
    await withdrawPublishedEntry('nice')
    expect(await getCachedEntry('nice')).toBeNull()
    expect(store.has('entry:v1:nice')).toBe(false)
    expect(store.has(`${WITHDRAWN_TOMBSTONE_PREFIX}nice`)).toBe(true)

    // Atomic Lua store verifying:
    // (a) #43 Blocker 3: atomic withdrawal tombstone + deletion prevents an in-flight legacy read
    //     from resurrecting a withdrawn entry even when interleaved with live publication;
    // (b) #43 Blocker 1: a delayed withdrawal's removePublishedEntry({ requireAbsent: true })
    //     never strips a word that was republished in the meantime.
    const strings = new Map<string, unknown>([['etymology:v2.7:nice', RESULT]])
    const hashes = new Map<string, Map<string, string>>()
    const zsets = new Map<string, Map<string, number>>()
    const sets = new Map<string, Set<string>>()
    let withdrewMidMigration = false
    let republishedMidWithdraw = false
    const sourcedEntry = entry(
      etymologyResult({
        word: 'nice',
        definition: 'Pleasant.',
        lore: 'From Old French nice, from Latin nescius.',
        sources: [{ name: 'wiktionary', url: 'https://en.wiktionary.org/wiki/nice', word: 'nice' }],
      })
    )

    const evalAtomic = async (script: string, keys: string[], args: (string | number)[]) => {
      // MIGRATE_LEGACY_ENTRY_SCRIPT
      if (
        script.includes(
          "if redis.call('EXISTS', KEYS[1]) == 1 or redis.call('EXISTS', KEYS[2]) == 1"
        )
      ) {
        if (!withdrewMidMigration) {
          withdrewMidMigration = true
          await withdrawPublishedEntry('nice')
        }
        if (strings.has(keys[0]) || strings.has(keys[1])) return 0
        strings.set(keys[0], JSON.parse(String(args[0])))
        const durrev = hashes.get(keys[2]) ?? new Map<string, string>()
        durrev.set(String(args[1]), String(args[2]))
        hashes.set(keys[2], durrev)
        const dirty = sets.get(keys[3]) ?? new Set<string>()
        dirty.add(String(args[1]))
        sets.set(keys[3], dirty)
        return 1
      }
      // WRITE_DURABLE_ENTRY_SCRIPT
      if (
        script.includes("redis.call('DEL', KEYS[2])") &&
        script.includes("redis.call('HSET', KEYS[3]")
      ) {
        strings.set(keys[0], JSON.parse(String(args[0])))
        strings.delete(keys[1])
        const durrev = hashes.get(keys[2]) ?? new Map<string, string>()
        durrev.set(String(args[1]), String(args[2]))
        hashes.set(keys[2], durrev)
        const dirty = sets.get(keys[3]) ?? new Set<string>()
        dirty.add(String(args[1]))
        sets.set(keys[3], dirty)
        return 1
      }
      // WITHDRAW_DURABLE_ENTRY_SCRIPT
      if (
        script.includes("redis.call('SET', KEYS[1], '1')") &&
        script.includes('for i = 4, #KEYS')
      ) {
        strings.set(keys[0], '1')
        for (let i = 3; i < keys.length; i++) strings.delete(keys[i])
        hashes.get(keys[1])?.delete(String(args[0]))
        const dirty = sets.get(keys[2]) ?? new Set<string>()
        dirty.add(String(args[0]))
        sets.set(keys[2], dirty)
        return 1
      }
      // ATOMIC_INDEX_WRITE_SCRIPT
      if (script.includes("redis.call('ZADD', wordsKey")) {
        const [wordsKey, metaKey, , durableKey, dirtyKey, durrevKey] = keys
        const word = String(args[0])
        const score = Number(args[1])
        const metaJson = String(args[2])
        const requireDurable = String(args[3]) === '1'
        const expectedRev = String(args[5])
        if (requireDurable && !strings.has(durableKey)) return 0
        const currentRev = hashes.get(durrevKey)?.get(word) ?? null
        if (expectedRev !== '' && currentRev !== expectedRev) return 0
        const zset = zsets.get(wordsKey) ?? new Map<string, number>()
        zset.set(word, score)
        zsets.set(wordsKey, zset)
        const meta = hashes.get(metaKey) ?? new Map<string, string>()
        meta.set(word, metaJson)
        hashes.set(metaKey, meta)
        sets.get(dirtyKey)?.delete(word)
        return 1
      }
      // ATOMIC_INDEX_REMOVE_SCRIPT
      if (script.includes("redis.call('ZREM', wordsKey")) {
        const [wordsKey, metaKey, , dirtyKey, durableKey] = keys
        const word = String(args[0])
        const requireAbsent = String(args[2]) === '1'
        if (republishedMidWithdraw && !strings.has(durableKey)) {
          // Simulate a live republication landing AFTER withdraw deleted keys, right BEFORE
          // the delayed withdrawal executes its index removal.
          republishedMidWithdraw = false
          await cacheEntry('nice', sourcedEntry)
        }
        if (requireAbsent && strings.has(durableKey)) return 0
        zsets.get(wordsKey)?.delete(word)
        hashes.get(metaKey)?.delete(word)
        sets.get(dirtyKey)?.delete(word)
        return 1
      }
      throw new Error(`Unexpected script: ${script}`)
    }

    currentRedis = fakeRedis({
      get: mock(async (key: string) => strings.get(key) ?? null),
      exists: mock(async (key: string) => (strings.has(key) ? 1 : 0)),
      eval: mock(evalAtomic),
    })

    // In-flight legacy migration aborted by atomic withdrawal tombstone
    expect(await getCachedEntry('nice')).toBeNull()
    expect(withdrewMidMigration).toBe(true)
    expect(strings.has('entry:v1:nice')).toBe(false)
    expect(strings.get(`${WITHDRAWN_TOMBSTONE_PREFIX}nice`)).toBe('1')

    // Explicit new live trace atomically clears tombstone, sets durrev, and publishes
    await cacheEntry('nice', sourcedEntry)
    expect(strings.has(`${WITHDRAWN_TOMBSTONE_PREFIX}nice`)).toBe(false)
    expect(hashes.get(CORPUS_DURREV_KEY)?.has('nice')).toBe(true)
    expect(zsets.get(CORPUS_WORDS_KEY)?.has('nice')).toBe(true)
    expect((await getCachedEntry('nice'))?.entry.word).toBe('nice')

    // Delayed withdrawal whose removal runs AFTER an interleaved republication must NOT strip
    // the newly republished word from the corpus index!
    republishedMidWithdraw = true
    await withdrawPublishedEntry('nice')
    expect(strings.has('entry:v1:nice')).toBe(true)
    expect(zsets.get(CORPUS_WORDS_KEY)?.has('nice')).toBe(true)
    expect(hashes.get(CORPUS_META_KEY)?.has('nice')).toBe(true)

    // If index removal throws after durable+legacy deletion succeeded, revalidation still runs
    // and the word is marked dirty for reconciliation.
    revalidateTagMock.mockClear()
    currentRedis = fakeRedis({
      zrem: mock(async () => {
        throw new Error('index down')
      }),
    })
    await expect(withdrawPublishedEntry('nice')).rejects.toThrow(
      'Could not withdraw entry "nice": index down'
    )
    expect(currentRedis.sadd).toHaveBeenCalledWith(CORPUS_DIRTY_KEY, 'nice')
    expect(revalidateTagMock).toHaveBeenCalledWith('etymology-word:nice', { expire: 0 })
    expect(revalidateTagMock).toHaveBeenCalledWith('traced-words', { expire: 0 })

    revalidateTagMock.mockClear()
    currentRedis = fakeRedis({
      del: mock(async () => {
        throw new Error('redis down')
      }),
    })
    await expect(withdrawPublishedEntry('nice')).rejects.toThrow(
      'Could not withdraw entry "nice": redis down'
    )
    expect(revalidateTagMock).not.toHaveBeenCalled()
    currentRedis = null
    await expect(withdrawPublishedEntry('nice')).rejects.toThrow('Redis is not configured')
  })

  test('serves old revisions and dates as stale, and short-retries incomplete entries', async () => {
    const fresh = entry()
    const values = [
      [fresh, false],
      [entry(RESULT, { revision: 0 }), true],
      [entry(RESULT, { tracedAt: new Date(Date.now() - 91 * 86400_000).toISOString() }), true],
      [entry(RESULT, { incomplete: true }), false],
      [
        entry(RESULT, {
          researchIncomplete: false,
          freshnessAt: new Date(Date.now() - 301_000).toISOString(),
        }),
        false,
      ],
      [
        entry(RESULT, {
          researchIncomplete: true,
          incomplete: true,
          freshnessAt: new Date(Date.now() - 301_000).toISOString(),
        }),
        true,
      ],
      [entry(RESULT, { freshnessAt: new Date(Date.now() - 91 * 86400_000).toISOString() }), true],
      [
        entry(RESULT, { incomplete: true, tracedAt: new Date(Date.now() - 301_000).toISOString() }),
        true,
      ],
    ] as const
    for (const [value, stale] of values) {
      currentRedis = fakeRedis({ get: mock(async () => value) })
      expect(await getCachedEntry(' NICE ')).toEqual({ entry: value, stale })
      expect(currentRedis.set).not.toHaveBeenCalled()
    }
  })

  test('validates spelling, nested language identity and required result fields', async () => {
    for (const value of [
      entry({ ...RESULT, word: 'other' }),
      { ...entry(), word: 'other' },
      entry({ ...RESULT, language: 'fr' }, { languages: ['en'] }),
      { word: 'nice' },
    ]) {
      currentRedis = fakeRedis({ get: mock(async () => value) })
      expect(await getCachedEntry('nice')).toBeNull()
    }
    const accented = entry({ ...RESULT, word: 'café' })
    currentRedis = fakeRedis({ get: mock(async () => accented) })
    expect((await getCachedEntry('cafe\u0301'))?.entry.word).toBe('café')
  })

  test('keeps word cache tags HTTP-header-safe and within 256 ASCII bytes', () => {
    const long = 'あ'.repeat(27)
    const tag = etymologyWordTag(long)
    expect(tag).toMatch(/^etymology-word:sha256:[0-9a-f]{64}$/)
    expect(etymologyWordTag(` ${long} `)).toBe(tag)
    const fits = 'あ'.repeat(26)
    expect(etymologyWordTag(fits)).toBe(`etymology-word:${encodeURIComponent(fits)}`)
    expect(etymologyWordTag('ワイフ')).toBe('etymology-word:%E3%83%AF%E3%82%A4%E3%83%95')
    expect(etymologyWordTag('red herring')).toBe('etymology-word:red%20herring')
    for (const sample of [
      'nice',
      'ワイフ',
      'つなみ',
      'नमस्ते',
      'اردو',
      'café',
      'cafe\u0301',
      'red herring',
      "l'état",
      fits,
      long,
      'あ'.repeat(81),
    ]) {
      const value = etymologyWordTag(sample)
      expect(Buffer.byteLength(value, 'utf8')).toBeLessThanOrEqual(256)
      expect(value).toMatch(/^[\x21-\x7e]+$/)
      expect(value).not.toContain(',')
      expect(() => validateHeaderValue('vercel-cache-tag', value)).not.toThrow()
    }
  })

  test('reports a failed read only when asked, so a miss stays a miss', async () => {
    currentRedis = fakeRedis({
      get: mock(async () => {
        throw new Error('redis down')
      }),
    })
    expect(await getCachedEntry('nice')).toBeNull()
    await expect(getCachedEntry('nice', { throwOnReadError: true })).rejects.toBeInstanceOf(
      EntryReadError
    )
    currentRedis = fakeRedis()
    expect(await getCachedEntry('nice', { throwOnReadError: true })).toBeNull()
  })

  test('restores failed languages separately from successful entries', async () => {
    const value = entry(RESULT, {
      incomplete: true,
      failedLanguages: {
        fr: {
          kind: 'transient',
          message: 'The source is temporarily unavailable.',
          retryAt: new Date(Date.now() + 300_000).toISOString(),
        },
      },
    })
    currentRedis = fakeRedis({ get: mock(async () => value) })
    expect((await getCachedEntry('nice'))?.entry).toEqual(value)
    expect(value.languages).toEqual(['en'])
    currentRedis.get.mockImplementation(async () => ({
      ...value,
      failedLanguages: { fr: { ...value.failedLanguages!.fr, retryAt: 'later' } },
    }))
    expect(await getCachedEntry('nice')).toBeNull()
  })

  test('does not invalidate after failed writes, and tolerates absent request scope', async () => {
    currentRedis = fakeRedis({
      set: mock(async () => {
        throw new Error('redis down')
      }),
    })
    await expect(cacheEntry('nice', entry())).rejects.toThrow(
      'Could not store entry "nice": redis down'
    )
    expect(revalidateTagMock).not.toHaveBeenCalled()
    currentRedis = fakeRedis()
    afterMock.mockImplementationOnce(() => {
      throw new Error('no request scope')
    })
    await expect(cacheEntry('nice', entry())).resolves.toBeUndefined()
    currentRedis = null
    expect(await getCachedEntry('nice')).toBeNull()
    await expect(cacheEntry('nice', entry())).rejects.toThrow('Redis is not configured')
  })
})

describe('legacy entry migration', () => {
  test('recovers the original English cache shape without language or history fields', () => {
    const legacy: Record<string, unknown> = { ...RESULT, examples: ['A nice day.'] }
    delete legacy.language
    delete legacy.histories
    delete legacy.primaryHistoryId
    const upgraded = upgradeLegacyEntry('nice', { en: legacy })!
    expect(upgraded.entries.en?.language).toBe('en')
    expect(upgraded.entries.en?.histories[0]).toMatchObject({
      entryKind: 'unresolved',
      lore: RESULT.lore,
      ancestryGraph: RESULT.ancestryGraph,
      examples: [{ text: 'A nice day.' }],
    })
    expect(upgraded.entries.en?.primaryHistoryId).toBe(upgraded.entries.en?.histories[0].id)
    expect(legacy).not.toHaveProperty('language')
    expect(upgradeLegacyEntry('nice', { en: { ...legacy, word: 'other' } })).toBeNull()
  })

  test('purely converts paired prose and examples throughout independent histories', () => {
    const italian = etymologyResult({
      language: 'it',
      word: 'nice',
      definition: 'An Italian word.',
    })
    const paired = {
      ...italian,
      definition: { en: 'An Italian word.', local: 'Una parola.' },
      lore: { en: 'English story.', local: 'Storia.' },
      examples: [{ en: 'An example.', local: 'Un esempio.' }],
      histories: italian.histories.map((history) => ({
        ...history,
        lore: { en: 'History story.', local: 'Storia della parola.' },
        examples: [{ en: 'Another example.', local: 'Un altro esempio.' }],
      })),
    }
    const english = { ...RESULT, examples: ['A nice day.'] }
    const snapshot = structuredClone(paired)
    const upgraded = upgradeLegacyEntry(' NICE ', {
      en: english,
      it: paired,
      fr: { broken: true },
    })!
    expect(upgraded.languages).toEqual(['en', 'it'])
    expect(upgraded.revision).toBe(0)
    expect(upgraded.entries.en?.examples).toEqual([{ text: 'A nice day.' }])
    expect(upgraded.entries.it?.lore).toBe('English story.')
    expect(upgraded.entries.it?.examples).toEqual([
      { text: 'Un esempio.', translation: 'An example.' },
    ])
    expect(upgraded.entries.it?.histories[0].examples).toEqual([
      { text: 'Un altro esempio.', translation: 'Another example.' },
    ])
    expect(paired).toEqual(snapshot)
    expect(upgradeLegacyEntry('nice', { it: RESULT, en: { ...RESULT, word: 'other' } })).toBeNull()
  })

  test('lazily writes a durable stale entry without overwriting a competing trace', async () => {
    currentRedis = fakeRedis({
      get: mock(async (key: string) => (key === 'etymology:v2.7:nice' ? RESULT : null)),
    })
    const migrated = await getCachedEntry('nice')
    expect(migrated?.stale).toBe(true)
    expect(migrated?.entry.languages).toEqual(['en'])
    expect(currentRedis.set).toHaveBeenCalledWith('entry:v1:nice', migrated?.entry, { nx: true })
    const fresh = entry()
    let reads = 0
    currentRedis = fakeRedis({
      get: mock(async (key: string) =>
        key === 'entry:v1:nice'
          ? ++reads > 1
            ? fresh
            : null
          : key === 'etymology:v2.7:nice'
            ? RESULT
            : null
      ),
      set: mock(async () => null),
    })
    expect(await getCachedEntry('nice')).toEqual({ entry: fresh, stale: false })
  })

  test('serves successful legacy siblings but retries migration after a failed sibling read', async () => {
    currentRedis = fakeRedis({
      get: mock(async (key: string) => {
        if (key === 'etymology:beta:v9:it:nice') throw new Error('temporary read failure')
        return key === 'etymology:v2.7:nice' ? RESULT : null
      }),
    })
    expect((await getCachedEntry('nice'))?.entry.languages).toEqual(['en'])
    expect(currentRedis.set).not.toHaveBeenCalled()
  })
})

describe('independent negative and audio caches', () => {
  test('isolates Auto negatives from hints and preserves durable entries on failed retraces', async () => {
    currentRedis = fakeRedis()
    await cacheNegative(' NICE ', 'no_sources')
    await cacheNegative('nice', 'no_sources', 'fr')
    expect(currentRedis.set.mock.calls.map((call) => call[0])).toEqual([
      'neg:v11:nice',
      'neg:v11:hint:fr:nice',
    ])
    await getNegativeCache(' NICE ')
    await getNegativeCache('nice', 'en')
    expect(currentRedis.get).toHaveBeenCalledWith('neg:v11:nice')
    expect(currentRedis.get).toHaveBeenCalledWith('neg:v11:hint:en:nice')
    currentRedis = fakeRedis({ exists: mock(async () => 1) })
    await cacheNegative('nice', 'no_sources')
    expect(currentRedis.set).not.toHaveBeenCalled()
    currentRedis = fakeRedis()
    await cacheNegative('nice', 'timeout')
    expect(currentRedis.set).not.toHaveBeenCalled()
  })

  test('negative metadata preserves canonical script targets and rejects malformed cache values', async () => {
    const otherScripts = [{ word: ' नमस्ते ', language: 'hi' as const }]
    currentRedis = fakeRedis()
    await cacheNegative('namaste', 'no_sources', undefined, otherScripts)
    expect(currentRedis.set).toHaveBeenCalledWith(
      'neg:v11:namaste',
      { otherScripts: [{ word: 'नमस्ते', language: 'hi' }] },
      { ex: expect.any(Number) }
    )
    currentRedis = fakeRedis({
      get: mock(async () => ({
        otherScripts: [
          ...otherScripts,
          { word: 'नमस्ते', language: 'hi' },
          { word: 'namaste', language: 'hi' },
          { word: 'a\nb', language: 'en' },
        ],
      })),
    })
    expect(await getNegativeCache('namaste')).toEqual({
      otherScripts: [{ word: 'नमस्ते', language: 'hi' }],
    })
    for (const value of ['1', true, [], null]) {
      currentRedis = fakeRedis({ get: mock(async () => value) })
      expect(await getNegativeCache('namaste')).toBeNull()
    }
    currentRedis = fakeRedis({ get: mock(async () => ({})) })
    expect(await getNegativeCache('namaste')).toEqual({})
  })

  test('isolates audio by language and pronunciation without reusing earlier word-only clips', async () => {
    currentRedis = fakeRedis({ get: mock(async () => 'audio') })
    expect(await getCachedAudio(' NICE ')).toBe('audio')
    await cacheAudio('nice', 'audio')
    await cacheAudio('sale', 'italian', 'it')
    await cacheAudio('धर्म', 'hindi', 'hi')
    await cacheAudio('धर्म', 'hindi reading', 'sa')
    await cacheAudio('pan', 'nasal', 'fr', 'pɑ̃')
    await cacheAudio('pan', 'oral', 'fr', 'pan')
    expect(currentRedis.get).toHaveBeenCalledWith(pronunciationKey('nice', 'en'))
    expect(currentRedis.set.mock.calls.map((call) => call[0])).toEqual([
      pronunciationKey('nice', 'en'),
      pronunciationKey('sale', 'it'),
      pronunciationKey('धर्म', 'hi'),
      pronunciationKey('धर्म', 'sa'),
      pronunciationKey('pan', 'fr', 'pɑ̃'),
      pronunciationKey('pan', 'fr', 'pan'),
    ])
  })
})

describe('getCachedEntriesBatch', () => {
  test('marks confirmed absences and leaves failed reads unconfirmed', async () => {
    const saved = entry()
    currentRedis = fakeRedis({
      get: mock(async (key: string) => (key === 'entry:v1:nice' ? saved : null)),
    })
    const batch = await getCachedEntriesBatch(['nice', 'absent'])
    expect(batch.get('nice')?.word).toBe('nice')
    expect(batch.has('absent')).toBe(true)
    expect(batch.get('absent')).toBeNull()

    currentRedis = fakeRedis({
      get: mock(async () => {
        throw new Error('redis down')
      }),
    })
    expect((await getCachedEntriesBatch(['nice', 'absent'])).size).toBe(0)
  })
})
