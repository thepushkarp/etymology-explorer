import { NextRequest, NextResponse } from 'next/server'
import {
  candidateLanguages,
  isLanguageCode,
  LANGUAGES,
  wordPagePath,
  type LanguageCode,
} from '@/lib/languages'
import { getCachedSpellingEntry } from '@/lib/cache'
import { checkRateLimits, type LimiterName } from '@/lib/rateLimit'
import { SITE_HOST } from '@/lib/site'
import { canonicalizeWord, isValidWord } from '@/lib/validation'

// Proxy enforces coarse per-IP caps across API routes. Strict etymology caps
// (20/min + 30/day) run in app/api/etymology/route.ts only when a request
// misses cache and would trigger live source/LLM work.
function limitersFor(pathname: string): LimiterName[] {
  if (pathname === '/api/pronunciation') return ['pronunciation']
  return ['general']
}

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

function requestHost(request: Request): string {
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

/**
 * True for beta builds (`NEXT_PUBLIC_APP_CHANNEL === 'beta'`) and any
 * non-production host (such as `beta.etymex.com` or `*.vercel.app` previews),
 * excluding canonical production (`etymex.com`) and local dev (`localhost` / `127.0.0.1`).
 */
export function isNonProductionRequest(request: Request): boolean {
  if (process.env.NEXT_PUBLIC_APP_CHANNEL === 'beta') return true
  const host = requestHost(request)
  return host !== '' && host !== SITE_HOST && host !== 'localhost' && host !== '127.0.0.1'
}

/** Legacy /?q=word deep links (and the JSON-LD SearchAction) → canonical word page. */
export function legacySearchRedirect(url: URL): string | null {
  if (url.pathname !== '/') return null
  const raw = url.searchParams.get('q')
  if (!raw) return null
  const word = canonicalizeWord(raw)
  return isValidWord(word) ? wordPagePath(word) : null
}

type WordRouteResolution =
  | { kind: 'not_word_route' }
  | { kind: 'invalid' }
  | { kind: 'valid'; word: string; language?: LanguageCode }

/**
 * Validate `/word/{word}` and `/word/{lang}/{word}` route shapes before Next.js
 * renders `app/word/[...segments]/loading.tsx` (whose Suspense boundary would
 * otherwise turn `notFound()` into an HTTP 200 soft-404).
 */
export function parseWordRoute(pathname: string): WordRouteResolution {
  const segments = pathname.split('/').slice(1)
  if (segments[0] !== 'word') return { kind: 'not_word_route' }
  if (segments.length !== 2 && segments.length !== 3) return { kind: 'invalid' }

  const language = segments.length === 3 ? segments[1].toLowerCase() : undefined
  if (language !== undefined && !isLanguageCode(language)) return { kind: 'invalid' }

  let decoded: string
  try {
    decoded = decodeURIComponent(segments.at(-1)!)
  } catch {
    return { kind: 'invalid' }
  }

  const word = canonicalizeWord(decoded)
  if (!isValidWord(word)) return { kind: 'invalid' }

  return { kind: 'valid', word, language }
}

function buildCspHeader(): string {
  // CSP for every matched response (HTML pages and API alike).
  //
  // script-src uses 'unsafe-inline' rather than a hash or nonce because the
  // HTML pages are statically prerendered: Next.js bakes per-build
  // `self.__next_f.push(...)` inline flight scripts into the HTML, which
  // can't be hashed ahead of time, and nonces require dynamic rendering.
  // Adding a hash alongside 'unsafe-inline' would make CSP2+ browsers ignore
  // 'unsafe-inline' and break hydration. The policy still blocks scripts,
  // objects, and frames from external hosts.
  //
  // Vercel Analytics + Speed Insights load same-origin /_vercel/* scripts in
  // production (covered by 'self'); in dev they load debug scripts from
  // va.vercel-scripts.com, and the dev toolchain needs 'unsafe-eval' + ws:.
  const isDev = process.env.NODE_ENV === 'development'
  const scriptSrc = isDev
    ? "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://va.vercel-scripts.com"
    : "script-src 'self' 'unsafe-inline'"
  const connectSrc = isDev ? "connect-src 'self' ws: wss:" : "connect-src 'self'"
  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: https:",
    "media-src 'self'",
    connectSrc,
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ')
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl
  const nonProduction = isNonProductionRequest(request)
  const applyNonProdRobots = (response: NextResponse) => {
    if (nonProduction) response.headers.set('X-Robots-Tag', 'noindex, nofollow')
    return response
  }

  const redirectPath = request.method === 'GET' ? legacySearchRedirect(request.nextUrl) : null
  if (redirectPath) {
    return applyNonProdRobots(NextResponse.redirect(new URL(redirectPath, request.nextUrl), 308))
  }

  if (request.method === 'GET' || request.method === 'HEAD') {
    const wordRoute = parseWordRoute(pathname)
    if (wordRoute.kind === 'invalid') {
      const notFound = new NextResponse(request.method === 'HEAD' ? null : 'Not Found', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Robots-Tag': nonProduction ? 'noindex, nofollow' : 'noindex',
        },
      })
      notFound.headers.set('Content-Security-Policy', buildCspHeader())
      return notFound
    }

    if (wordRoute.kind === 'valid') {
      const { word, language } = wordRoute
      const candidates = candidateLanguages(word)
      const selected = language ?? (candidates.length === 1 ? candidates[0] : undefined)
      const alias =
        selected && LANGUAGES[selected].spellingIdentity
          ? await getCachedSpellingEntry(word, language)
          : null
      if (alias) {
        const destination = new URL(wordPagePath(alias.word, alias.language), request.nextUrl)
        destination.search = request.nextUrl.search
        const response = NextResponse.redirect(destination, 307)
        response.headers.set('Cache-Control', 'private, no-store')
        return applyNonProdRobots(response)
      }
    }
  }

  if (
    pathname.startsWith('/api/') &&
    pathname !== '/api/health' &&
    pathname !== '/api/changelog' &&
    pathname !== '/api/github-stars'
  ) {
    const blocked = await checkRateLimits(request, limitersFor(pathname))
    if (blocked) {
      return applyNonProdRobots(
        NextResponse.json(
          { success: false, error: 'Too many requests. Please slow down.' },
          { status: 429, headers: { 'Retry-After': String(blocked.retryAfter) } }
        )
      )
    }
  }

  const response = NextResponse.next()
  response.headers.set('Content-Security-Policy', buildCspHeader())

  return applyNonProdRobots(response)
}

export const config = {
  // All pages, API routes, and discovery files (/sitemap.xml, /llms.txt,
  // /robots.txt) so beta/preview hosts receive X-Robots-Tag; skip Next
  // internals and binary/static assets.
  matcher: [
    '/((?!_next/static|_next/image|favicon\\.ico|favicon\\.svg|fonts/|.*\\.(?:png|jpg|jpeg|gif|webp|svg|ico|json|woff2?)$).*)',
  ],
}
