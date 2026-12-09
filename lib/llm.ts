import { canonicalizeWord, sameSpelling } from './orthography'
import { normalizeScriptTargets } from './scriptTargets'
import {
  EtymologyResult,
  LlmUsage,
  SourceReference,
  SourceRecord,
  ResearchContext,
  LexicalHistory,
  LexicalHistoryCandidate,
  AncestryBranch,
  ResearchEntryContext,
  LexemeRef,
  PARTS_OF_SPEECH,
} from './types'
import { buildSystemPrompt, buildUserPrompt } from './prompts'
import { buildResearchPrompt } from './research'
import { enrichAncestryGraph, pruneUngroundedStages } from './etymologyEnricher'
import { EtymologyResultSchema } from './schemas/etymology'
import { stripNullsDeep } from './schemas/llm-schema'
import { createSectionScanner } from './sectionScanner'
import { CONFIG } from './config'
import { usageToUSD } from './costGuard'
import {
  assertCompleteResponse,
  buildSynthesisRequest,
  createOpenRouterResponse,
  extractOutputText,
  extractUsage,
  getLlmUsageFromError,
  OpenRouterHttpError,
  streamOpenRouterResponse,
} from './openrouterResponses'
import {
  LANGUAGES,
  lexicalLanguageName,
  type LanguageCode,
  type EtymologyStratum,
} from './languages'
import { normalizeLanguageName, type ParsedEtymChain, type ParsedEtymLink } from './etymologyParser'
import { safeError } from './errorUtils'
import { logEvent } from './logEvents'
import {
  lexicalSourceRecords,
  mainSourceRecords,
  relatedSourceRecords,
  rootSourceRecords,
  sourceEvidenceRole,
  sourceSpelling,
} from './researchSources'

export interface SynthesisResult {
  result: EtymologyResult
  usage: LlmUsage
}

class MalformedModelOutputError extends Error {
  readonly usage: LlmUsage

  constructor(message: string, usage: LlmUsage) {
    super(message)
    this.name = 'MalformedModelOutputError'
    this.usage = usage
  }
}

function addUsage(total: LlmUsage, delta: LlmUsage): void {
  // usageToUSD prefers costUSD over tokens, so once any attempt reports a cost,
  // price the token-only attempts too or their spend would drop out of the total.
  if (total.costUSD !== undefined || delta.costUSD !== undefined) {
    total.costUSD = (total.costUSD ?? usageToUSD(total)) + (delta.costUSD ?? usageToUSD(delta))
  }
  total.inputTokens += delta.inputTokens
  total.outputTokens += delta.outputTokens
}

function isAbortLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }

  const maybe = error as { name?: unknown; message?: unknown; cause?: unknown }
  if (maybe.name === 'AbortError') {
    return true
  }

  if (typeof maybe.message === 'string' && maybe.message.toLowerCase().includes('abort')) {
    return true
  }

  if (maybe.cause && typeof maybe.cause === 'object') {
    const cause = maybe.cause as { name?: unknown; message?: unknown }
    if (cause.name === 'AbortError') {
      return true
    }

    if (typeof cause.message === 'string' && cause.message.toLowerCase().includes('abort')) {
      return true
    }
  }

  return false
}

function timeoutErrorMessage(timeoutMs: number): string {
  return `OpenRouter request timeout after ${timeoutMs}ms`
}

export function isTransientSynthesisError(error: unknown): boolean {
  if (!(error instanceof Error) || isAbortLikeError(error)) return false
  if (
    /\b(?:quota|credits?|balance|billing|payment|unauthori[sz]ed|authentication|invalid[ _-]?(?:api[ _-]?)?key)\b/i.test(
      error.message
    )
  )
    return false
  if (error instanceof OpenRouterHttpError)
    return [408, 429, 500, 502, 503, 504].includes(error.status)
  if (/^(?:OpenRouter request|Request) timeout after \d+ms$/.test(error.message)) return true
  const cause = (error as Error & { cause?: { code?: string } }).cause
  return (
    error instanceof TypeError &&
    (error.message === 'fetch failed' || error.message === 'Failed to fetch') &&
    (!cause?.code ||
      [
        'ECONNRESET',
        'ECONNREFUSED',
        'ETIMEDOUT',
        'EAI_AGAIN',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_SOCKET',
      ].includes(cause.code))
  )
}

function waitForSynthesisRetry(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, 250)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

function extractJsonObjectChunk(text: string): string | null {
  let start = -1
  let depth = 0
  let inString = false
  let escaped = false

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]

    if (inString) {
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }

    if (char === '"') {
      inString = true
      continue
    }

    if (char === '{') {
      if (depth === 0) {
        start = i
      }
      depth += 1
      continue
    }

    if (char === '}') {
      if (depth === 0) {
        continue
      }

      depth -= 1
      if (depth === 0 && start >= 0) {
        return text.slice(start, i + 1)
      }
    }
  }

  return null
}

function parseGeneratedJson(text: string): EtymologyResult {
  const trimmed = text.trim()
  if (trimmed.length > 0) {
    try {
      const raw = JSON.parse(trimmed)
      if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        return raw as EtymologyResult
      }
    } catch {
      // Fall through to markdown-fenced and balanced-object extraction.
    }
  }

  const candidates: string[] = []
  const fencedMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)
  if (fencedMatch?.[1]) {
    candidates.push(fencedMatch[1].trim())
  }

  const objectChunk = extractJsonObjectChunk(text)
  if (objectChunk) {
    candidates.push(objectChunk)
  }

  for (const candidate of candidates) {
    try {
      const raw = JSON.parse(candidate)
      if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        return raw as EtymologyResult
      }
    } catch {
      continue
    }
  }

  throw new Error('Could not parse a JSON object from model output')
}

/**
 * Sanitize a suggestion word: strip parenthetical annotations, descriptions,
 * em-dashes, and other noise the LLM may include despite instructions.
 * Returns just the word itself.
 */
function sanitizeSuggestionWord(raw: string): string {
  let text = raw.trim()

  text = text.replace(/\s*\([^)]*\).*$/, '')
  text = text.replace(/\s*[—–].*$/, '')
  text = text.replace(/\s+-\s+.*$/, '')
  text = text.replace(/:\s*.{5,}$/, '')
  text = text.replace(/[.,;:!?]+$/, '').trim()

  if (text.length > 40) {
    const match = text.match(/^[\p{L}\p{M}'’ʼ‐‑-]+(?:\s[\p{L}\p{M}'’ʼ‐‑-]+)?/u)
    if (match) text = match[0]
  }

  return text || raw.trim()
}

function sanitizeSuggestions(result: EtymologyResult): void {
  if (!result.suggestions) return

  const fields = ['synonyms', 'antonyms', 'homophones', 'easilyConfusedWith', 'seeAlso'] as const

  for (const field of fields) {
    const arr = result.suggestions[field]
    if (arr) {
      result.suggestions[field] = arr.map(sanitizeSuggestionWord).filter((word) => word.length > 0)
    }
  }
}

function dedupeStrings(values: string[]): string[] {
  return Array.from(new Set(values))
}

interface SupplementalSourceSignals {
  incelsWiki: boolean
  wikipedia: boolean
}

