import { describe, expect, spyOn, test } from 'bun:test'
import { GET } from '@/app/api/github-stars/route'

describe('/api/github-stars', () => {
  test('returns star count with CDN cache headers on a valid GitHub response', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ stargazers_count: 142 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )
    try {
      const response = await GET()
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toContain('s-maxage=3600')
      expect(await response.json()).toEqual({ success: true, data: { stars: 142 } })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  test('returns a short-cached 503 when GitHub is unavailable or returns invalid data', async () => {
    for (const upstream of [
      new Response('Rate limited', { status: 403 }),
      new Response(JSON.stringify({ stargazers_count: 'not-a-number' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ]) {
      const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValueOnce(upstream)
      try {
        const response = await GET()
        expect(response.status).toBe(503)
        expect(response.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=60')
        expect(await response.json()).toEqual({
          success: false,
          error: 'GitHub stars unavailable',
        })
      } finally {
        fetchSpy.mockRestore()
      }
    }
  })
})
