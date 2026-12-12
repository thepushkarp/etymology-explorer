import { SITE_HOST } from './site'

/** Beta builds (APP_CHANNEL=beta) must never be indexed; canonicals still name production. */
export const BETA_ROBOTS = { index: false, follow: false } as const

export function isBetaChannel(): boolean {
  return process.env.NEXT_PUBLIC_APP_CHANNEL === 'beta'
}

export function isPreviewDeployment(): boolean {
  return process.env.VERCEL_ENV === 'preview'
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

function isAllowedProductionOrLocalHost(host: string): boolean {
  return host === '' || host === SITE_HOST || host === 'localhost' || host === '127.0.0.1'
}

/**
 * True for beta builds (`NEXT_PUBLIC_APP_CHANNEL === 'beta'`), Vercel preview
 * deployments (`VERCEL_ENV === 'preview'`), and any request carrying a
 * non-production host (such as `beta.etymex.com`, `www.etymex.com`, or
 * `*.vercel.app`), excluding canonical production (`etymex.com`) and local dev
 * (`localhost` / `127.0.0.1`).
 *
 * Build/deployment environment checks run before inspecting host headers so a
 * spoofed `X-Forwarded-Host: etymex.com` cannot override a preview or beta
 * deployment, and any non-production host across `X-Forwarded-Host`, `Host`, or
 * `request.url` fails closed.
 */
export function isNonProductionRequest(request?: Request): boolean {
  if (isBetaChannel() || isPreviewDeployment()) return true
  if (!request) return false

  const forwardedHost = normalizeHost(request.headers.get('x-forwarded-host'))
  const hostHeader = normalizeHost(request.headers.get('host'))
  let urlHost = ''
  try {
    urlHost = normalizeHost(new URL(request.url).hostname)
  } catch {
    urlHost = ''
  }

  return (
    !isAllowedProductionOrLocalHost(forwardedHost) ||
    !isAllowedProductionOrLocalHost(hostHeader) ||
    !isAllowedProductionOrLocalHost(urlHost)
  )
}