const MIN_SIGNIFICANT_INCELS_CHARS = 120
const MIN_SIGNIFICANT_WIKIPEDIA_CHARS = 120
const INCELS_USAGE_SIGNALS =
  /\b(incel|femcel|blackpill|redpill|looksmax|manosphere|internet|slang|term|coined|refers to|used)\b/i
const WIKIPEDIA_USAGE_SIGNALS = /\b(slang|colloquial(?:ly|ism)?|internet memes?)\b/i

function hasIncelsUsageEvidence(text: string): boolean {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length >= MIN_SIGNIFICANT_INCELS_CHARS && INCELS_USAGE_SIGNALS.test(compact)
}

function getSupplementalSourceSignals(researchContext: ResearchContext): SupplementalSourceSignals {
  const sources = mainSourceRecords(researchContext.mainWord)
  const textFor = (provider: 'incelsWiki' | 'wikipedia') =>
    sources
      .filter((source) => source.provider === provider)
      .map((source) => source.data.text)
      .join('\n')
      .replace(/\s+/g, ' ')
      .trim()
  const incelsText = textFor('incelsWiki')
  const wikipediaText = textFor('wikipedia')

  const incelsWiki = hasIncelsUsageEvidence(incelsText)
  const wikipedia =
    wikipediaText.length >= MIN_SIGNIFICANT_WIKIPEDIA_CHARS &&
    WIKIPEDIA_USAGE_SIGNALS.test(wikipediaText)

  return { incelsWiki, wikipedia }
}

function sanitizeModernUsage(result: EtymologyResult, researchContext: ResearchContext): void {
  const modernUsage = result.modernUsage
  if (!modernUsage) return

  if (!modernUsage.hasSlangMeaning) {
    result.modernUsage = { hasSlangMeaning: false }
    return
  }

  // Research for other languages deliberately excludes slang-only English sources.
  if (result.language !== 'en') {
    result.modernUsage = { hasSlangMeaning: false }
    return
  }

  const supplementalSignals = getSupplementalSourceSignals(researchContext)
  const hasSupplementalSlangEvidence =
    supplementalSignals.incelsWiki || supplementalSignals.wikipedia
  if (!hasSupplementalSlangEvidence) {
    result.modernUsage = { hasSlangMeaning: false }
    return
  }

  const compact = (value: string) => value.replace(/\s+/g, ' ').trim()
  const slangDefinition = modernUsage.slangDefinition ? compact(modernUsage.slangDefinition) : ''
  const popularizedBy = modernUsage.popularizedBy ? compact(modernUsage.popularizedBy) : ''
  const contexts = dedupeStrings(
    (modernUsage.contexts ?? [])
      .map(compact)
      .filter((context) => context.length >= 3 && context.length <= 50)
  ).slice(0, 4)
  const notableReferences = dedupeStrings(
    (modernUsage.notableReferences ?? [])
      .map(compact)
      .filter((reference) => reference.length >= 6 && reference.length <= 140)
  ).slice(0, 3)

  const lowSignalPattern =
    /^slang term$|^internet slang$|^modern slang$|^used online$|^expression$/i
  const definitionWordCount = slangDefinition.split(/\s+/).filter(Boolean).length
  const hasSubstantiveDefinition =
    slangDefinition.length >= 24 &&
    definitionWordCount >= 5 &&
    !lowSignalPattern.test(slangDefinition.toLowerCase())
  const hasContextSignals =
    popularizedBy.length >= 3 || contexts.length > 0 || notableReferences.length > 0

  if (!hasSubstantiveDefinition || !hasContextSignals) {
    result.modernUsage = { hasSlangMeaning: false }
    return
  }

  result.modernUsage = {
    hasSlangMeaning: true,
    slangDefinition,
    ...(popularizedBy ? { popularizedBy } : {}),
    ...(contexts.length > 0 ? { contexts } : {}),
    ...(notableReferences.length > 0 ? { notableReferences } : {}),
  }
}

interface SynthesisOptions {
  model?: string
  signal?: AbortSignal
  /**
   * Selects streaming transport and publishes validated entry fields once.
   * Source-defined primary-history fields can arrive before the complete
   * histories array; collection metadata waits for the full identity check.
   * Malformed streaming output is not retried within the transport because
   * sections already on the wire cannot be retracted.
   */
  onSection?: (section: string, data: unknown) => void
  /** Fires as soon as histories[0].pronunciation streams in (before lore/ancestry complete). */
  onEarlyPronunciation?: (pronunciation: string) => void
  /**
   * Checked before a retry attempt. Returning false fails the synthesis with
   * the first attempt's error instead of paying for another call, for example
   * once the monthly budget has been reached.
   */
  allowRetry?: () => Promise<boolean>
}

type LlmCallOptions = SynthesisOptions & {
  language: LanguageCode
  onHistory?: (history: unknown) => void
}

async function callLlm(
  userPrompt: string,
  options: LlmCallOptions
): Promise<{
  text: string
  usage: LlmUsage
}> {
  const request = buildSynthesisRequest(userPrompt, options.model)
  request.instructions = buildSystemPrompt(options.language)
  const onSection = options.onSection

  try {
    if (!onSection) {
      const response = await createOpenRouterResponse(request, CONFIG.timeouts.llm, options.signal)
      return { text: extractOutputText(response), usage: extractUsage(response) }
    }

    const onHistory = options.onHistory
    const onEarlyPronunciation = options.onEarlyPronunciation
    const scanner = createSectionScanner(
      (section, data) => onSection(section, stripNullsDeep(data)),
      onHistory
        ? (section, _index, data) => {
            if (section === 'histories') onHistory(stripNullsDeep(data))
          }
        : undefined,
      onEarlyPronunciation
        ? (section, index, field, data) => {
            if (
              section === 'histories' &&
              index === 0 &&
              field === 'pronunciation' &&
              typeof data === 'string'
            ) {
              onEarlyPronunciation(data)
            }
          }
        : undefined
    )

    let streamedText = ''
    const response = await streamOpenRouterResponse(
      request,
      (token) => {
        streamedText += token
        scanner.push(token)
      },
      CONFIG.timeouts.llm,
      options.signal
    )

    assertCompleteResponse(response)
    if (streamedText.length === 0) {
      // Some providers deliver the text only in the final response event;
      // feed it through the scanner so section events still fire.
      streamedText = extractOutputText(response)
      scanner.push(streamedText)
    }

    return { text: streamedText, usage: extractUsage(response) }
  } catch (error) {
    if (options.signal?.aborted) {
      throw error // caller-initiated cancellation, not a timeout
    }
    if (isAbortLikeError(error)) {
      // Keep the billed usage the transport attached; the timeout still cost money.
      const usage = getLlmUsageFromError(error)
      throw Object.assign(
        new Error(timeoutErrorMessage(CONFIG.timeouts.llm)),
        usage ? { usage } : {}
      )
    }
    if (error instanceof SyntaxError) {
      throw new MalformedModelOutputError(
        'Failed to parse LLM response: invalid provider JSON',
        getLlmUsageFromError(error) ?? { inputTokens: 0, outputTokens: 0 }
      )
    }
    throw error
  }
}

