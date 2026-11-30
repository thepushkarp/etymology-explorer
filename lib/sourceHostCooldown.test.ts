import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_COOLDOWN_MS,
  LOCAL_MEMO_MS,
  MAX_COOLDOWN_MS,
  MIN_COOLDOWN_MS,
  createSourceHostCooldown,
  retryAfterToMs,
} from '@/lib/sourceHostCooldown'

const origin = 'https://www.wikidata.org'

/** In-memory stand-in for the two Upstash calls the cooldown uses. */
function fakeRedis(clock: { now: number }) {
  const expiries = new Map<string, number>()
  let reads = 0
  const pttl = (key: string) => {
    const until = expiries.get(key)
    return until === undefined || until <= clock.now ? -2 : until - clock.now
  }
  return {
    get reads() {
      return reads
    },
    async pttl(key: string) {
      reads++
      return pttl(key)
    },
    // Mirrors the extend-only script: set PX only when it ends later.
    async eval(_script: string, keys: string[], args: (string | number)[]) {
      const ms = Number(args[0])
      if (pttl(keys[0]) < ms) expiries.set(keys[0], clock.now + ms)
      return 1
    },
  }
}

describe('retryAfterToMs', () => {
  test('reads delta-seconds and HTTP dates, clamped to the allowed window', () => {
    expect(retryAfterToMs('30')).toBe(30_000)
    expect(retryAfterToMs('0')).toBe(MIN_COOLDOWN_MS)
    expect(retryAfterToMs('86400')).toBe(MAX_COOLDOWN_MS)
    const now = Date.parse('2026-11-30T00:00:00Z')
    expect(retryAfterToMs('Mon, 30 Nov 2026 00:00:20 GMT', now)).toBe(20_000)
  })

  test('falls back to the default for missing or unparseable values', () => {
    expect(retryAfterToMs(null)).toBe(DEFAULT_COOLDOWN_MS)
    expect(retryAfterToMs('')).toBe(DEFAULT_COOLDOWN_MS)
    expect(retryAfterToMs('soon')).toBe(DEFAULT_COOLDOWN_MS)
  })
})

describe('createSourceHostCooldown', () => {
  test('is a no-op without Redis', async () => {
    const cooldown = createSourceHostCooldown(() => null)
    expect(cooldown.enabled()).toBe(false)
    await cooldown.record(origin, '60')
    expect(await cooldown.remainingMs(origin)).toBe(0)
  })

  test('shares a recorded Retry-After window across instances until it expires', async () => {
    const clock = { now: 1_000_000 }
    const redis = fakeRedis(clock)
    const now = () => clock.now
    const first = createSourceHostCooldown(() => redis, now)
    const second = createSourceHostCooldown(() => redis, now)

    await first.record(origin, '10')
    expect(await first.remainingMs(origin)).toBe(10_000)
    expect(await second.remainingMs(origin)).toBe(10_000)
    expect(await second.remainingMs('https://en.wiktionary.org')).toBe(0)

    clock.now += 10_001
    expect(await second.remainingMs(origin)).toBe(0)
  })

  test('a shorter Retry-After never cuts a longer shared window short', async () => {
    const clock = { now: 1_000_000 }
    const redis = fakeRedis(clock)
    const now = () => clock.now
    await createSourceHostCooldown(() => redis, now).record(origin, '120')
    await createSourceHostCooldown(() => redis, now).record(origin, '1')
    clock.now += 5_000
    expect(await createSourceHostCooldown(() => redis, now).remainingMs(origin)).toBe(115_000)
  })

  test('fails open when Redis stalls past its deadline', async () => {
    const stalled = {
      pttl: () => new Promise<number>(() => {}),
      eval: () => new Promise<unknown>(() => {}),
    }
    const cooldown = createSourceHostCooldown(() => stalled, Date.now, 10)
    await cooldown.record(origin, '60')
    expect(await cooldown.remainingMs(origin)).toBe(0)
  })

  test('memoizes reads briefly and coalesces concurrent ones', async () => {
    const clock = { now: 1_000_000 }
    const redis = fakeRedis(clock)
    const cooldown = createSourceHostCooldown(
      () => redis,
      () => clock.now
    )

    await Promise.all([1, 2, 3].map(() => cooldown.remainingMs(origin)))
    expect(redis.reads).toBe(1)
    await cooldown.remainingMs(origin)
    expect(redis.reads).toBe(1)

    clock.now += LOCAL_MEMO_MS
    await cooldown.remainingMs(origin)
    expect(redis.reads).toBe(2)
  })

  test('fails open when Redis errors', async () => {
    const broken = {
      async pttl(): Promise<number> {
        throw new Error('offline')
      },
      async eval(): Promise<unknown> {
        throw new Error('offline')
      },
    }
    const cooldown = createSourceHostCooldown(() => broken)
    await cooldown.record(origin, '60')
    expect(await cooldown.remainingMs(origin)).toBe(0)
  })
})
