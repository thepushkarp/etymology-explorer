import { describe, expect, test } from 'bun:test'
import { GET } from './route'

describe('robots.txt route', () => {
  test('production etymex.com advertises canonical sitemap and omits X-Robots-Tag', async () => {
    const previousChannel = process.env.NEXT_PUBLIC_APP_CHANNEL
    delete process.env.NEXT_PUBLIC_APP_CHANNEL
    try {
      const response = GET(new Request('https://etymex.com/robots.txt'))
      const body = await response.text()

      expect(response.headers.get('x-robots-tag')).toBeNull()
      expect(body).toContain('User-agent: GPTBot')
      expect(body).toContain('User-agent: OAI-SearchBot')
      expect(body).toContain('User-agent: PerplexityBot')
      expect(body).toContain('User-agent: Claude-SearchBot')
      expect(body).toContain('Content-Signal: ai-train=no, search=yes, ai-input=yes')
      expect(body).toContain('Sitemap: https://etymex.com/sitemap.xml')
    } finally {
      if (previousChannel === undefined) delete process.env.NEXT_PUBLIC_APP_CHANNEL
      else process.env.NEXT_PUBLIC_APP_CHANNEL = previousChannel
    }
  })

  test('beta.etymex.com omits Sitemap, sends X-Robots-Tag noindex, and keeps crawling allowed', async () => {
    const previousChannel = process.env.NEXT_PUBLIC_APP_CHANNEL
    delete process.env.NEXT_PUBLIC_APP_CHANNEL
    try {
      const response = GET(new Request('https://beta.etymex.com/robots.txt'))
      const body = await response.text()

      expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow')
      expect(body).not.toContain('Sitemap:')
      expect(body).toContain('User-agent: *\nAllow: /\nDisallow: /api/')
    } finally {
      if (previousChannel === undefined) delete process.env.NEXT_PUBLIC_APP_CHANNEL
      else process.env.NEXT_PUBLIC_APP_CHANNEL = previousChannel
    }
  })

  test('NEXT_PUBLIC_APP_CHANNEL=beta protects robots.txt even on canonical host', async () => {
    const previousChannel = process.env.NEXT_PUBLIC_APP_CHANNEL
    process.env.NEXT_PUBLIC_APP_CHANNEL = 'beta'
    try {
      const response = GET(new Request('https://etymex.com/robots.txt'))
      const body = await response.text()

      expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow')
      expect(body).not.toContain('Sitemap:')
      expect(body).toContain('Allow: /')
    } finally {
      if (previousChannel === undefined) delete process.env.NEXT_PUBLIC_APP_CHANNEL
      else process.env.NEXT_PUBLIC_APP_CHANNEL = previousChannel
    }
  })

  test('preview vercel.app and forwarded non-production hosts omit Sitemap and send noindex', async () => {
    const previousChannel = process.env.NEXT_PUBLIC_APP_CHANNEL
    delete process.env.NEXT_PUBLIC_APP_CHANNEL
    try {
      const preview = GET(new Request('https://etymex-git-preview.vercel.app/robots.txt'))
      expect(preview.headers.get('x-robots-tag')).toBe('noindex, nofollow')
      expect(await preview.text()).not.toContain('Sitemap:')

      const forwarded = GET(
        new Request('https://etymex.com/robots.txt', {
          headers: { 'x-forwarded-host': 'beta.etymex.com:443' },
        })
      )
      expect(forwarded.headers.get('x-robots-tag')).toBe('noindex, nofollow')
      expect(await forwarded.text()).not.toContain('Sitemap:')
    } finally {
      if (previousChannel === undefined) delete process.env.NEXT_PUBLIC_APP_CHANNEL
      else process.env.NEXT_PUBLIC_APP_CHANNEL = previousChannel
    }
  })
})