async function generateEtymologyResponse(
  userPrompt: string,
  options: LlmCallOptions
): Promise<{
  result: EtymologyResult
  usage: LlmUsage
}> {
  const { text, usage } = await callLlm(userPrompt, options)
  try {
    // Strict mode encodes optional fields as null; the app uses absent fields.
    const result = stripNullsDeep(parseGeneratedJson(text))
    sanitizeSuggestions(result)
    return { result, usage }
  } catch (error) {
    throw new MalformedModelOutputError(`Failed to parse LLM response: ${error}`, usage)
  }
}

export function isRecoverableValidationError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith('Schema validation failed:') &&
    !isAbortLikeError(error)
  )
}

function attachSources(result: EtymologyResult, researchContext: ResearchContext): EtymologyResult {
  const sources: SourceReference[] = []
  const seen = new Map<string, SourceReference>()
  const word = researchContext.mainWord.word
  const main = mainSourceRecords(researchContext.mainWord)
  const scoped = researchContext.entryContexts?.filter((entry) => entry.sourceTitle)
  const lookups: { word: string; records: SourceRecord[]; historyId?: string }[] = [
    ...(scoped?.length
      ? scoped.map((entry) => ({
          word,
          historyId: entry.id,
          records: main.filter(
            (record) =>
              sourceSpelling(record, word, main) === entry.sourceTitle ||
              entry.spellingVariants?.some((v) => !v.entryOnly && v.sourceUrl === record.data.url)
          ),
        }))
      : [{ word, records: main }]),
    ...researchContext.rootResearch.map((root) => ({
      word: root.lexeme?.word ?? root.root,
      records: rootSourceRecords(root),
      historyId: root.parentHistoryId,
    })),
    ...researchContext.relatedResearch.map((related) => ({
      word: related.lexeme?.word ?? related.term,
      records: relatedSourceRecords(related),
    })),
  ]
  for (const lookup of lookups) {
    const { word, records } = lookup
    const historyId = lookup.historyId
    for (const record of records) {
      if (record.provider === 'incelsWiki' && !hasIncelsUsageEvidence(record.data.text)) continue
      // A portal can host several independent dictionaries at the same URL.
      // Conversely, direct and recovered copies of one publisher are one source.
      const urls = new Set([
        record.data.url,
        ...(record.data.entryGroups ?? []).flatMap((group) =>
          group.sourceUrl ? [group.sourceUrl] : []
        ),
      ])
      for (const url of urls) {
        const key = `${record.provider}:${url}:${word}`
        const existing = seen.get(key)
        if (existing) {
          if (historyId && existing.historyIds && !existing.historyIds.includes(historyId))
            existing.historyIds.push(historyId)
          if (!historyId) delete existing.historyIds
          continue
        }
        const source: SourceReference = {
          name: record.provider,
          url,
          word,
          sourceFamily: record.sourceFamily,
          ...(historyId ? { historyIds: [historyId] } : {}),
          ...(record.data.license ? { license: record.data.license } : {}),
          ...(record.provider === 'multilingualDictionary' && !record.data.license
            ? { license: 'Per-entry attribution and license are provided by FreeDictionaryAPI' }
            : {}),
        }
        sources.push(source)
        seen.set(key, source)
      }
    }
  }
  for (const entry of researchContext.entryContexts ?? []) {
    if (entry.originReference)
      sources.push({
        name: entry.source,
        ...entry.originReference,
        historyIds: [entry.id],
        sourceFamily: 'wiktionary',
      })
  }
  result.sources = sources.length ? sources : [{ name: 'synthesized' }]
  return result
}

function identityDiff(fields: string[], history: object, candidate: object | undefined): string {
  const brief = (value: unknown) => {
    const text = JSON.stringify(value) ?? 'undefined'
    return text.length > 80 ? `${text.slice(0, 77)}...` : text
  }
  if (!candidate) return '(no source-defined history has this id)'
  return `(${fields
    .map(
      (field) =>
        `${field}: expected ${brief((candidate as Record<string, unknown>)[field])}, got ${brief((history as Record<string, unknown>)[field])}`
    )
    .join('; ')})`
}

// The source graph owns a history's classification; the model only echoes it. When the echo drifts
// (say, a definition reading "past tense of plummet" tempts it to call a source "lemma" a "form"),
// restore the source values rather than fail the whole lookup.
const CLASSIFICATION_FIELDS = ['queryNodeId', 'lemmaNodeId', 'entryKind', 'formOf'] as const

function adoptSourceClassification(
  history: LexicalHistory,
  candidate: LexicalHistoryCandidate,
  researchContext: ResearchContext
): void {
  const formOfMatches = candidate.formOf
    ? history.formOf?.word === candidate.formOf.word &&
      history.formOf.language === candidate.formOf.language
    : history.formOf === undefined
  const changed = CLASSIFICATION_FIELDS.filter((field) =>
    field === 'formOf' ? !formOfMatches : history[field] !== candidate[field]
  )
  if (!changed.length) return
  logEvent('warn', '[LLM] Restored history classification', {
    word: researchContext.mainWord.word,
    language: researchContext.language,
    historyId: history.id,
    diff: identityDiff([...changed], history, candidate),
  })
  history.queryNodeId = candidate.queryNodeId
  history.lemmaNodeId = candidate.lemmaNodeId
  history.entryKind = candidate.entryKind
  if (candidate.formOf) history.formOf = { ...candidate.formOf }
  else delete history.formOf
}

function sameStrings(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false
  const sortedRight = [...right].sort()
  return [...left].sort().every((value, index) => value === sortedRight[index])
}

function sameLexeme(form: string, language: string, lexeme: LexemeRef): boolean {
  return (
    sameSpelling(form, lexeme.word) &&
    lexicalLanguageName(language) === lexicalLanguageName(lexeme.language)
  )
}

function sourceStrata(
  entry: ResearchEntryContext,
  chains: ParsedEtymChain[]
): Set<EtymologyStratum> {
  const supported = new Set<EtymologyStratum>()
  const affirmative = (entry.etymologyText ?? '')
    .split(/\n|(?<=[.!?])\s+/u)
    .filter(
      (sentence) =>
        !/\b(?:although|not|never|mistaken|incorrect|disputed|described as|rather than)\b/i.test(
          sentence
        )
    )
    .join('\n')
  if (/\bwasei[ -]kango\b/i.test(affirmative)) supported.add('wasei-kango')
  if (/\bwasei[ -]eigo\b|\bpseudo-anglicism\b/i.test(affirmative)) supported.add('wasei-eigo')
  if (
    /(?:^|\n)(?:(?:The (?:word|term) is|A|An) )?(?:wago|native Japanese)\b/i.test(affirmative) ||
    /\b(?:from|inherited from) (?:Old Japanese|Classical Japanese|Proto-Japonic)\b/i.test(
      affirmative
    )
  )
    supported.add('wago')
  if (
    !supported.has('wasei-kango') &&
    /\bkango\b|\bSino-Japanese\b|\bfrom (?:Middle|Old) Chinese\b/i.test(affirmative)
  )
    supported.add('kango')
  if (/(?:^|\n)(?:(?:The (?:word|term) is|A|An) )?hybrid\b/i.test(affirmative))
    supported.add('hybrid')
  if (
    /\bgairaigo\b/i.test(affirmative) ||
    chains.some(
      (chain) =>
        chain.evidenceScopeId === entry.evidenceScopeId &&
        !chain.subject &&
        chain.links.some(
          (link) =>
            !/Japanese|Japonic|Chinese/i.test(link.language) &&
            /\b(?:borrowed )?from\s+(?:the\s+)?/i.test(link.rawSnippet) &&
            affirmative.includes(link.rawSnippet)
        )
    )
  )
    supported.add('gairaigo')
  return supported
}

