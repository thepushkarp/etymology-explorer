import { NextResponse } from 'next/server'
import { SITE_ORIGIN } from '@/lib/site'

// Content-Signal: search engines and AI answer engines may index and cite the
// pages (search, ai-input); training on them is opted out (ai-train). The
// sitemap uses the canonical origin, never the request host, so a request via
// www or a legacy domain can't advertise a non-canonical sitemap.
//
// Training crawlers that don't read Content-Signal get an explicit Disallow.
// Google-Extended and Applebot-Extended are robots.txt-only tokens (their
// owners fetch with Googlebot/Applebot), so this is the only way to opt out of
// Gemini and Apple model training. The Vercel firewall also denies AI crawlers.
const TRAINING_CRAWLERS = [
  'GPTBot',
  'ClaudeBot',
  'CCBot',
  'Google-Extended',
  'Applebot-Extended',
  'meta-externalagent',
  'Bytespider',
]

export function GET() {
  const body = [
    ...TRAINING_CRAWLERS.map((agent) => `User-agent: ${agent}`),
    'Disallow: /',
    '',
    'User-agent: *',
    'Allow: /',
    'Disallow: /api/',
    'Content-Signal: ai-train=no, search=yes, ai-input=yes',
    `Sitemap: ${SITE_ORIGIN}/sitemap.xml`,
  ].join('\n')

  return new NextResponse(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  })
}
