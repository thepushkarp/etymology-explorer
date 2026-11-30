import { safeError } from './errorUtils'
import { SourceFetchBudgetExceeded } from './sourceFetchBudget'

type Fields = Record<string, unknown>

/**
 * One line per event: a fixed tag that groups in log search, then the details as JSON.
 * Keep variable data (words, ids) in fields so the tag stays one searchable string.
 */
export function logEvent(level: 'info' | 'warn' | 'error', tag: string, fields: Fields): void {
  console[level](`${tag} ${JSON.stringify(fields)}`)
}

/** Why an upstream request failed, as a short label that can be counted. */
export function failureReason(error: unknown): string {
  const message = safeError(error)
  if (/\bHTTP 429\b|rate.?limit/i.test(message)) return 'rate_limited'
  if (/timeout|timed out/i.test(message)) return 'timeout'
  const status = message.match(/\bHTTP (\d{3})\b/)
  if (status) return `http_${status[1]}`
  return 'error'
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/**
 * A dictionary source that failed for one word. Sources degrade gracefully, so this is a
 * warning, not an error. Fetches refused by this request's own budget are expected and
 * counted on the request's lookup line instead, so they are not logged here.
 */
export function logSourceFailure(source: string, error: unknown, fields: Fields = {}): void {
  if (error instanceof SourceFetchBudgetExceeded || isAbort(error)) return
  logEvent('warn', '[Source] Fetch failed', {
    source,
    ...fields,
    reason: failureReason(error),
    cause: safeError(error).slice(0, 200),
  })
}