function branchContains(branch: AncestryBranch, lexeme: LexemeRef): boolean {
  return branch.stages.some((stage) => sameLexeme(stage.form, stage.stage, lexeme))
}

function validateContinuationOrder(branch: AncestryBranch, chain: ParsedEtymChain): void {
  if (!chain.subject) return
  let younger = branch.stages.findIndex((stage) =>
    sameLexeme(stage.form, stage.stage, chain.subject!)
  )
  if (younger < 0) return
  for (const link of chain.links) {
    const position = branch.stages.findIndex((stage) =>
      sameLexeme(stage.form, stage.stage, { word: link.form, language: link.language })
    )
    if (position < 0) continue
    if (position >= younger)
      throw new Error('Schema validation failed: continuation ancestry must occur before its donor')
    younger = position
  }
}

function clippingPath(
  query: LexemeRef,
  merge: LexemeRef,
  entry: ResearchEntryContext,
  chains: ParsedEtymChain[],
  visited = new Set<string>()
): LexemeRef[] | undefined {
  if (sameLexeme(query.word, query.language, merge)) return [query]
  const key = `${query.language}:${canonicalizeWord(query.word)}`
  if (visited.has(key)) return
  const nextVisited = new Set([...visited, key])
  const targets = chains
    .filter(
      (chain) => chain.subject && sameLexeme(chain.subject.word, chain.subject.language, query)
    )
    .flatMap((chain) =>
      chain.links
        .filter((link) => link.relation === 'derived_from')
        .map((link) => ({ word: link.form, language: link.language }))
    )
  if (entry.formOf && sameSpelling(query.word, entry.formOf.word) === false && visited.size === 0)
    targets.push(entry.formOf)
  for (const target of targets) {
    if (lexicalLanguageName(target.language) !== lexicalLanguageName(query.language)) continue
    const tail = clippingPath(target, merge, entry, chains, nextVisited)
    if (tail) return [query, ...tail]
  }
}

