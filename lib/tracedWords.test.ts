import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { SUPPORTED_LANGUAGE_CODES } from './languages'
import { CONFIG } from './config'
import { etymologyResult } from './testSupport/etymologyResult'
import type { WordEntry } from './types'

let currentRedis: unknown = null
mock.module('@/lib/redis', () => ({ getRedis: () => currentRedis }))

afterEach(() => {
  currentRedis = null
})
afterAll(() => {
  currentRedis = null
})

const {
  getCachedFeaturedWords,
  languageCodeFromSlug,
  languageHubPath,
  languageSlugForCode,
  loadFeaturedWords,
  loadTracedWords,
  tracedWordsInLanguage,
  wordPageLanguage,
} = await import('./tracedWords')
const { CORPUS_BACKFILL_MARKER_KEY } = await import('./corpusIndex')
const { WITHDRAWN_TOMBSTONE_PREFIX } = await import('./cache')

function createIntegrationRedis() {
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
  return {
    strings,
    zsets,
    hashes,
    sets,
    get: async (key: string) => decode(strings.get(key)),
    set: async (key: string, value: unknown, opts?: { nx?: boolean }) => {
      if (opts?.nx && strings.has(key)) return null
      strings.set(key, encode(value))
      return 'OK'
    },
    del: async (...keys: string[]) => {
      let n = 0
      for (const k of keys) for (const s of [strings, zsets, hashes, sets]) if (s.delete(k)) n++
      return n
    },
    exists: async (key: string) => (allKeys().includes(key) ? 1 : 0),
    persist: async (key: string) => (strings.has(key) ? 1 : 0),
    mget: async (...keys: string[]) => keys.map((key) => decode(strings.get(key))),
    scan: async (cursor: string, opts: { match: string }) => {
      const prefix = opts.match.replace(/\*$/, '')
      const matching = allKeys().filter((key) => key.startsWith(prefix))
      return cursor === '0' ? ['0', matching] : ['0', []]
    },
    zrange: async (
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
      return slice.flatMap(([member, score]) =>
        opts?.withScores ? [decode(member), score] : [decode(member)]
      )
    },
    hgetall: async (key: string) => {
      const hash = hashes.get(key)
      if (!hash?.size) return null
      return Object.fromEntries([...hash].map(([field, value]) => [field, decode(value)]))
    },
    smembers: async (key: string) => [...(sets.get(key) ?? [])].map(decode),
    sadd: async (key: string, ...members: string[]) => {
      const set = sets.get(key) ?? new Set<string>()
      for (const member of members) set.add(member)
      sets.set(key, set)
      return members.length
    },
    eval: async (script: string, keys: string[], args: (string | number)[]) => {
      if (script.includes("redis.call('EXPIRE', KEYS[1]")) {
        return strings.get(keys[0]) === String(args[0]) ? 1 : 0
      }
      if (script.includes("redis.call('SET', KEYS[2], '1')")) {
        if (strings.get(keys[0]) !== String(args[0])) return 0
        strings.set(keys[1], '1')
        return 1
      }
      if (script.includes("return redis.call('DEL', KEYS[1])")) {
        if (strings.get(keys[0]) !== String(args[0])) return 0
        return strings.delete(keys[0]) ? 1 : 0
      }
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
      if (
        script.includes(
          "if redis.call('EXISTS', KEYS[1]) == 1 or redis.call('EXISTS', KEYS[2]) == 1"
        )
      ) {
        if (strings.has(keys[0]) || strings.has(keys[1])) return 0
        strings.set(keys[0], String(args[0]))
        const durrev = hashes.get(keys[2]) ?? new Map<string, string>()
        durrev.set(String(args[1]), String(args[2]))
        hashes.set(keys[2], durrev)
        const dirty = sets.get(keys[3]) ?? new Set<string>()
        dirty.add(String(args[1]))
        sets.set(keys[3], dirty)
        return 1
      }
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
        if (expectedRev === '' && requireDurable && currentRev !== null) return 0
        const zset = zsets.get(wordsKey) ?? new Map<string, number>()
        zset.set(word, score)
        zsets.set(wordsKey, zset)
        const meta = hashes.get(metaKey) ?? new Map<string, string>()
        meta.set(word, metaJson)
        hashes.set(metaKey, meta)
        sets.get(dirtyKey)?.delete(word)
        if (sets.get(dirtyKey)?.size === 0) sets.delete(dirtyKey)
        return 1
      }
      return 1
    },
  }
}

