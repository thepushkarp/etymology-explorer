import { canonicalizeWord, sameSpelling } from './orthography'
import { levenshteinDistance } from './spellcheck'
import type { SourceData } from './types'
import { fetchWithTimeout } from './fetchUtils'
import { CONFIG } from './config'
import { logSourceFailure } from './logEvents'
import type { LanguageCode } from './languages'
import { SUPPORTED_LANGUAGE_CODES } from './languages'
import { cacheSource, getCachedSource } from './sourceCache'
import { SOURCE_USER_AGENT } from './sourceUserAgent'

/**
 * Only genuine spelling variants (e.g. "plot armour" -> "Plot armor") qualify as
 * lexical redirect variants. Topic redirects (e.g. "christ" -> "Jesus",
 * "performative" -> "Performative utterance") stay retrieval provenance only.
 */
function isSpellingRedirect(from: string, to: string): boolean {
  const left = canonicalizeWord(from)
  const right = canonicalizeWord(to)
  if (!left || !right || left === right) return false
  const leftTokens = left.split(/\s+/u)
  const rightTokens = right.split(/\s+/u)
  if (leftTokens.length !== rightTokens.length) return false
  const maxEdits = Math.min(3, Math.max(1, Math.floor(Math.min(left.length, right.length) / 4)))
  if (levenshteinDistance(left, right) > maxEdits) return false
  return leftTokens.every((token, index) => {
    const other = rightTokens[index]
    if (token === other) return true
    const tokenMax = Math.min(2, Math.max(1, Math.floor(Math.min(token.length, other.length) / 3)))
    return levenshteinDistance(token, other) <= tokenMax
  })
}

type WikipediaSource = SourceData & {
  requestedWord: string
  resolvedWord: string
  language: LanguageCode
  revisionId?: number
  variants?: { word: string; relationship: 'redirect'; url: string }[]
}

export async function fetchWikipedia(
  word: string,
  signal?: AbortSignal,
  language: LanguageCode = 'en'
): Promise<SourceData | null> {
  if (!SUPPORTED_LANGUAGE_CODES.includes(language)) return null
  signal?.throwIfAborted()
  const cached = await getCachedSource('wikipedia', word, undefined, language)
  signal?.throwIfAborted()
  if (cached) return cached

  try {
    const origin = `https://${language}.wikipedia.org`
    const params = new URLSearchParams({
      action: 'query',
      format: 'json',
      formatversion: '2',
      redirects: '1',
      titles: word,
      prop: 'extracts|info|pageprops|revisions',
      explaintext: '1',
      inprop: 'url',
      rvprop: 'ids',
    })
    const response = await fetchWithTimeout(
      `${origin}/w/api.php?${params}`,
      { headers: { 'User-Agent': SOURCE_USER_AGENT } },
      CONFIG.timeouts.source,
      signal
    )
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`Wikipedia ${language}:${word}: HTTP ${response.status}`)
    const data = await response.json()
    if (data.error)
      throw new Error(`Wikipedia ${language}:${word}: API ${data.error.code ?? 'error'}`)
    signal?.throwIfAborted()
    const query = data.query
    const page = query?.pages?.[0]
    if (
      !page ||
      page.missing ||
      page.invalid ||
      page.ns !== 0 ||
      typeof page.title !== 'string' ||
      typeof page.extract !== 'string' ||
      !page.extract.trim() ||
      page.pageprops?.disambiguation !== undefined
    )
      return null

    // Accept only the exact title or an explicit, continuous API redirect chain.
    let resolved = word
    const normalized = query.normalized ?? []
    if (!Array.isArray(normalized) || normalized.length > 1) return null
    for (const mapping of normalized) {
      if (!sameSpelling(mapping.from, resolved) || !sameSpelling(mapping.to, resolved)) return null
      resolved = mapping.to
    }
    const redirects = query.redirects ?? []
    if (!Array.isArray(redirects) || redirects.length > 5) return null
    const seen = new Set<string>()
    for (const redirect of redirects) {
      if (
        typeof redirect.from !== 'string' ||
        typeof redirect.to !== 'string' ||
        !sameSpelling(redirect.from, resolved) ||
        redirect.tofragment ||
        seen.has(redirect.to)
      )
        return null
      seen.add(redirect.to)
      resolved = redirect.to
    }
    if (!sameSpelling(resolved, page.title)) return null
    // Redirects to named films, people, etc. are not evidence for the queried phrase.
    if (!sameSpelling(word, page.title) && /\([^)]*\)$/.test(page.title)) return null
    const canonical = new URL(
      page.fullurl || `${origin}/wiki/${encodeURIComponent(page.title.replace(/ /g, '_'))}`
    )
    if (canonical.origin !== origin || !canonical.pathname.startsWith('/wiki/') || canonical.hash)
      return null
    const urlTitle = decodeURIComponent(canonical.pathname.slice(6)).replace(/_/g, ' ')
    if (!sameSpelling(urlTitle, page.title)) return null
    const result: WikipediaSource = {
      text: page.extract,
      url: canonical.href,
      requestedWord: word,
      resolvedWord: page.title,
      language,
      ...(Number.isInteger(page.revisions?.[0]?.revid)
        ? { revisionId: page.revisions[0].revid }
        : {}),
      ...(redirects.length && isSpellingRedirect(word, page.title)
        ? { variants: [{ word: page.title, relationship: 'redirect', url: canonical.href }] }
        : {}),
    }
    await cacheSource('wikipedia', word, result, undefined, language)
    signal?.throwIfAborted()
    return result
  } catch (error) {
    signal?.throwIfAborted()
    logSourceFailure('wikipedia', error, { word, language })
    throw error
  }
}
