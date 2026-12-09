import { toHiragana } from 'wanakana'
import { CONFIG } from './config'
import { compareLookupSupport } from './lookupEvidence'
import { LANGUAGES, candidateLanguages, languageFromName, type LanguageCode } from './languages'
import type { LexemeResearchSession } from './lexemeResearch'
import type { LookupCandidate, LookupResolution, SourceData, ScriptTarget } from './types'
import { canonicalizeWord, isValidWord } from './validation'
import { initialCapitalTitle } from './orthography'
import { normalizeScriptTargets } from './scriptTargets'
import { cacheSource, getCachedSource, getCachedWiktionaryToc } from './sourceCache'
import { extractWiktionaryLanguage, fetchWiktionaryPage } from './wiktionary'
import { fetchWithTimeout } from './fetchUtils'
import { proposeLookup } from './lookupFallback'
import { safeError } from './errorUtils'
import { logEvent } from './logEvents'
import { levenshteinDistance } from './spellcheck'

const LATIN = /^[\p{Script=Latin}\p{M}'’ -]+$/u
const KANA = /^[\p{Script=Hiragana}\p{Script=Katakana}ー]+$/u

/** Long vowels generate alternatives, never a globally accent-stripped identity. */
export function japaneseReadings(input: string): string[] {
  const word = canonicalizeWord(input)
  if (KANA.test(word)) return [toHiragana(word)]
  if (!LATIN.test(word)) return []
  const base = word
    .replace(/[āâ]/g, 'aa')
    .replace(/[īî]/g, 'ii')
    .replace(/[ūû]/g, 'uu')
    .replace(/[ēê]/g, 'ee')
  const variants = /[ōô]/.test(base)
    ? [base.replace(/[ōô]/g, 'ou'), base.replace(/[ōô]/g, 'oo')]
    : [base]
  return [
    ...new Set(variants.map((value) => toHiragana(value)).filter((value) => KANA.test(value))),
  ]
}

async function lookupSource(
  word: string,
  language: LanguageCode,
  session: LexemeResearchSession
): Promise<SourceData | null> {
  const heading = LANGUAGES[language].englishName
  const key = `wiktionaryLanguage:${heading}` as const
  const cached = await getCachedSource(key, word)
  const age = Date.now() - Date.parse(cached?.retrieval?.retrievedAt ?? '')
  if (cached && age >= 0 && age <= CONFIG.sourceCacheTTL * 1000) return cached
  const page = await fetchWiktionaryPage(word, 'en', session.signal, {
    fetchOnce: session.fetchOnce,
  })
  const source = page && extractWiktionaryLanguage(page, heading)
  if (source) await cacheSource(key, word, source)
  return source
}

function provenance(data: SourceData, evidence: string): LookupCandidate['provenance'][number] {
  return {
    sourceUrl: data.url,
    revisionId: data.revisionId,
    verifiedAt: data.retrieval!.retrievedAt,
    evidence,
  }
}

/** Search discovers possible table owners. Only their exact, language-scoped markup is evidence. */
async function discoverForms(word: string, language: LanguageCode, session: LexemeResearchSession) {
  const url = new URL('https://en.wiktionary.org/w/api.php')
  url.search = new URLSearchParams({
    action: 'query',
    list: 'search',
    srsearch: `"${word}" incategory:"${LANGUAGES[language].englishName} verbs"`,
    srlimit: '5',
    format: 'json',
  }).toString()
  const response = await fetchWithTimeout(url, {}, CONFIG.timeouts.source, session.signal)
  if (!response.ok) throw new Error(`Dictionary form discovery HTTP ${response.status}`)
  const payload = await response.json()
  if (!Array.isArray(payload.query?.search))
    throw new Error('Dictionary form discovery returned malformed results')
  return {
    words: payload.query.search
      .map((row: { title: string }) => canonicalizeWord(row.title))
      .filter(isValidWord) as string[],
    more: !!payload.continue,
  }
}

export interface ResolvedLookup {
  preserveExactEntry?: boolean
  resolution?: LookupResolution
  terminal?: SourceData
  originalTargets?: ScriptTarget[]
  verifiedCount?: number
  fallbackAttempted?: boolean
}

/** Verification is bounded across all discovery methods; model output is never evidence. */
export async function resolveLookup(
  word: string,
  session: LexemeResearchSession,
  hint?: LanguageCode
): Promise<ResolvedLookup> {
  const candidates = candidateLanguages(word).filter((code) =>
    ['ja', 'hi', 'ur', 'sa'].includes(code)
  )
  if (hint || candidates.length < 2) return resolveLookupLanguage(word, session, hint)
  // Devanagari alone cannot choose Hindi over Sanskrit. Exact entries take precedence;
  // otherwise both languages share the same source HTTP verification budget.
  try {
    const exact = await session
      .getBudget()
      .runLimited(Math.max(0, CONFIG.maxTotalFetches - session.getBudget().attempts), () =>
        Promise.all(candidates.map((code) => lookupSource(word, code, session)))
      )
    if (exact.some((data) => data?.entryGroups?.length && !data.lookup?.targets.length)) return {}
  } catch (error) {
    session.signal?.throwIfAborted()
    console.warn('[Lookup] Script language verification unavailable:', safeError(error))
    return {
      resolution: {
        originalInput: word,
        language: candidates[0],
        candidates: [],
        incomplete: true,
      },
    }
  }
  const results: ResolvedLookup[] = []
  let fallbackAttempted = false
  for (const code of candidates) {
    const result = await resolveLookupLanguage(word, session, code, !fallbackAttempted)
    fallbackAttempted ||= !!result.fallbackAttempted
    results.push(result)
  }
  const verified = results.flatMap((result) => result.resolution?.candidates ?? [])
  const incomplete =
    results.length !== candidates.length || results.some((result) => result.resolution?.incomplete)
  const preserveExactEntry = results.some((result) => result.preserveExactEntry)
  const unique =
    !preserveExactEntry && !incomplete && verified.length === 1
      ? results.find((result) => result.resolution?.selected)
      : undefined
  return {
    preserveExactEntry,
    resolution: {
      originalInput: word,
      language: unique?.resolution?.language ?? candidates[0],
      candidates: verified,
      sourceListed: results.flatMap((result) => result.resolution?.sourceListed ?? []),
      incomplete,
      selected: unique?.resolution?.selected,
    },
    terminal: unique?.terminal,
  }
}

async function resolveLookupLanguage(
  word: string,
  session: LexemeResearchSession,
  hint?: LanguageCode,
  allowFallback = true
): Promise<ResolvedLookup> {
  const scripts = candidateLanguages(word)
  const language =
    hint && ['ja', 'hi', 'ur', 'sa'].includes(hint)
      ? hint
      : !hint && scripts.length === 1 && ['ja', 'hi', 'ur', 'sa'].includes(scripts[0])
        ? scripts[0]
        : !hint && LATIN.test(word)
          ? 'ja'
          : undefined
  if (!language) return {}
  const resolution: LookupResolution = { originalInput: word, language, candidates: [] }
  let fallbackAttempted = false
  const budget = session.getBudget()
  const run = <T>(fn: () => Promise<T>) =>
    budget.runLimited(Math.max(0, CONFIG.maxTotalFetches - budget.attempts), fn)
  const source = (target: string) => run(() => lookupSource(target, language, session))
  const readings = language === 'ja' ? japaneseReadings(word) : []
  const matchingForms = new Set([word, ...readings])
  const terminals = new Map<string, SourceData>()
  const modelOnly = new Set<string>()
  const checkedSupport = new Map<string, 'unverified' | 'linked'>()
  const sourceMemo = new Map<string, Promise<SourceData | null>>()
  const cachedSource = (target: string) => {
    let pending = sourceMemo.get(target)
    if (!pending) {
      pending = source(target)
      sourceMemo.set(target, pending)
    }
    return pending
  }
  const candidateTargets = new Set<string>()
  const unverifiedRejections = new Set<string>()
  let preserveLatin = !hint && LATIN.test(word)
  let exact: SourceData | null = null
  let originalTargets: ScriptTarget[] = []
  try {
    exact = await source(word)
    if (
      exact?.spellingLemma ||
      (exact?.entryGroups?.length && !exact.lookup?.targets.length && !LATIN.test(word))
    )
      return {}
    if (LATIN.test(word)) {
      const capital = initialCapitalTitle(word)
      const titles = capital ? [word, capital] : [word]
      const targetsFromTocs = async (checkedTitles: string[]) => {
        const tocs = await Promise.all(checkedTitles.map((title) => getCachedWiktionaryToc(title)))
        return normalizeScriptTargets(
          tocs.flatMap((toc) =>
            (toc?.nonemptyHeadings ?? []).flatMap((heading) => {
              const code = languageFromName(heading)
              return code && candidateLanguages(word).includes(code)
                ? [{ word, language: code }]
                : []
            })
          )
        )
      }
      originalTargets = await targetsFromTocs(titles)
      if (preserveLatin) {
        if (!originalTargets.length) {
          if (await run(() => lookupSource(word, 'en', session))) {
            originalTargets = normalizeScriptTargets([...originalTargets, { word, language: 'en' }])
          } else if (capital) {
            if (await run(() => lookupSource(capital, 'en', session))) {
              originalTargets = normalizeScriptTargets([
                ...originalTargets,
                { word, language: 'en' },
              ])
            } else {
              // Fetching the capitalized Wiktionary page also populates its TOC,
              // which can attest non-English Latin-script entries (e.g. Spanish Macarena).
              originalTargets = await targetsFromTocs([capital])
            }
          }
        }
        preserveLatin = originalTargets.length > 0
        if (preserveLatin && !exact?.lookup?.targets.length) return {}
      }
    }
  } catch (error) {
    session.signal?.throwIfAborted()
    console.warn('[Lookup] Exact source unavailable:', safeError(error))
    return { resolution: { ...resolution, incomplete: true } }
  }
  const preserveExactEntry = !!exact?.lookup?.hasIndependentEntry
  if (preserveLatin || preserveExactEntry) {
    // Optional destinations have their own explicit-search research batch. They
    // must not spend the original entry's primary-source budget or freshness.
    if (exact && !exact.incomplete && !exact.lookup?.incomplete) {
      resolution.sourceListed = exact.lookup?.targets.map((target) => ({
        ...target,
        relationship: target.relationship === 'form' ? 'form' : 'romanization',
        sourceUrl: exact.url,
        provenance: [provenance(exact, `${word} ${target.relationship} of ${target.word}`)],
      }))
    }
    return { preserveExactEntry, originalTargets, resolution, verifiedCount: 0 }
  }
  type Pending = {
    word: string
    relationship: LookupCandidate['relationship']
    proof?: LookupCandidate['provenance']
    depth: number
    discovered?: boolean
    listed?: ScriptTarget
    model?: boolean
  }
  const queue: Pending[] = []
  const addLinks = (
    data: SourceData,
    relationship: LookupCandidate['relationship'],
    proofs: LookupCandidate['provenance'],
    depth: number,
    model = false
  ) => {
    resolution.incomplete ||= data.lookup?.incomplete
    for (const target of data.lookup?.targets ?? []) {
      queue.push({
        word: target.word,
        relationship: target.relationship === 'form' ? 'form' : relationship,
        proof: [
          ...proofs,
          provenance(data, `${data.requestedWord} ${target.relationship} of ${target.word}`),
        ],
        depth,
        model,
        ...(!data.incomplete && !data.lookup?.incomplete
          ? { listed: { ...target, sourceUrl: data.url } }
          : {}),
      })
    }
  }
  if (exact?.lookup?.targets.length)
    addLinks(exact, LATIN.test(word) ? 'romanization' : 'form', [], 0)
  else if (language === 'ja' && LATIN.test(word))
    for (const reading of readings)
      queue.push({ word: reading, relationship: 'romanization', depth: 0 })

  const defer = (item: Pending) => {
    resolution.incomplete = true
    const target = canonicalizeWord(item.word)
    // Preserve explicit source links when verification cannot finish. These are
    // never promoted to verified candidates or used to prove uniqueness.
    if (
      item.depth <= 3 &&
      item.listed &&
      item.proof?.length &&
      target !== word &&
      isValidWord(target) &&
      !resolution.sourceListed?.some((candidate) => candidate.word === target)
    ) {
      ;(resolution.sourceListed ??= []).push({
        ...item.listed,
        word: target,
        relationship: item.relationship,
        provenance: item.proof,
      })
    }
  }
  const drain = async () => {
    while (queue.length) {
      session.signal?.throwIfAborted()
      // Direct source relationships take priority over conversion/search/model
      // proposals. Every destination must still pass the relationship checks.
      queue.sort((a, b) =>
        compareLookupSupport(
          a.proof?.length ? 'linked' : 'unverified',
          b.proof?.length ? 'linked' : 'unverified'
        )
      )
      const topSupport: 'linked' | 'unverified' = queue[0].proof?.length ? 'linked' : 'unverified'
      // Batch parallel fetches only within the direct-link tier so unverified
      // proposals can never consume budget ahead of a stronger link discovered by item 1.
      const maxBatch =
        topSupport === 'linked'
          ? Math.min(4, Math.max(1, CONFIG.maxTotalFetches - budget.attempts))
          : 1
      const batch: Array<{
        item: (typeof queue)[number]
        target: string
        support: 'linked' | 'unverified'
      }> = []
      const batchTargets = new Set<string>()
      while (
        queue.length &&
        batch.length < maxBatch &&
        (queue[0].proof?.length ? 'linked' : 'unverified') === topSupport
      ) {
        const item = queue.shift()!
        const target = canonicalizeWord(item.word)
        const previous = checkedSupport.get(target)
        // Skip only if already checked with equal or stronger provenance (linked beats unverified).
        if (
          batchTargets.has(target) ||
          previous === 'linked' ||
          (previous === 'unverified' && topSupport === 'unverified')
        )
          continue
        if (item.depth > 3) {
          defer(item)
          continue
        }
        batchTargets.add(target)
        batch.push({ item, target, support: topSupport })
      }
      if (!batch.length) continue
      const fetched = await Promise.all(
        batch.map(async ({ item, target, support }) => {
          try {
            return { item, target, support, data: await cachedSource(target), error: undefined }
          } catch (error) {
            return { item, target, support, data: null, error }
          }
        })
      )
      for (const { item, target, support, data, error } of fetched) {
        checkedSupport.set(target, support)
        if (error !== undefined) {
          session.signal?.throwIfAborted()
          defer(item)
          console.warn('[Lookup] Candidate verification unavailable:', safeError(error))
          continue
        }
        if (!data) {
          if (item.proof?.length || item.discovered) defer(item)
          continue
        }
        if (!data.retrieval?.retrievedAt || data.incomplete) {
          defer(item)
          continue
        }
        const declared = data.lookup?.readings ?? []
        const readingMatch = declared.some(
          (reading) =>
            canonicalizeWord(reading) === word ||
            (language === 'ja' && japaneseReadings(reading).some((kana) => readings.includes(kana)))
        )
        const form = data.lookup?.forms.find((form) => matchingForms.has(canonicalizeWord(form)))
        const linked = !!item.proof?.length
        if (item.relationship === 'form' && !linked && !form) {
          unverifiedRejections.add(target)
          continue
        }
        const correction =
          item.relationship === 'correction' &&
          Math.min(...[target, ...declared].map((value) => levenshteinDistance(word, value))) <= 2
        if (!linked && !readingMatch && !form && !correction) {
          unverifiedRejections.add(target)
          continue
        }
        unverifiedRejections.delete(target)
        const relationship = form ? 'form' : item.relationship
        const proofs = [
          ...(item.proof ?? []),
          provenance(
            data,
            form
              ? `${form} in the inflection table for ${target}`
              : readingMatch
                ? `${target}: ${declared.join(', ')}`
                : `Dictionary entry for ${target}`
          ),
        ]
        if (data.lookup?.targets.length) {
          addLinks(data, relationship, proofs, item.depth + 1, item.model)
          if (!data.lookup.hasIndependentEntry) continue
        }
        if (!data.entryGroups?.length) {
          resolution.incomplete = true
          continue
        }
        if (candidateTargets.has(target)) continue
        candidateTargets.add(target)
        const candidate: LookupCandidate = {
          word: target,
          language,
          relationship,
          reading: declared[0],
          meaning: data.lookup?.meaning,
          sourceUrl: data.url,
          provenance: proofs,
        }
        resolution.candidates.push(candidate)
        if (item.model) modelOnly.add(target)
        terminals.set(target, data)
      }
    }
    if (unverifiedRejections.size > 0) resolution.incomplete = true
  }
  await drain()
  if (
    !preserveExactEntry &&
    !resolution.candidates.length &&
    budget.attempts < CONFIG.maxTotalFetches &&
    !preserveLatin
  ) {
    try {
      const discovered = await run(() => discoverForms(readings[0] ?? word, language, session))
      resolution.incomplete ||= discovered.more
      for (const target of discovered.words)
        queue.push({ word: target, relationship: 'form', depth: 0, discovered: true })
      await drain()
    } catch (error) {
      session.signal?.throwIfAborted()
      resolution.incomplete = true
      console.warn('[Lookup] Form discovery unavailable:', safeError(error))
    }
  }
  const needsFallback = !preserveExactEntry && !resolution.candidates.length && !preserveLatin
  if (needsFallback && CONFIG.features.lookupFallback && !allowFallback)
    logFallback({ language, input: word, outcome: 'skipped', reason: 'already_tried' })
  else if (
    needsFallback &&
    CONFIG.features.lookupFallback &&
    budget.attempts >= CONFIG.maxTotalFetches
  )
    logFallback({
      language,
      input: word,
      outcome: 'skipped',
      reason: 'fetch_budget_spent',
      fetches: budget.attempts,
    })
  if (needsFallback && budget.attempts < CONFIG.maxTotalFetches && allowFallback) {
    const proposed = await proposeLookup(word, language, session.signal)
    fallbackAttempted = CONFIG.features.lookupFallback
    // An unverified proposal is neither an absence nor proof of uniqueness.
    for (const candidate of proposed)
      queue.push({ ...candidate, depth: 0, discovered: true, model: true })
    await drain()
    if (CONFIG.features.lookupFallback && !resolution.candidates.length)
      resolution.incomplete = true
    if (CONFIG.features.lookupFallback) {
      // Sort each proposal into what verification made of it.
      const verified: string[] = []
      const rejected: string[] = []
      const unconfirmed: string[] = []
      for (const candidate of proposed) {
        const target = canonicalizeWord(candidate.word)
        const label = `${target} (${candidate.relationship})`
        if (candidateTargets.has(target)) verified.push(label)
        else if (unverifiedRejections.has(target)) rejected.push(label)
        else unconfirmed.push(label)
      }
      logFallback({
        language,
        input: word,
        outcome: verified.length ? 'verified' : proposed.length ? 'unverified' : 'empty',
        verified,
        rejected,
        unconfirmed,
        fetches: budget.attempts,
      })
    }
  }
  resolution.candidates.sort((a, b) =>
    compareLookupSupport(
      a.relationship === 'correction' ? 'unverified' : 'verified',
      b.relationship === 'correction' ? 'unverified' : 'verified'
    )
  )
  if (
    !preserveExactEntry &&
    !preserveLatin &&
    !resolution.incomplete &&
    resolution.candidates.length === 1 &&
    resolution.candidates[0].relationship !== 'correction'
  ) {
    const target = resolution.candidates[0]
    // A target's reading verifies a possible match, never the exhaustiveness of
    // a model's suggestions. A source-attested inflection is a separate relation.
    if (
      target.relationship === 'form' ||
      (!modelOnly.has(target.word) && terminals.get(target.word)?.spellingLemma)
    )
      resolution.selected = target
  }
  return {
    preserveExactEntry,
    resolution,
    originalTargets,
    verifiedCount: checkedSupport.size,
    fallbackAttempted,
    terminal: resolution.selected ? terminals.get(resolution.selected.word) : undefined,
  }
}

/**
 * One JSON line per fallback decision. `rejected` failed the relationship checks;
 * `unconfirmed` had no dictionary entry or could not be fetched.
 */
function logFallback(event: {
  language: LanguageCode
  input: string
  outcome: 'skipped' | 'empty' | 'unverified' | 'verified'
  reason?: string
  verified?: string[]
  rejected?: string[]
  unconfirmed?: string[]
  fetches?: number
}) {
  logEvent('info', '[Lookup] Fallback', event)
}
