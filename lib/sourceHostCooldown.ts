/**
 * Shared per-origin cooldown for source hosts that answer 429.
 *
 * A source 429 used to mark only the current request's budget as rate limited,
 * so the very next lookup hit the same host again. Wikimedia (Wiktionary,
 * Wikipedia, Wikidata) asks clients to honour Retry-After and escalates
 * throttling for clients that keep retrying, so a burst of lookups could keep
 * every lookup failing. This records the host's Retry-After window in Redis so
 * all instances back off together; requests inside the window get a synthetic
 * 429 without a network attempt (and without spending source budget).
 *
 * Only active when Redis is configured. Every Redis error fails open: a broken
 * cooldown must never block a source that is actually reachable.
 */

import { getRedis } from './redis'

/** The two Redis calls the cooldown needs; satisfied by the shared Upstash client. */
export interface SourceHostCooldownRedis {
  pttl(key: string): Promise<number>
  set(key: string, value: string, options: { px: number }): Promise<unknown>
}

const KEY_PREFIX = 'src-cooldown:v1:'

/** Used when a 429 carries no usable Retry-After header. */
export const DEFAULT_COOLDOWN_MS = 15_000
/** Lower bound keeps a "Retry-After: 0" from turning into a hot loop. */
export const MIN_COOLDOWN_MS = 1_000
/** Upper bound keeps one hostile or buggy header from disabling a source for long. */
export const MAX_COOLDOWN_MS = 120_000
/** How long one instance trusts its last Redis read before asking again. */
export const LOCAL_MEMO_MS = 2_000

/**
 * Parse a Retry-After header (delta-seconds or HTTP-date) into milliseconds,
 * clamped to [MIN_COOLDOWN_MS, MAX_COOLDOWN_MS]. Missing or unparseable
 * values fall back to DEFAULT_COOLDOWN_MS.
 */
export function retryAfterToMs(value: string | null, now = Date.now()): number {
  let ms = DEFAULT_COOLDOWN_MS
  const trimmed = value?.trim()
  if (trimmed) {
    if (/^\d+$/.test(trimmed)) {
      ms = Number(trimmed) * 1000
    } else {
      const date = Date.parse(trimmed)
      if (Number.isFinite(date)) ms = date - now
    }
  }
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, ms))
}

type MemoEntry = { untilMs: number; checkedAtMs: number }

export type SourceHostCooldown = {
  /** False when Redis is not configured, so callers can skip the await entirely. */
  enabled(): boolean
  /** Milliseconds left in the origin's cooldown, or 0 when it may be contacted. */
  remainingMs(origin: string): Promise<number>
  /** Start (or extend) the origin's cooldown after a 429. */
  record(origin: string, retryAfter: string | null): Promise<void>
}

export function createSourceHostCooldown(
  client: () => SourceHostCooldownRedis | null,
  now: () => number = Date.now
): SourceHostCooldown {
  const memo = new Map<string, MemoEntry>()
  const pending = new Map<string, Promise<number>>()

  const readRemote = async (origin: string): Promise<number> => {
    const redis = client()
    if (!redis) return 0
    try {
      // pttl: -2 = no key, -1 = key without expiry (never written by us).
      const ttl = await redis.pttl(KEY_PREFIX + origin)
      return typeof ttl === 'number' && ttl > 0 ? Math.min(ttl, MAX_COOLDOWN_MS) : 0
    } catch {
      return 0
    }
  }

  return {
    enabled() {
      return client() !== null
    },

    async remainingMs(origin) {
      if (!client()) return 0
      const at = now()
      const cached = memo.get(origin)
      if (cached && at - cached.checkedAtMs < LOCAL_MEMO_MS) {
        return Math.max(0, cached.untilMs - at)
      }
      // Coalesce concurrent reads from one lookup's parallel source fan-out.
      let read = pending.get(origin)
      if (!read) {
        read = readRemote(origin).finally(() => pending.delete(origin))
        pending.set(origin, read)
      }
      const remaining = await read
      const checkedAtMs = now()
      memo.set(origin, { untilMs: checkedAtMs + remaining, checkedAtMs })
      return remaining
    },

    async record(origin, retryAfter) {
      const redis = client()
      if (!redis) return
      const at = now()
      const ms = retryAfterToMs(retryAfter, at)
      try {
        await redis.set(KEY_PREFIX + origin, '1', { px: ms })
      } catch {
        // Fail open: with no shared record, nothing is blocked.
        return
      }
      const existing = memo.get(origin)
      // Never shorten a longer window this instance already knows about.
      if (!existing || existing.untilMs < at + ms) {
        memo.set(origin, { untilMs: at + ms, checkedAtMs: at })
      }
    },
  }
}

export const sourceHostCooldown = createSourceHostCooldown(getRedis)
