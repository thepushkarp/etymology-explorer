import { CONFIG } from './config'
import { fetchWithTimeout } from './fetchUtils'
import { reserveMerriamWebsterQuery, type MerriamWebsterBudgetRedis } from './merriamWebsterBudget'
import { canonicalizeWord, publisherTitle } from './orthography'
import { SourceFetchBudgetExceeded } from './sourceFetchBudget'
import type { SpecialistSourceResult } from './specialistSources'
import type { WiktionaryEntryGroup } from './wiktionaryEntryGroups'
import { SOURCE_USER_AGENT } from './sourceUserAgent'

export const MERRIAM_WEBSTER_LICENSE =
  "Merriam-Webster's Collegiate® Dictionary (Merriam-Webster Inc.)"

type MwEtItem = ['text', string] | ['et_snote', Array<['t', string]>] | [string, unknown]

interface MwSensePayload {
  sn?: string
  dt?: Array<[string, unknown]>
  sdsense?: {
    sd?: string
    dt?: Array<[string, unknown]>
  }
}

interface MwDefinitionBlock {
  vd?: string
  sseq?: unknown[]
}

interface MwDefinedRunOn {
  drp?: string
  def?: MwDefinitionBlock[]
  et?: MwEtItem[]
  date?: string
}

interface MwEntry {
  meta?: {
    id?: string
    section?: string
    stems?: string[]
  }
  hom?: number
  hwi?: {
    hw?: string
    prs?: Array<{ mw?: string }>
  }
  ahws?: Array<{ hw?: string }>
  fl?: string
  def?: MwDefinitionBlock[]
  dros?: MwDefinedRunOn[]
  et?: MwEtItem[]
  date?: string
  shortdef?: string[]
}

export function isMerriamWebsterEnabled(): boolean {
  if (process.env.MERRIAM_WEBSTER_ENABLED === 'false') return false
  return Boolean(process.env.MERRIAM_WEBSTER_API_KEY?.trim())
}

function stripSyllableDots(hw: string): string {
  return hw.replace(/\*/g, '')
}

function exactWord(value: string | undefined, word: string): boolean {
  return Boolean(value && canonicalizeWord(stripSyllableDots(value)) === canonicalizeWord(word))
}

function formatDateSenseToken(
  _match: string,
  vd: string,
  sn: string,
  letter: string,
  paren: string
): string {
  const sense = [sn, letter, paren ? `(${paren})` : ''].filter(Boolean).join('')
  const verbLabel = vd === 't' ? 'transitive ' : vd === 'i' ? 'intransitive ' : ''
  if (!sense && !verbLabel) return ''
  return ` (in ${verbLabel}sense ${sense || vd})`.replace(/\s+\)/g, ')')
}

/**
 * Converts Merriam-Webster JSON running-text markup tokens into clean plain text
 * while preserving etymological forms, dates, and cross-reference targets.
 */
export function cleanMwTokens(raw: string): string {
  let text = raw
  text = text.replace(/\{bc\}/g, ': ')
  text = text.replace(/\{ldquo\}/g, '“').replace(/\{rdquo\}/g, '”')
  text = text.replace(/\{p_br\}/g, '\n')
  text = text.replace(/\{ds\|([^|}]*)\|([^|}]*)\|([^|}]*)\|([^|}]*)\}/g, formatDateSenseToken)

  // Extract display text from pipe-delimited cross-reference tokens.
  text = text.replace(
    /\{(?:dxt|sx)\|([^|}]+)\|[^|}]*(?:\|([^|}]+))?(?:\|[^}]*)?\}/g,
    (_m, label: string, extra?: string) => (extra?.trim() ? `${label} ${extra.trim()}` : label)
  )
  text = text.replace(/\{(?:a_link|d_link|et_link|i_link|mat)\|([^|}]+)(?:\|[^}]*)?\}/g, '$1')

  // Unwrap cross-reference grouping and inline formatting tags (repeat for nesting).
  for (let pass = 0; pass < 4; pass++) {
    const before = text
    text = text.replace(/\{ma\}([\s\S]*?)\{\/ma\}/g, ' — more at $1')
    text = text.replace(/\{dx_def\}([\s\S]*?)\{\/dx_def\}/g, ' ($1)')
    text = text.replace(/\{(?:dx|dx_ety)\}([\s\S]*?)\{\/(?:dx|dx_ety)\}/g, ' — $1')
    text = text.replace(
      /\{(?:b|it|sc|inf|sup|wi|qword|gloss|parahw|phrase)\}([\s\S]*?)\{\/(?:b|it|sc|inf|sup|wi|qword|gloss|parahw|phrase)\}/g,
      '$1'
    )
    if (text === before) break
  }

  return text
    .replace(/\s+([,.;:)])/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function extractEtymology(et?: MwEtItem[]): string {
  if (!Array.isArray(et) || et.length === 0) return ''
  const parts: string[] = []
  for (const item of et) {
    if (!Array.isArray(item) || item.length < 2) continue
    if (item[0] === 'text' && typeof item[1] === 'string') {
      const cleaned = cleanMwTokens(item[1])
      if (cleaned) parts.push(cleaned)
    } else if (item[0] === 'et_snote' && Array.isArray(item[1])) {
      for (const note of item[1]) {
        if (Array.isArray(note) && note[0] === 't' && typeof note[1] === 'string') {
          const cleaned = cleanMwTokens(note[1])
          if (cleaned) parts.push(cleaned)
        }
      }
    }
  }
  return parts.join('\n')
}

