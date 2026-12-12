import { NextResponse } from 'next/server'
import { SITE_HOST, SITE_ORIGIN } from '@/lib/site'

// Render dynamically per request host so preview deployments (*.vercel.app) and
// beta.etymex.com never inherit a build-time static production robots.txt.
export const dynamic = 'force-dynamic'

// Content-Signal: search engines and AI answer engines may index and cite the
// pages (search, ai-input); training on them is opted out (ai-train). The
// sitemap uses the canonical origin, never the request host, so a request via
// www or a legacy domain can't advertise a non-canonical sitemap.
//
// Training crawlers that don't read Content-Signal get an explicit Disallow.
// Google-Extended and Applebot-Extended are robots.txt-only tokens (their
// owners fetch with Googlebot/Applebot), so this is the only way to opt out of
// Gemini and Apple model training.
//
// Keep Vercel firewall rules aligned with `ai-input=yes`: block training bots
// without inadvertently denying the permitted AI search/answer crawlers below.
//
// On beta (`NEXT_PUBLIC_APP_CHANNEL === 'beta'`) and non-production preview
// hosts (such as `beta.etymex.com` or `*.vercel.app`), we omit the `Sitemap:`
// directive and send `X-Robots-Tag: noindex, nofollow`, while intentionally
// keeping `Allow: /` (with `Disallow: /api/`). Blocking crawlers via
// `Disallow: /` would prevent search engines from reading `X-Robots-Tag` and
// HTML noindex tags, trapping any previously discovered beta URLs in search
// results instead of letting them de-index cleanly.
const TRAINING_CRAWLERS = [
  'GPTBot',
  'ClaudeBot',
  'CCBot',
  'Google-Extended',
  'Applebot-Extended',
  'meta-externalagent',
  'Bytespider',
]

const AI_SEARCH_CRAWLERS = ['OAI-SearchBot', 'ChatGPT-User', 'PerplexityBot', 'Claude-SearchBot']

function normalizeHost(raw: string | null | undefined): string {
  if (!raw) return ''
  const first = raw.split(',')[0]?.trim().toLowerCase() ?? ''
  if (!first) return ''
  if (first.startsWith('[')) {
    const end = first.indexOf(']')
    return end > 0 ? first.slice(1, end) : first
  }
  return first.replace(/:\d+$/, '')
}

function requestHost(request?: Request): string {
  if (!request) return ''
  const headerHost =
    normalizeHost(request.headers.get('x-forwarded-host')) ||
    normalizeHost(request.headers.get('host'))
  if (headerHost) return headerHost
  try {
    return normalizeHost(new URL(request.url).hostname)
  } catch {
    return ''
  }
}

function isNonProductionRequest(request?: Request): boolean {
  if (process.env.NEXT_PUBLIC_APP_CHANNEL === 'beta') return true
  const host = requestHost(request)
  return host !== '' && host !== SITE_HOST && host !== 'localhost' && host !== '127.0.0.1'
}

export function GET(request?: Request) {
  const nonProduction = isNonProductionRequest(request)
  const lines = [
    ...TRAINING_CRAWLERS.map((agent) => `User-agent: ${agent}`),
    'Disallow: /',
    '',
    ...AI_SEARCH_CRAWLERS.map((agent) => `User-agent: ${agent}`),
    'Allow: /',
    'Disallow: /api/',
    '',
    'User-agent: *',
    'Allow: /',
    'Disallow: /api/',
    'Content-Signal: ai-train=no, search=yes, ai-input=yes',
  ]

  if (!nonProduction) {
    lines.push(`Sitemap: ${SITE_ORIGIN}/sitemap.xml`)
  }

  const headers: Record<string, string> = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'public, max-age=3600',
    Vary: 'Host',
  }
  if (nonProduction) {
    headers['X-Robots-Tag'] = 'noindex, nofollow'
  }

  return new NextResponse(lines.join('\n'), { headers })
}
