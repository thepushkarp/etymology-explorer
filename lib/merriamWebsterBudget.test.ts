import { describe, expect, test } from 'bun:test'
import { reserveMerriamWebsterQuery, type MerriamWebsterBudgetRedis } from './merriamWebsterBudget'

function memoryQuotaRedis(): {
  client: MerriamWebsterBudgetRedis
  counts: Map<string, number>
} {
  const counts = new Map<string, number>()
  const client: MerriamWebsterBudgetRedis = {
    async eval(_script, keys, args) {
      const key = keys[0]
      const limit = Number(args[0])
      const current = counts.get(key) ?? 0
      if (current >= limit) return 'exhausted'
      counts.set(key, current + 1)
      return 'reserved'
    },
  }
  return { client, counts }
}

describe('reserveMerriamWebsterQuery', () => {
  test('reserves up to the daily UTC limit and fails closed when exhausted', async () => {
    const { client, counts } = memoryQuotaRedis()
    const day1 = new Date('2026-11-28T12:00:00Z')
    const day2 = new Date('2026-11-29T00:05:00Z')

    expect(await reserveMerriamWebsterQuery(client, day1, 2)).toBe('reserved')
    expect(await reserveMerriamWebsterQuery(client, day1, 2)).toBe('reserved')
    expect(await reserveMerriamWebsterQuery(client, day1, 2)).toBe('exhausted')
    expect(counts.get('mw:quota:v1:2026-11-28')).toBe(2)

    // Rolls over cleanly on the next UTC day.
    expect(await reserveMerriamWebsterQuery(client, day2, 2)).toBe('reserved')
    expect(counts.get('mw:quota:v1:2026-11-29')).toBe(1)
  })

  test('fails closed when Redis is unavailable or throws', async () => {
    expect(await reserveMerriamWebsterQuery(null)).toBe('unavailable')
    const broken: MerriamWebsterBudgetRedis = {
      async eval() {
        throw new Error('Redis connection refused')
      },
    }
    expect(await reserveMerriamWebsterQuery(broken)).toBe('unavailable')
  })
})