function extractDefiningText(dt?: Array<[string, unknown]>): string {
  if (!Array.isArray(dt)) return ''
  const parts: string[] = []
  for (const item of dt) {
    if (!Array.isArray(item) || item.length < 2) continue
    if (item[0] === 'text' && typeof item[1] === 'string') {
      const cleaned = cleanMwTokens(item[1]).replace(/^:\s*/, '')
      if (cleaned) parts.push(cleaned)
    }
  }
  return parts.join(' ').trim()
}

function extractDefinitions(defs?: MwDefinitionBlock[], shortdef?: string[]): string[] {
  const lines: string[] = []
  const visitSequence = (node: unknown) => {
    if (!Array.isArray(node)) return
    if (node.length === 2 && (node[0] === 'sense' || node[0] === 'bs')) {
      const payload = (
        node[0] === 'bs' ? (node[1] as { sense?: MwSensePayload })?.sense : node[1]
      ) as MwSensePayload | undefined
      if (payload && typeof payload === 'object') {
        const text = extractDefiningText(payload.dt)
        const prefix = payload.sn ? `${payload.sn}. ` : ''
        if (text) lines.push(`${prefix}${text}`)
        if (payload.sdsense?.dt) {
          const sub = extractDefiningText(payload.sdsense.dt)
          if (sub) lines.push(`${payload.sdsense.sd ? `${payload.sdsense.sd}: ` : ''}${sub}`)
        }
      }
      return
    }
    if (node.length === 2 && node[0] === 'pseq' && Array.isArray(node[1])) {
      for (const child of node[1]) visitSequence(child)
      return
    }
    for (const child of node) visitSequence(child)
  }

  for (const block of defs ?? []) {
    if (block.vd) lines.push(`[${block.vd}]`)
    visitSequence(block.sseq)
  }

  if (lines.length === 0 && Array.isArray(shortdef)) {
    for (const item of shortdef) {
      if (typeof item === 'string' && item.trim()) lines.push(item.trim())
    }
  }
  return lines
}

function buildEntryGroup(params: {
  id: string
  heading: string
  fl?: string
  pronunciation?: string
  date?: string
  etymology: string
  definitions: string[]
  sourceUrl: string
}): WiktionaryEntryGroup {
  const headerParts = [params.heading]
  if (params.fl) headerParts.push(`(${params.fl})`)
  if (params.pronunciation) headerParts.push(`[${params.pronunciation}]`)

  const bodyLines = [headerParts.join(' ')]
  if (params.date) bodyLines.push(`First Known Use: ${params.date}`)
  if (params.etymology) bodyLines.push(`Etymology: ${params.etymology}`)
  if (params.definitions.length) bodyLines.push(...params.definitions)

  return {
    index: params.id,
    number: params.id,
    heading: params.fl ? `${params.heading} (${params.fl})` : params.heading,
    anchor: params.id,
    level: 2,
    text: bodyLines.join('\n'),
    etymologyText: params.etymology || undefined,
    sourceUrl: params.sourceUrl,
    sections: params.etymology
      ? [
          {
            index: `${params.id}:etymology`,
            number: params.id,
            heading: 'Etymology',
            anchor: `${params.id}:etymology`,
            level: 3,
            path: [params.heading, 'Etymology'],
            text: params.etymology,
          },
        ]
      : [],
  }
}