describe('traced word snapshot', () => {
  test('throws on Redis failure so the daily snapshot keeps its last good value', async () => {
    const fail = async () => {
      throw new Error('redis down')
    }
    currentRedis = new Proxy({}, { get: () => fail })
    await expect(loadTracedWords()).rejects.toThrow('redis down')
    currentRedis = null
    expect(await loadTracedWords()).toEqual([])
    expect(await loadFeaturedWords()).toEqual([])
    expect(typeof getCachedFeaturedWords).toBe('function')
  })

  test('migrates legacy-only words via getCachedEntry during backfill while respecting withdrawal tombstones', async () => {
    const redis = createIntegrationRedis()
    currentRedis = redis
    const source = [
      { name: 'wiktionary' as const, url: 'https://en.wiktionary.org/wiki/x', word: 'x' },
    ]
    const makeResult = (word: string, language: 'en' | 'fr' = 'en') =>
      etymologyResult({
        word,
        language,
        definition: `Definition of ${word}.`,
        lore: `${word} has a documented etymological history.`,
        sources: source,
      })
    const niceDurable: WordEntry = {
      word: 'nice',
      languages: ['en'],
      entries: { en: makeResult('nice', 'en') },
      otherLanguages: [],
      tracedAt: '2026-12-01T00:00:00.000Z',
      revision: CONFIG.pipelineRevision,
    }
    redis.strings.set('entry:v1:nice', JSON.stringify(niceDurable))
    redis.strings.set('etymology:v2.7:nice', JSON.stringify(makeResult('nice', 'en')))
    redis.strings.set('etymology:v2.7:cat', JSON.stringify(makeResult('cat', 'en')))
    redis.strings.set('etymology:beta:v9:fr:chat', JSON.stringify(makeResult('chat', 'fr')))
    // Withdrawn legacy entry with active tombstone must NOT be resurrected during backfill
    redis.strings.set('etymology:v2.7:banned', JSON.stringify(makeResult('banned', 'en')))
    redis.strings.set(`${WITHDRAWN_TOMBSTONE_PREFIX}banned`, '1')

    const corpus = await loadTracedWords()
    expect(corpus.map(({ word }) => word).sort()).toEqual(['cat', 'chat', 'nice'])
    expect(corpus.find(({ word }) => word === 'chat')?.primaryLanguage).toBe('fr')
    expect(redis.strings.has('entry:v1:cat')).toBe(true)
    expect(redis.strings.has('entry:v1:chat')).toBe(true)
    expect(redis.strings.has('entry:v1:banned')).toBe(false)
    expect(redis.strings.has(CORPUS_BACKFILL_MARKER_KEY)).toBe(true)
  })

  test('aborts backfill without completion marker if legacy migration hits a transient Redis error', async () => {
    const redis = createIntegrationRedis()
    currentRedis = redis
    redis.strings.set(
      'etymology:v2.7:cat',
      JSON.stringify(
        etymologyResult({
          word: 'cat',
          definition: 'A feline.',
          lore: 'From Old English catt.',
          sources: [{ name: 'wiktionary', url: 'https://en.wiktionary.org/wiki/cat', word: 'cat' }],
        })
      )
    )
    const origEval = redis.eval
    redis.eval = async (script: string, keys: string[], args: (string | number)[]) => {
      if (
        script.includes(
          "if redis.call('EXISTS', KEYS[1]) == 1 or redis.call('EXISTS', KEYS[2]) == 1"
        )
      ) {
        throw new Error('transient eval failure')
      }
      return origEval(script, keys, args)
    }

    await expect(loadTracedWords()).rejects.toThrow()
    expect(redis.strings.has(CORPUS_BACKFILL_MARKER_KEY)).toBe(false)
  })

  test('filters by published language and keeps bare URLs for the primary language', () => {
    const words = [
      { word: 'chat', languages: ['fr' as const, 'en' as const], primaryLanguage: 'fr' as const },
      { word: 'nice', languages: ['en' as const], primaryLanguage: 'en' as const },
      { word: 'legacy' },
    ]
    expect(tracedWordsInLanguage(words, 'en').map(({ word }) => word)).toEqual(['chat', 'nice'])
    expect(tracedWordsInLanguage(words, 'fr').map(({ word }) => word)).toEqual(['chat'])
    expect(wordPageLanguage(words[0], 'fr')).toBeUndefined()
    expect(wordPageLanguage(words[0], 'en')).toBe('en')
  })

  test('language hub slugs round-trip for every supported language', () => {
    expect(SUPPORTED_LANGUAGE_CODES.map(languageSlugForCode)).toEqual([
      'english',
      'italian',
      'spanish',
      'french',
      'portuguese',
      'hindi',
      'urdu',
      'sanskrit',
      'japanese',
    ])
    for (const code of SUPPORTED_LANGUAGE_CODES) {
      expect(languageCodeFromSlug(languageSlugForCode(code))).toBe(code)
    }
    expect(languageCodeFromSlug('Japanese')).toBe('ja')
    expect(languageCodeFromSlug('ja')).toBeNull()
    expect(languageCodeFromSlug('german')).toBeNull()
    expect(languageHubPath('ur')).toBe('/words/urdu')
  })
})
