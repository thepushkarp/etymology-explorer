import { CONFIG } from './config'
import { safeError } from './errorUtils'
import { getRedis } from './redis'

export interface MerriamWebsterBudgetRedis {
  eval(script: string, keys: string[], args: (string | number)[]): Promise<unknown>
}

export type MerriamWebsterQuotaDecision = 'reserved' | 'exhausted' | 'unavailable'

const RESERVE_DAILY = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local limit = tonumber(ARGV[1])
if not current or not limit or current < 0 or current % 1 ~= 0 or limit <= 0 then
  return 'invalid'
end
if current >= limit then
  return 'exhausted'
end
local next = redis.call('INCR', KEYS[1])
if next == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
end
return 'reserved'
`

const DAILY_TTL_SECONDS = 48 * 60 * 60

function dayKey(now: Date): string {
  return `mw:quota:v1:${now.toISOString().slice(0, 10)}`
}

/**
 * Atomically reserves one query against Merriam-Webster's daily UTC free-tier allowance.
 * Fails closed when Redis is unavailable or the daily cap is reached.
 */
export async function reserveMerriamWebsterQuery(
  client: MerriamWebsterBudgetRedis | null = getRedis(),
  now = new Date(),
  limit: number = CONFIG.merriamWebster.dailyQueryLimit
): Promise<MerriamWebsterQuotaDecision> {
  if (!client) return 'unavailable'
  try {
    const status = await client.eval(RESERVE_DAILY, [dayKey(now)], [limit, DAILY_TTL_SECONDS])
    if (status === 'reserved' || status === 'exhausted') return status
    return 'unavailable'
  } catch (error) {
    console.error('[MerriamWebsterBudget] reserve failed:', safeError(error))
    return 'unavailable'
  }
}