function isMwEntry(value: unknown): value is MwEntry {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'meta' in value &&
    'hwi' in value &&
    typeof (value as MwEntry).meta?.id === 'string' &&
    typeof (value as MwEntry).hwi?.hw === 'string'
  )
}

export async function fetchMerriamWebster(
  word: string,
  signal?: AbortSignal,
  options?: { budgetClient?: MerriamWebsterBudgetRedis | null }
): Promise<SpecialistSourceResult[]> {
  if (!isMerriamWebsterEnabled()) return []
  const apiKey = process.env.MERRIAM_WEBSTER_API_KEY?.trim()
  if (!apiKey) return []

  const quota = await reserveMerriamWebsterQuery(options?.budgetClient)
  if (quota === 'exhausted') {
    throw new SourceFetchBudgetExceeded('Merriam-Webster daily query limit exhausted')
  }
  if (quota === 'unavailable') {
    throw new Error('Merriam-Webster daily quota accounting is unavailable')
  }

  const normalizedWord = canonicalizeWord(word)
  const publicUrl = `https://www.merriam-webster.com/dictionary/${encodeURIComponent(normalizedWord)}`
  const apiUrl = `https://www.dictionaryapi.com/api/v3/references/collegiate/json/${encodeURIComponent(normalizedWord)}?key=${encodeURIComponent(apiKey)}`

  const response = await fetchWithTimeout(
    apiUrl,
    { headers: { 'User-Agent': SOURCE_USER_AGENT } },
    CONFIG.timeouts.source,
    signal
  )
  if (response.status === 404) return []
  if (!response.ok) {
    throw new Error(
      `Merriam-Webster lookup for "${normalizedWord}" failed: HTTP ${response.status}`
    )
  }

  const payload: unknown = await response.json()
  signal?.throwIfAborted()
  if (!Array.isArray(payload) || payload.length === 0) return []

  const groups: WiktionaryEntryGroup[] = []
  const attestedHeadwords = new Set<string>()
  for (const item of payload) {
    if (!isMwEntry(item)) continue
    const id = item.meta!.id!
    const headword = stripSyllableDots(item.hwi!.hw!)
    const exactPrimary = exactWord(headword, normalizedWord)
    const matchedAlt = !exactPrimary
      ? item.ahws?.find((alt) => exactWord(alt.hw, normalizedWord))
      : undefined
    const matchesHeadword = exactPrimary || Boolean(matchedAlt)

    if (matchesHeadword) {
      attestedHeadwords.add(
        publisherTitle(exactPrimary ? headword : stripSyllableDots(matchedAlt!.hw!))
      )
      const etymology = extractEtymology(item.et)
      const date = item.date ? cleanMwTokens(item.date) : undefined
      const pronunciation = item.hwi?.prs?.find((p) => typeof p.mw === 'string')?.mw
      const definitions = extractDefinitions(item.def, item.shortdef)
      groups.push(
        buildEntryGroup({
          id,
          heading: headword,
          fl: item.fl,
          pronunciation,
          date,
          etymology,
          definitions,
          sourceUrl: publicUrl,
        })
      )
      continue
    }

    // Defined run-on phrases (e.g. "bank on") live inside their headword's dros array.
    for (const [droIndex, dro] of (item.dros ?? []).entries()) {
      if (!exactWord(dro.drp, normalizedWord)) continue
      const phrase = stripSyllableDots(dro.drp!)
      attestedHeadwords.add(publisherTitle(phrase))
      groups.push(
        buildEntryGroup({
          id: `${id}:dro:${droIndex + 1}`,
          heading: phrase,
          date: dro.date ? cleanMwTokens(dro.date) : undefined,
          etymology: extractEtymology(dro.et),
          definitions: extractDefinitions(dro.def),
          sourceUrl: publicUrl,
        })
      )
    }
  }

  if (groups.length === 0) return []
  const resolvedWord = attestedHeadwords.size === 1 ? [...attestedHeadwords][0] : normalizedWord
  const evidenceRole: 'etymology' | 'lexical' = groups.some((entry) => entry.sections.length > 0)
    ? 'etymology'
    : 'lexical'

  return [
    {
      provider: 'merriamWebster',
      sourceFamily: 'merriamWebster',
      evidenceRole,
      data: {
        text: groups.map((entry) => entry.text).join('\n\n'),
        url: publicUrl,
        language: 'en',
        sourceFamily: 'merriamWebster',
        evidenceRole,
        license: MERRIAM_WEBSTER_LICENSE,
        requestedWord: word,
        resolvedWord,
        entryGroups: groups,
      },
    },
  ]
}