function matchesHistoricalMergeForm(link: ParsedEtymLink, form: string): boolean {
  if (sameSpelling(link.form, form)) return true
  if (link.variants?.some((variant) => sameSpelling(variant, form))) return true
  const target = canonicalizeWord(form)
  const anchor = canonicalizeWord(link.form)
  if (!target.includes(' ') || !target.startsWith(`${anchor} `)) return false
  const snippet = canonicalizeWord(link.rawSnippet)
  const escaped = anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(
    `(?:^|[^\\p{L}\\p{M}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{M}\\p{N}])`,
    'u'
  ).exec(snippet)
  if (!match) return false
  const start = match.index + (match[0].length - anchor.length)
  const clause = snippet
    .slice(start)
    .split(/[.,;:!?()[\]“”"]/u, 1)[0]
    .split(
      /\s+(?:from|literally|meaning|short|equivalent|analysable|analyzable|of|with|and|or)\b/u,
      1
    )[0]
    .trim()
  return clause === target
}

function sameStageLanguage(left: string, right: string): boolean {
  return (
    canonicalizeWord(normalizeLanguageName(left)) === canonicalizeWord(normalizeLanguageName(right))
  )
}

function isAttestedHistoricalComponent(
  terminal: { form: string; stage: string },
  mergeForm: string,
  compounds: ParsedEtymChain[],
  primaryChains: ParsedEtymChain[],
  wholeChains: ParsedEtymChain[],
  entry: ResearchEntryContext
): boolean {
  if (
    compounds.some((chain) =>
      chain.links.some(
        (link) =>
          link.relation === 'compound_from' &&
          sameLexeme(terminal.form, terminal.stage, { word: link.form, language: link.language })
      )
    )
  )
    return true
  if (
    primaryChains.some(
      (chain) =>
        chain.evidenceScopeId !== entry.evidenceScopeId &&
        ((chain.subject && sameLexeme(terminal.form, terminal.stage, chain.subject)) ||
          chain.links.some(
            (link) =>
              (sameStageLanguage(terminal.stage, link.language) &&
                (sameSpelling(terminal.form, link.form) ||
                  Boolean(
                    link.variants?.some((variant) => sameSpelling(terminal.form, variant))
                  ))) ||
              sameLexeme(terminal.form, terminal.stage, {
                word: link.form,
                language: link.language,
              })
          ))
    )
  )
    return true
  if (
    wholeChains.some((chain) =>
      chain.links.some(
        (link) =>
          sameStageLanguage(terminal.stage, link.language) &&
          (sameSpelling(terminal.form, link.form) ||
            Boolean(link.variants?.some((variant) => sameSpelling(terminal.form, variant))))
      )
    )
  )
    return true
  const mergeTokens = canonicalizeWord(mergeForm).split(' ')
  return mergeTokens.length > 1 && mergeTokens.some((token) => sameSpelling(token, terminal.form))
}

/** Evidence follows its attested component or donor, rather than the entire history's scope union. */
function enrichScopedHistory(
  history: LexicalHistory,
  entry: ResearchEntryContext,
  context: ResearchContext,
  chains: ParsedEtymChain[],
  sourceWasei: boolean
): void {
  const graph = history.ancestryGraph
  const query = {
    word: context.mainWord.word,
    language: LANGUAGES[context.language ?? 'en'].englishName,
  }
  const primaryChains = chains.filter((chain) => !chain.corroborationOnly)
  const corroborationChains = chains.filter((chain) => chain.corroborationOnly)
  const compounds = primaryChains.filter(
    (chain) => chain.subject && chain.links.some((link) => link.relation === 'compound_from')
  )
  const wholeChains = primaryChains.filter(
    (chain) =>
      !chain.subject ||
      sameLexeme(chain.subject.word, chain.subject.language, query) ||
      (entry.formOf && sameLexeme(chain.subject.word, chain.subject.language, entry.formOf))
  )
  const isWholeLink = (link: ParsedEtymLink) =>
    link.relation !== 'compound_from' &&
    !compounds.some(
      (compound) =>
        sameLexeme(link.form, link.language, compound.subject!) ||
        compound.links.some((component) =>
          sameLexeme(link.form, link.language, {
            word: component.form,
            language: component.language,
          })
        )
    )
  const wholeAccount = wholeChains.some((chain) => chain.links.some(isWholeLink))
  if (compounds.length && !wholeAccount && graph.branches.length && !graph.mergePoint)
    throw new Error('Schema validation failed: source compound requires its attested merge')
  const hasCompoundGraph =
    compounds.length > 0 && (Boolean(graph.mergePoint) || graph.branches.length > 1)
  const matchesQueryCompound =
    Boolean(graph.mergePoint) &&
    compounds.some(
      (chain) =>
        sameSpelling(chain.subject!.word, graph.mergePoint!.form) &&
        lexicalLanguageName(chain.subject!.language) === query.language
    )
  if (hasCompoundGraph && (context.language === 'ja' || !wholeAccount || matchesQueryCompound)) {
    const merging = compounds.filter(
      (chain) =>
        graph.mergePoint &&
        sameSpelling(chain.subject!.word, graph.mergePoint.form) &&
        lexicalLanguageName(chain.subject!.language) === query.language
    )
    const targets = merging.flatMap((chain) =>
      chain.links.filter((link) => link.relation === 'compound_from')
    )
    if (targets.length < 2 || graph.branches.length < 2)
      throw new Error('Schema validation failed: compound merge lacks its source-attested identity')
    const used = new Set<string>()
    for (const branch of graph.branches) {
      const terminal = branch.stages.at(-1)
      const target =
        terminal &&
        targets.find((link) =>
          sameLexeme(terminal.form, terminal.stage, { word: link.form, language: link.language })
        )
      if (!target)
        throw new Error('Schema validation failed: ancestry branch is not an attested component')
      const key = `${target.language}:${canonicalizeWord(target.form)}`
      if (used.has(key)) throw new Error('Schema validation failed: duplicated source component')
      used.add(key)
      const evidence = primaryChains.filter((chain) =>
        merging.includes(chain)
          ? chain.links.some((link) => link === target)
          : chain.subject &&
            branchContains(branch, chain.subject) &&
            chain.evidenceScopeId !== entry.evidenceScopeId
      )
      evidence
        .filter((chain) => !merging.includes(chain))
        .forEach((chain) => validateContinuationOrder(branch, chain))
      enrichAncestryGraph({ branches: [branch] }, [...evidence, ...corroborationChains])
      if (context.language === 'ja' && branch.stages.some((stage) => stage.confidence === 'low'))
        throw new Error('Schema validation failed: component branch has unsupported ancestry')
    }
    // A merge has no stage language field. Its source relationship establishes
    // query-language identity; only its explicit clipping/form path may follow it.
    const postForms = clippingPath(query, merging[0].subject!, entry, primaryChains)
    if (!postForms)
      throw new Error(
        'Schema validation failed: compound merge has no source-attested path to the query'
      )
    for (const stage of graph.postMerge ?? []) {
      if (!postForms.some((lexeme) => sameLexeme(stage.form, stage.stage, lexeme)))
        throw new Error('Schema validation failed: post-merge ancestry is not source-attested')
    }
    enrichAncestryGraph({ branches: [], postMerge: graph.postMerge }, [
      ...primaryChains.filter(
        (chain) => !chain.subject || sameLexeme(chain.subject.word, chain.subject.language, query)
      ),
      ...corroborationChains,
    ])
  } else if (hasCompoundGraph) {
    if (!graph.mergePoint || graph.branches.length < 2)
      throw new Error('Schema validation failed: compound merge lacks its source-attested identity')
    const matchingWholeChains = wholeChains
      .map((chain) => ({
        chain,
        linkIndex: chain.links.findIndex(
          (link) => isWholeLink(link) && matchesHistoricalMergeForm(link, graph.mergePoint!.form)
        ),
      }))
      .filter((item) => item.linkIndex >= 0)
    if (!matchingWholeChains.length)
      throw new Error('Schema validation failed: compound merge lacks its source-attested identity')
    const used = new Set<string>()
    for (const branch of graph.branches) {
      const terminal = branch.stages.at(-1)
      if (
        !terminal ||
        !isAttestedHistoricalComponent(
          terminal,
          graph.mergePoint.form,
          compounds,
          primaryChains,
          wholeChains,
          entry
        )
      )
        throw new Error('Schema validation failed: ancestry branch is not an attested component')
      const key = `${canonicalizeWord(normalizeLanguageName(terminal.stage))}:${canonicalizeWord(terminal.form)}`
      if (used.has(key)) throw new Error('Schema validation failed: duplicated source component')
      used.add(key)
      const evidence = primaryChains.filter(
        (chain) =>
          !chain.subject ||
          sameLexeme(chain.subject.word, chain.subject.language, query) ||
          (entry.formOf && sameLexeme(chain.subject.word, chain.subject.language, entry.formOf)) ||
          branchContains(branch, chain.subject) ||
          sameSpelling(branch.root, chain.subject.word) ||
          (chain.evidenceScopeId !== entry.evidenceScopeId &&
            chain.links.some(
              (link) =>
                sameStageLanguage(terminal.stage, link.language) &&
                (sameSpelling(terminal.form, link.form) ||
                  Boolean(link.variants?.some((variant) => sameSpelling(terminal.form, variant))))
            ))
      )
      evidence
        .filter((chain) => chain.evidenceScopeId !== entry.evidenceScopeId)
        .forEach((chain) => validateContinuationOrder(branch, chain))
      enrichAncestryGraph({ branches: [branch] }, [
        ...evidence.filter(
          (chain) => !chain.links.some((link) => link.relation === 'compound_from')
        ),
        ...corroborationChains,
      ])
    }
    const chainPositions = new Map<ParsedEtymChain, number>(
      matchingWholeChains.map((item) => [item.chain, item.linkIndex])
    )
    let seenFormOf = false
    let seenQuery = false
    for (const stage of graph.postMerge ?? []) {
      const isQueryStage =
        sameSpelling(stage.form, query.word) &&
        (lexicalLanguageName(stage.stage) === query.language ||
          sameStageLanguage(stage.stage, `Modern ${query.language}`))
      if (isQueryStage) {
        if (seenQuery)
          throw new Error('Schema validation failed: post-merge ancestry is not source-attested')
        seenQuery = true
        continue
      }
      if (entry.formOf && sameLexeme(stage.form, stage.stage, entry.formOf)) {
        if (seenQuery || seenFormOf)
          throw new Error('Schema validation failed: post-merge ancestry is not source-attested')
        seenFormOf = true
        continue
      }
      if (seenQuery || seenFormOf)
        throw new Error('Schema validation failed: post-merge ancestry is not source-attested')
      let matched = false
      for (const item of matchingWholeChains) {
        const prevIndex = chainPositions.get(item.chain)!
        const nextIndex = item.chain.links.findIndex(
          (link, index) =>
            index < prevIndex &&
            isWholeLink(link) &&
            sameStageLanguage(link.language, stage.stage) &&
            matchesHistoricalMergeForm(link, stage.form)
        )
        if (nextIndex >= 0) {
          chainPositions.set(item.chain, nextIndex)
          matched = true
        }
      }
      if (!matched)
        throw new Error('Schema validation failed: post-merge ancestry is not source-attested')
    }
    enrichAncestryGraph({ branches: [], postMerge: graph.postMerge }, [
      ...wholeChains.filter(
        (chain) => !chain.links.some((link) => link.relation === 'compound_from')
      ),
      ...corroborationChains,
    ])
  } else {
    if (
      sourceWasei &&
      [...graph.branches.flatMap((branch) => branch.stages), ...(graph.postMerge ?? [])].some(
        (stage) => lexicalLanguageName(stage.stage) === 'English'
      )
    )
      throw new Error(
        'Schema validation failed: Japanese coinage cannot have a whole-word English ancestor'
      )
    for (const branch of graph.branches) {
      const evidence = primaryChains.filter(
        (chain) =>
          !chain.subject ||
          sameLexeme(chain.subject.word, chain.subject.language, query) ||
          (entry.formOf && sameLexeme(chain.subject.word, chain.subject.language, entry.formOf)) ||
          branchContains(branch, chain.subject) ||
          sameSpelling(branch.root, chain.subject.word)
      )
      evidence
        .filter((chain) => chain.evidenceScopeId !== entry.evidenceScopeId)
        .forEach((chain) => validateContinuationOrder(branch, chain))
      enrichAncestryGraph({ branches: [branch] }, [
        ...evidence.filter(
          (chain) => !chain.links.some((link) => link.relation === 'compound_from')
        ),
        ...corroborationChains,
      ])
      const wholeLinks = evidence
        .filter((chain) => !chain.links.some((link) => link.relation === 'compound_from'))
        .flatMap((chain) => chain.links)
      if (!graph.mergePoint && graph.branches.length === 1) {
        for (const stage of branch.stages) {
          const component = compounds.some((chain) =>
            chain.links.some((link) =>
              sameLexeme(stage.form, stage.stage, { word: link.form, language: link.language })
            )
          )
          if (
            component &&
            !wholeLinks.some((link) =>
              sameLexeme(stage.form, stage.stage, { word: link.form, language: link.language })
            )
          )
            throw new Error(
              'Schema validation failed: component evidence cannot establish whole-word ancestry'
            )
        }
      }
    }
    enrichAncestryGraph({ branches: [], postMerge: graph.postMerge }, [
      ...primaryChains.filter((chain) => !chain.subject),
      ...corroborationChains,
    ])
  }
}

/** Reject cross-history topology before any evidence-bearing section is published. */
function validateHistoryGraph(history: LexicalHistory, context: ResearchContext): void {
  const entry = context.entryContexts?.find((candidate) => candidate.id === history.id)
  if (!entry) throw new Error('Schema validation failed: source history context is missing')
  const graph = history.ancestryGraph
  // Only this history and its explicit spelling/redirect targets can establish
  // lexical evidence; unrelated component lookups remain independent context.
  const identityTexts = [
    entry.text,
    ...context.rootResearch
      .filter(
        (root) =>
          root.parentHistoryId === history.id &&
          (root.relationship === 'spelling-variant' || root.relationship === 'redirect')
      )
      .flatMap((root) =>
        lexicalSourceRecords(rootSourceRecords(root)).map((source) => source.data.text)
      )
      .filter((text): text is string => Boolean(text)),
  ]
  const scopedLinks = (context.parsedChains ?? [])
    .filter((chain) => chain.historyId === history.id)
    .flatMap((chain) => chain.links)
  const foreignLinks = (context.parsedChains ?? [])
    .filter((chain) => chain.historyId && chain.historyId !== history.id)
    .flatMap((chain) => chain.links)
  const canonicalIdentityTexts = identityTexts.map(canonicalizeWord)
  const scopedFormSet = new Set(scopedLinks.map((link) => canonicalizeWord(link.form)))
  const foreignFormSet = new Set(foreignLinks.map((link) => canonicalizeWord(link.form)))
  const forms = [
    ...graph.branches.flatMap((branch) => branch.stages.map((stage) => stage.form)),
    ...(graph.postMerge ?? []).map((stage) => stage.form),
    ...(graph.mergePoint ? [graph.mergePoint.form] : []),
  ]
  for (const form of forms) {
    const canonicalForm = canonicalizeWord(form)
    if (
      foreignFormSet.has(canonicalForm) &&
      !scopedFormSet.has(canonicalForm) &&
      !canonicalIdentityTexts.some((text) => text.includes(canonicalForm))
    ) {
      throw new Error('Schema validation failed: ancestry stage belongs to another history')
    }
  }
  const paths = new Set<string>()
  for (const branch of graph.branches) {
    const path = JSON.stringify(
      branch.stages.map((stage) => [canonicalizeWord(stage.stage), canonicalizeWord(stage.form)])
    )
    if (paths.has(path)) throw new Error('Schema validation failed: duplicated ancestry branch')
    paths.add(path)
    if (
      graph.mergePoint &&
      graph.branches.length > 1 &&
      (sameSpelling(branch.root, context.mainWord.word) ||
        sameSpelling(branch.root, graph.mergePoint.form) ||
        branch.stages.some(
          (stage) =>
            sameSpelling(stage.form, context.mainWord.word) ||
            sameSpelling(stage.form, graph.mergePoint!.form)
        ))
    ) {
      throw new Error('Schema validation failed: whole compound duplicated in component ancestry')
    }
  }
}

function hasAffirmativeOrigin(entry: ResearchEntryContext, snippet: string): boolean {
  const text = entry.etymologyText ?? entry.text
  const offset = text.indexOf(snippet.replace(/\.\.\.$/, ''))
  if (offset < 0) return false
  const before = text.slice(0, offset)
  const start = before.search(/[^.!?;\n]*$/)
  const end = text.slice(offset).search(/[.!?;\n]/)
  const statement = text.slice(start, end < 0 ? undefined : offset + end)
  // Parsed "from" snippets omit their preceding clause, including negations
  // and comparisons. Only an affirmative source assertion may require lineage.
  if (
    /\b(?:not|never|neither|without|unrelated|compar(?:e[ds]?|ison)|unlike|rather than|instead of|mistaken(?:ly)?|incorrect(?:ly)?|unknown|uncertain|possibly|perhaps|probably|disputed|\w+n['’]t)\b/i.test(
      statement
    )
  )
    return false
  const prefix = before.slice(start).trim()
  return (
    prefix.length === 0 ||
    /^(?:(?:an?|the|unadapted|ultimately|directly)\s+)*(?:borrowed|borrowing|inherited|derived|adapted)$/i.test(
      prefix
    )
  )
}

function validateMissingAncestry(
  history: LexicalHistory,
  entry: ResearchEntryContext,
  context: ResearchContext,
  sourceWasei: boolean
): void {
  const ancestry = history.ancestryGraph
  if (ancestry.branches.some((branch) => branch.stages.length) || ancestry.postMerge?.length) return
  const graph = context.lexicalGraph
  const candidate = graph?.histories.find((candidate) => candidate.id === history.id)
  if (!graph || !candidate) return
  const anchors = new Set([candidate.queryNodeId, candidate.lemmaNodeId])
  const donors = (candidate.edgeIds ?? []).flatMap((id) => {
    const edge = graph.edges?.[id]
    if (!edge || edge.role !== 'ancestry' || !anchors.has(edge.from)) return []
    const from = graph.nodes?.[edge.from]
    const donor = graph.nodes?.[edge.to]
    if (
      !from ||
      !donor ||
      sameLexeme(donor.displayForm, donor.lexeme.language, {
        word: from.displayForm,
        language: from.lexeme.language,
      })
    )
      return []
    // A source-attested Japanese coinage may use English components, but its
    // English source material cannot require a forbidden whole-word borrowing.
    if (
      sourceWasei &&
      lexicalLanguageName(donor.lexeme.language) === 'English' &&
      edge.relation !== 'compound_from'
    )
      return []
    const attested = edge.evidenceIds.some((id) => {
      const evidence = graph.evidence?.[id]
      return (
        evidence &&
        evidence.evidenceScopeId === entry.evidenceScopeId &&
        candidate.evidenceScopeIds.includes(evidence.evidenceScopeId) &&
        hasAffirmativeOrigin(entry, evidence.snippet)
      )
    })
    return attested ? [`${lexicalLanguageName(donor.lexeme.language)} ${donor.displayForm}`] : []
  })
  if (donors.length) {
    throw new Error(
      `Schema validation failed: source-attested ancestry is missing for ${history.id}; ` +
        `attested donors: ${[...new Set(donors)].slice(0, 4).join(', ').slice(0, 240)}`
    )
  }
}

function finalizeHistories(result: EtymologyResult, researchContext: ResearchContext): void {
  const candidates = researchContext.lexicalGraph?.histories ?? []
  if (candidates.length === 0) {
    throw new Error('Schema validation failed: research has no entry histories')
  }

  if (!Array.isArray(result.histories)) {
    throw new Error('Schema validation failed: source-defined histories are missing')
  }
  const returnedIds = result.histories.map((history) => history.id)
  const expectedIds = candidates.map((history) => history.id)
  if (!sameStrings(returnedIds, expectedIds)) {
    throw new Error('Schema validation failed: model changed the source-defined history set')
  }
  if (result.primaryHistoryId !== expectedIds[0]) {
    throw new Error('Schema validation failed: primary history must be the first source history')
  }

  for (const history of result.histories) {
    const entry = researchContext.entryContexts?.find((entry) => entry.id === history.id)
    const source = entry?.source
    if (entry?.spellingVariants?.length) history.spellingVariants = entry.spellingVariants
    else delete history.spellingVariants
    if (entry?.independentDefinitions?.length) {
      const glosses = new Set<string>()
      for (const { heading, gloss } of entry.independentDefinitions) {
        const pos = PARTS_OF_SPEECH.find(
          (part) => part === (heading === 'Proper noun' ? 'noun' : heading.toLowerCase())
        )
        if (
          pos &&
          !history.partsOfSpeech?.some((p) =>
            p.definition.toLowerCase().includes(gloss.toLowerCase())
          )
        )
          (history.partsOfSpeech ??= []).push({ pos, definition: gloss })
        if (!history.label.toLowerCase().includes(gloss.toLowerCase())) glosses.add(gloss)
      }
      if (glosses.size) history.label += ' · ' + [...glosses].join(' · ')
    }
    if (entry?.sourceTitle) history.sourceTitle = entry.sourceTitle
    else delete history.sourceTitle
    if (entry?.transliteration) history.transliteration = entry.transliteration
    else delete history.transliteration
    const counterparts = normalizeScriptTargets(entry?.counterparts)
    if (counterparts.length) history.counterparts = counterparts
    else delete history.counterparts
    const mainSources = mainSourceRecords(researchContext.mainWord)
    const sourceRecord = mainSources.find(
      (record) =>
        record.provider === source &&
        (!entry?.sourceTitle ||
          sourceSpelling(record, researchContext.mainWord.word, mainSources) === entry.sourceTitle)
    )
    const cannotEstablishAncestry =
      source === 'multilingualDictionary' ||
      source === 'wikipedia' ||
      (sourceRecord && sourceEvidenceRole(sourceRecord) !== 'etymology')
    if (
      cannotEstablishAncestry &&
      (history.roots.length ||
        history.ancestryGraph.branches.length ||
        history.ancestryGraph.mergePoint ||
        history.ancestryGraph.postMerge?.length ||
        history.ancestryGraph.convergencePoints?.length)
    ) {
      throw new Error(
        source === 'multilingualDictionary'
          ? 'Schema validation failed: dictionary fallback cannot establish ancestry'
          : 'Schema validation failed: contextual or senses-only source cannot establish ancestry'
      )
    }
    const candidate = candidates.find((entry) => entry.id === history.id)
    if (!candidate) {
      throw new Error(
        `Schema validation failed: history identity changed for ${history.id} ` +
          identityDiff(['id'], history, candidate)
      )
    }
    // Evidence scopes decide which source evidence a history may cite, so a changed scope is a real error.
    if (!sameStrings(history.evidenceScopeIds, candidate.evidenceScopeIds)) {
      throw new Error(
        `Schema validation failed: history identity changed for ${history.id} ` +
          identityDiff(['evidenceScopeIds'], history, candidate)
      )
    }
    adoptSourceClassification(history, candidate, researchContext)

    validateHistoryGraph(history, researchContext)
    const scopedChains = (researchContext.parsedChains ?? []).filter(
      (chain) =>
        chain.historyId === history.id &&
        Boolean(chain.evidenceScopeId) &&
        history.evidenceScopeIds.includes(chain.evidenceScopeId as string)
    )
    const strata =
      researchContext.language === 'ja' && entry
        ? sourceStrata(entry, scopedChains)
        : new Set<EtymologyStratum>()
    if (history.stratum && !strata.has(history.stratum)) {
      console.warn(
        '[LLM] Cleared unsupported lexical stratum',
        JSON.stringify({ historyId: history.id, stratum: history.stratum })
      )
      delete history.stratum
    }
    enrichScopedHistory(history, entry!, researchContext, scopedChains, strata.has('wasei-eigo'))
    pruneUngroundedStages(history.ancestryGraph)
    if (!cannotEstablishAncestry)
      validateMissingAncestry(history, entry!, researchContext, strata.has('wasei-eigo'))
    // Distinct unsupported roots can collapse into identical surviving paths.
    validateHistoryGraph(history, researchContext)
  }

  const primary = result.histories.find((history) => history.id === result.primaryHistoryId)
  if (!primary) {
    throw new Error('Schema validation failed: primary history is missing')
  }
  if (primary.transliteration) result.transliteration = primary.transliteration
  else delete result.transliteration
  if (primary.counterparts) result.counterparts = primary.counterparts
  else delete result.counterparts
  if (primary.stratum) result.stratum = primary.stratum
  else delete result.stratum
  result.pronunciation = primary.pronunciation
  result.definition = primary.definition
  result.roots = primary.roots
  result.ancestryGraph = primary.ancestryGraph
  result.lore = primary.lore
  result.examples = primary.examples
  result.partsOfSpeech = primary.partsOfSpeech
}

export function finalizeResult(
  result: EtymologyResult,
  researchContext: ResearchContext
): EtymologyResult {
  const requestedWord = researchContext.mainWord.word
  if (typeof result.word !== 'string' || !sameSpelling(result.word, requestedWord)) {
    throw new Error(
      `Schema validation failed: synthesis changed requested spelling "${requestedWord}" to "${result.word}"`
    )
  }
  if (result.language !== (researchContext.language ?? 'en')) {
    throw new Error('Schema validation failed: synthesis changed requested language')
  }
  sanitizeModernUsage(result, researchContext)
  finalizeHistories(result, researchContext)
  result.originCoverage = researchContext.originCoverage
  attachSources(result, researchContext)

  const validated = EtymologyResultSchema.safeParse(result)
  if (!validated.success) {
    const issue = validated.error.issues[0]
    // Logged once by the caller: as a retry reason, or as the language's failure.
    throw new Error(`Schema validation failed: ${issue?.message} at ${issue?.path?.join('.')}`)
  }

  return validated.data as EtymologyResult
}

export async function synthesizeFromResearch(
  researchContext: ResearchContext,
  options?: SynthesisOptions
): Promise<SynthesisResult> {
  const language = researchContext.language ?? 'en'
  const userPrompt = buildUserPrompt(
    researchContext.mainWord.word,
    language,
    buildResearchPrompt(researchContext)
  )

  const totalUsage: LlmUsage = { inputTokens: 0, outputTokens: 0 }
  // All recoverable failures share two calls. Clear visible sections before a retry.
  const maxAttempts = 2
  let correction = ''
  let retryTransport = false

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const publishedSections = new Set<string>()
    try {
      options?.signal?.throwIfAborted()
      if (retryTransport) await waitForSynthesisRetry(options?.signal)
      const pendingSections = new Map<string, unknown>()
      let wordVerified = false
      let languageVerified = false
      let identityError: Error | undefined
      const pendingHistories = new Map<string, unknown>()
      const ready = new Map<string, EtymologyResult['histories'][number]>()
      const entryFields = [
        'stratum',
        'pronunciation',
        'transliteration',
        'counterparts',
        'definition',
        'ancestryGraph',
        'roots',
        'lore',
        'examples',
        'partsOfSpeech',
      ]
      const publish = (name: string, value: unknown) => {
        if (publishedSections.has(name)) return
        publishedSections.add(name)
        if (value !== undefined) options?.onSection?.(name, value)
      }
      const publishEntry = (entry: EtymologyResult) => {
        for (const name of entryFields)
          publish(name, (entry as unknown as Record<string, unknown>)[name])
      }
      const publishHistories = () => {
        const graph = researchContext.lexicalGraph
        if (
          identityError ||
          !wordVerified ||
          !languageVerified ||
          !graph?.histories.length ||
          pendingSections.get('primaryHistoryId') !== graph.histories[0].id
        )
          return
        let changed = false
        for (const candidate of graph.histories) {
          const raw = pendingHistories.get(candidate.id)
          if (!raw || ready.has(candidate.id)) continue
          try {
            // Narrow only the expected set: foreign-history chains still participate in evidence validation.
            const projection = finalizeResult(
              {
                word: researchContext.mainWord.word,
                language,
                primaryHistoryId: candidate.id,
                histories: [raw],
                sources: [],
              } as unknown as EtymologyResult,
              { ...researchContext, lexicalGraph: { ...graph, histories: [candidate] } }
            )
            ready.set(candidate.id, projection.histories[0])
            changed = true
            if (candidate === graph.histories[0]) publishEntry(projection)
          } catch (error) {
            identityError = error instanceof Error ? error : new Error(String(error))
            return
          }
        }
        // Keep the default meaning stable even if the provider sends siblings out of order.
        if (changed && ready.has(graph.histories[0].id))
          options?.onSection?.(
            'readyHistories',
            graph.histories.flatMap((candidate) => ready.get(candidate.id) ?? [])
          )
      }
      const onHistory = options?.onSection
        ? (history: unknown) => {
            if (
              history &&
              typeof history === 'object' &&
              'id' in history &&
              typeof history.id === 'string'
            ) {
              pendingHistories.set(history.id, history)
              publishHistories()
            }
          }
        : undefined
      const onSection = options?.onSection
        ? (section: string, data: unknown) => {
            if (section === 'word') {
              wordVerified =
                typeof data === 'string' && sameSpelling(data, researchContext.mainWord.word)
              if (!wordVerified)
                identityError = new Error(
                  'Schema validation failed: streamed spelling differs from requested word'
                )
            }
            if (section === 'language') {
              languageVerified = data === language
              if (!languageVerified)
                identityError = new Error(
                  'Schema validation failed: streamed language differs from requested language'
                )
            }
            if (identityError) return
            pendingSections.set(section, data)
            if (!wordVerified || !languageVerified) return
            publish('language', language)
            publish('word', researchContext.mainWord.word)
            publishHistories()
            if (identityError) return
            if (
              !publishedSections.has('histories') &&
              pendingSections.has('histories') &&
              pendingSections.has('primaryHistoryId')
            ) {
              try {
                // The history contains every entry field. Reuse the terminal
                // identity, evidence and schema checks before publishing it.
                const primary = finalizeResult(
                  {
                    word: researchContext.mainWord.word,
                    language,
                    primaryHistoryId: pendingSections.get('primaryHistoryId'),
                    histories: pendingSections.get('histories'),
                    sources: [],
                  } as unknown as EtymologyResult,
                  researchContext
                )
                for (const name of ['primaryHistoryId', 'histories']) {
                  publish(name, (primary as unknown as Record<string, unknown>)[name])
                }
                publishEntry(primary)
              } catch (error) {
                // Drain the provider response even on validation failure so
                // its completed usage is included in the failed request.
                identityError = error instanceof Error ? error : new Error(String(error))
              }
            }
          }
        : undefined
      const onEarlyPronunciation = options?.onEarlyPronunciation
        ? (pronunciation: string) => {
            if (wordVerified && languageVerified && !identityError) {
              options.onEarlyPronunciation?.(pronunciation)
            }
          }
        : undefined
      const attemptOptions =
        attempt === 0
          ? { ...options, language, onSection, onHistory, onEarlyPronunciation }
          : { model: options?.model, signal: options?.signal, language }
      const generated = await generateEtymologyResponse(userPrompt + correction, attemptOptions)
      addUsage(totalUsage, generated.usage)

      if (identityError) throw identityError
      const result = finalizeResult(generated.result, researchContext)
      if (options?.onSection) {
        for (const section of pendingSections.keys()) {
          if (publishedSections.has(section)) continue
          const value = (result as unknown as Record<string, unknown>)[section]
          if (value !== undefined) options.onSection(section, value)
        }
      }
      return { result, usage: totalUsage }
    } catch (error) {
      const errorUsage = getLlmUsageFromError(error)
      if (errorUsage) {
        addUsage(totalUsage, errorUsage)
      }

      const validation = isRecoverableValidationError(error)
      const malformed = error instanceof MalformedModelOutputError
      // Rate limits use the durable language cooldown; an immediate replay
      // could violate a provider's Retry-After interval.
      retryTransport =
        isTransientSynthesisError(error) &&
        !(error instanceof OpenRouterHttpError && error.status === 429)
      if (
        attempt < maxAttempts - 1 &&
        !options?.signal?.aborted &&
        (validation || malformed || retryTransport) &&
        (await (options?.allowRetry?.() ?? true))
      ) {
        if (validation || malformed) {
          const diagnostic = malformed
            ? 'The previous response was not parseable JSON.'
            : safeError(error)
                .replace(/[\u0000-\u001f\u007f]/g, ' ')
                .slice(0, 400)
          correction =
            '\n\nRegenerate the complete result, correcting this validation diagnostic: ' +
            JSON.stringify(diagnostic) +
            '\nUse only the supplied source-scoped evidence. Preserve every history identity; ' +
            'include attested ancestry where required and do not invent missing links.'
        }
        logEvent('warn', '[LLM] Retrying synthesis', {
          word: researchContext.mainWord.word,
          language,
          attempt: attempt + 1,
          kind: retryTransport ? 'transient' : malformed ? 'malformed' : 'validation',
          cause: safeError(error).slice(0, 400),
        })
        if (publishedSections.size) options?.onSection?.('synthesis_reset', null)
        continue
      }

      // Validation and malformed-output failures occur after a billable
      // request. Expose the accumulated usage so the route records every
      // attempt, including the failed recovery.
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        usage: totalUsage,
      })
    }
  }

  throw new Error('Synthesis exhausted its validation attempts')
}
