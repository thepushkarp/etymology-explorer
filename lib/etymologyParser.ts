import { canonicalizeWord, HISTORICAL_FORM } from './orthography'
import { sourceFamily, type SourceProviderId, type SourceFamilyId } from './sourceProviders'
import type { LexemeRef, SourceLexicalRelation } from './types'

/**
 * Pre-parses source-local etymology text into structured chains.
 * Extracts "from X, from Y" chains before the LLM call so the LLM validates
 * rather than invents ancestry stages.
 *
 * Strategy: multi-pass parsing (not one giant regex)
 * 1. Split text on "from " boundaries
 * 2. Match each segment against KNOWN_LANGUAGES
 * 3. Extract form (up to first comma/quote)
 * 4. Extract meaning from quotes
 * 5. Detect reconstructed forms from a *-prefix or Proto-* language
 */

export interface ParsedEtymLink {
  relation?: SourceLexicalRelation['relation']
  language: string // "Latin", "Old French", "Proto-Indo-European"
  form: string // "perfidia", "*bheid-"
  variants?: string[] // explicitly named alternate spellings in this source
  transliteration?: string // source-provided reading of this exact form
  meaning?: string // "faithlessness"
  isReconstructed: boolean
  rawSnippet: string // exact substring from source that yielded this
}

export interface ParsedEtymChain {
  subject?: LexemeRef
  sourceUrl?: string
  source: SourceProviderId
  sourceFamily?: SourceFamilyId
  word: string
  links: ParsedEtymLink[] // ordered modern → oldest
  dateAttested?: string // "1590s"
  historyId?: string
  evidenceScopeId?: string
  provider?: SourceProviderId
  /** Independent publisher corroboration for an unambiguous primary history (never defines topology). */
  corroborationOnly?: boolean
}

export interface ParsedChainIdentity {
  historyId: string
  evidenceScopeId: string
  provider: SourceProviderId
}

/** A period qualifier belongs to the language identity, never to the following lemma. */
const HISTORICAL_LANGUAGE_ALIASES: Record<string, string> = {
  'śaurasenī prakrit': 'Sauraseni Prakrit',
  'shauraseni prakrit': 'Sauraseni Prakrit',
  'maharashtri prakrit': 'Maharastri Prakrit',
  'māhārāṣṭrī prakrit': 'Maharastri Prakrit',
  'māgadhī prakrit': 'Magadhi Prakrit',
  apabhraṃśa: 'Apabhramsa',
  'latim vulgar': 'Vulgar Latin',
  'latino volgare': 'Vulgar Latin',
  'latín vulgar': 'Vulgar Latin',
  'latin vulgaire': 'Vulgar Latin',
  'lat. vulg.': 'Vulgar Latin',
  'latim clássico': 'Classical Latin',
  'latino classico': 'Classical Latin',
  'latín clásico': 'Classical Latin',
  'latin classique': 'Classical Latin',
  'latim medieval': 'Medieval Latin',
  'latino medievale': 'Medieval Latin',
  'latín medieval': 'Medieval Latin',
  'latin médiéval': 'Medieval Latin',
  'latim tardio': 'Late Latin',
  'latino tardo': 'Late Latin',
  'latín tardío': 'Late Latin',
  'latin tardif': 'Late Latin',
  'grego antigo': 'Ancient Greek',
  'greco antico': 'Ancient Greek',
  'griego antiguo': 'Ancient Greek',
  'grec ancien': 'Ancient Greek',
  'francês antigo': 'Old French',
  'francese antico': 'Old French',
  'francés antiguo': 'Old French',
  'ancien français': 'Old French',
  'inglês antigo': 'Old English',
  'inglese antico': 'Old English',
  'inglés antiguo': 'Old English',
  'vieil anglais': 'Old English',
}

/**
 * Known language names for matching against etymology text.
 * Ordered longest-first so "Old French" matches before "French".
 */
const KNOWN_LANGUAGES = [
  'Proto-Indo-European',
  'Proto-Germanic',
  'Proto-West Germanic',
  'Proto-Italic',
  'Proto-Celtic',
  'Proto-Slavic',
  'Middle English',
  'Old English',
  'Old French',
  'Anglo-Norman',
  'Frankish',
  'Old Norse',
  'Old High German',
  'Middle High German',
  'Old Galician-Portuguese',
  'Middle French',
  'Middle Dutch',
  'Middle Low German',
  'Medieval Latin',
  'Late Latin',
  'Vulgar Latin',
  'Classical Latin',
  'Modern English',
  'English',
  'Modern French',
  'Ancient Greek',
  'Koine Greek',
  'New Latin',
  'Church Latin',
  'Anglo-French',
  'Latin',
  'Greek',
  'French',
  'German',
  'Spanish',
  'Italian',
  'Portuguese',
  'Dutch',
  'Swedish',
  'Danish',
  'Norwegian',
  'Sanskrit',
  'Hindi',
  'Urdu',
  'Hindustani',
  'Old Hindi',
  'Apabhramsa',
  'Prakrit',
  'Sauraseni Prakrit',
  'Maharastri Prakrit',
  'Magadhi Prakrit',
  'Pali',
  'Vedic Sanskrit',
  'Classical Sanskrit',
  'Classical Persian',
  'Middle Persian',
  'Old Persian',
  'Avestan',
  'Proto-Indo-Aryan',
  'Proto-Indo-Iranian',
  'Proto-Iranian',
  'Ottoman Turkish',
  'Chagatai',
  'Bengali',
  'Marathi',
  'Punjabi',
  'Gujarati',
  'Nepali',
  'Tamil',
  'Telugu',
  'Kannada',
  'Malayalam',
  'Proto-Dravidian',
  'Arabic',
  'Hebrew',
  'Persian',
  'Turkish',
  'Japanese',
  'Old Japanese',
  'Classical Japanese',
  'Proto-Japonic',
  'Middle Chinese',
  'Old Chinese',
  'Mandarin',
  'Okinawan',
  'Ainu',
  'Korean',
  'Chinese',
  'Celtic',
  'Gaelic',
  'Welsh',
  'PIE',
  'Protoindoeuropeo',
  'Proto-indo-europeu',
  'Proto-indo-européen',
  'Latino',
  'Latim',
  'Latín',
  'Grego',
  'Greco',
  'Griego',
  'Italien',
  'Italiano',
  'Espagnol',
  'Español',
  'Français',
  'Francês',
  'Portugais',
  'Português',
  'lat.',
  'lat',
  'gr.',
  'gr',
  'fr.',
  'it.',
  'esp.',
]

/**
 * Build a regex that matches any known language name at the start of a string.
 * Explicit separators avoid ASCII word-boundary errors after accented language names.
 */
const LANGUAGE_PATTERN = new RegExp(
  `^(${[...KNOWN_LANGUAGES, ...Object.keys(HISTORICAL_LANGUAGE_ALIASES)]
    .sort((left, right) => right.length - left.length)
    .map((language) => language.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')})(?=[\\s,:]|$)[\\s,:]*`,
  'i'
)

const DATE_FRAGMENT = String.raw`(?:early|mid|late|c\.\s*)?\d{4}s?\b|(?:early|mid|late)\s+\d{1,2}c\.`
const EXPLICIT_DATE_PATTERN = new RegExp(
  String.raw`\b(?:first\s+known\s+use:\s*(?:circa\s+)?|(?:first\s+)?(?:attested|recorded|used)\s+(?:in\s+|from\s+|since\s+)?)((?:circa\s+)?${DATE_FRAGMENT})`,
  'i'
)
const LEADING_DATE_PATTERN = new RegExp(`^(${DATE_FRAGMENT})`, 'i')
const MEANING_PATTERNS = [
  /[""\u201c]([^""\u201d]+)[""\u201d]/, // double quotes (incl. smart quotes)
  /[''\u2018]([^''\u2019]+)[''\u2019]/, // single quotes (incl. smart quotes)
  /\(([^)]+)\)/, // parenthesized
]
const FORM_PATTERN = new RegExp(`^(${HISTORICAL_FORM})(?=$|[\\s,.;:"“”()])`, 'u')
const ATTACHED_ENDING_PATTERN = /^\(([\p{L}\p{M}]+)\)/u
const PHRASE_FORM_PATTERN = new RegExp(
  `^phrase\\s+(${HISTORICAL_FORM}(?:\\s+${HISTORICAL_FORM})*)(?=$|[,.;:"“”()])`,
  'iu'
)
const VARIANT_ALSO_PATTERN = new RegExp(`^\\s*\\(also\\s+(${HISTORICAL_FORM})\\)`, 'iu')
const READING_ANNOTATION_PATTERN =
  /^\s*\(\s*transliteration:\s*([\p{Script=Latin}\p{M}ʿʾʼ’'ʹʺ* .‐‑-]+?)(?=\s*[,)]|$)|^\s*\(\s*([\p{Script=Latin}\p{M}ʿʾʼ’'ʹʺ* .‐‑-]+),\s*["“‘]/u
const LOCALIZED_LANGUAGES: Record<string, string> = {
  protoindoeuropeo: 'Proto-Indo-European',
  'proto-indo-europeu': 'Proto-Indo-European',
  'proto-indo-européen': 'Proto-Indo-European',
  latino: 'Latin',
  latim: 'Latin',
  latín: 'Latin',
  greco: 'Greek',
  grego: 'Greek',
  griego: 'Greek',
  italien: 'Italian',
  italiano: 'Italian',
  espagnol: 'Spanish',
  español: 'Spanish',
  français: 'French',
  francês: 'French',
  portugais: 'Portuguese',
  português: 'Portuguese',
  'lat.': 'Latin',
  lat: 'Latin',
  'gr.': 'Greek',
  gr: 'Greek',
  'fr.': 'French',
  'it.': 'Italian',
  'esp.': 'Spanish',
}

/** Extract lexical attestation dates, not incidental dates elsewhere on a page. */
function extractDate(text: string, source: SourceProviderId): string | undefined {
  const explicit = text.match(EXPLICIT_DATE_PATTERN)
  if (explicit) return explicit[1]
  // Etymonline entries conventionally open with their lexical date.
  return source === 'etymonline' ? text.trim().match(LEADING_DATE_PATTERN)?.[1] : undefined
}

/**
 * Extract meaning from quoted text following a form.
 * Handles both single and double quotes, and parenthesized meanings.
 */
function extractMeaning(text: string): string | undefined {
  for (const pattern of MEANING_PATTERNS) {
    const match = text.match(pattern)
    if (match && match[1].length < 100) {
      return match[1].trim()
    }
  }
  return undefined
}

/**
 * Extract the word form from a segment after the language name.
 * The form is typically the next word(s) before a comma, quote, or parenthesis.
 */
function extractForm(text: string): string | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined

  // Match a word form: could start with * (reconstructed), may include hyphens and diacritics
  // Stop at comma, quote, parenthesis, semicolon, or "meaning"
  const formMatch = trimmed.match(FORM_PATTERN)
  if (formMatch) {
    return formMatch[1].trim()
  }
  return undefined
}

/**
 * Parse a single "from ..." segment into a ParsedEtymLink.
 * Returns null if the segment doesn't contain a recognizable language.
 */
function parseSegment(segment: string, sourceSnippet: string): ParsedEtymLink | null {
  const trimmed = segment
    .normalize('NFC')
    .trim()
    .replace(/^the\s+/i, '')

  // Try to match a known language at the start
  const langMatch = trimmed.match(LANGUAGE_PATTERN)
  if (!langMatch) return null

  const language = normalizeLanguageName(langMatch[1])
  let afterLang = trimmed.slice(langMatch[0].length).trim()

  // Grammatical roots are not attested lexemes. A reconstructed * form can
  // retain its notation, but the literal analysis label "root" is never a form.
  if (/^root(?:\s|$)/i.test(afterLang) && !/^root\s+\*/i.test(afterLang)) return null
  afterLang = afterLang.replace(/^root\s+(?=\*)/i, '')

  // Extract form from the text after the language name
  const phrase = afterLang.match(PHRASE_FORM_PATTERN)
  const baseForm =
    phrase?.[1] ?? (/^phrase\b/i.test(afterLang) ? undefined : extractForm(afterLang))
  if (!baseForm) return null

  let form = baseForm
  let consumedLength = phrase ? phrase[0].length : baseForm.length
  const extraVariants: string[] = []
  // Handle attached inflectional endings like Latin "Chrīst(us)" without treating "(us)" as a gloss.
  if (!phrase) {
    const ending = afterLang.slice(consumedLength).match(ATTACHED_ENDING_PATTERN)
    if (ending) {
      form = `${baseForm}${ending[1]}`
      extraVariants.push(baseForm)
      consumedLength += ending[0].length
    }
  }

  // Only source-explicit alternatives are admitted, never an accent-folded guess.
  const afterForm = afterLang.slice(consumedLength)
  const variant = afterForm.match(VARIANT_ALSO_PATTERN)
  if (variant) extraVariants.push(variant[1])

  // Explicit HTML reading annotations survive cleaning; unmarked readings
  // require a separate quoted gloss so a parenthetical meaning is not guessed.
  const reading = afterForm.match(READING_ANNOTATION_PATTERN)
  const transliteration = (reading?.[1] ?? reading?.[2])?.trim()

  // Extract meaning from the remainder
  const afterAnnotation = variant
    ? afterForm.slice(variant[0].length)
    : reading && afterForm.slice(reading[0].length).trimStart().startsWith(')')
      ? afterForm.slice(afterForm.indexOf(')') + 1)
      : afterForm
  const meaning = extractMeaning(afterAnnotation)

  // Build a raw snippet (cap at 120 chars, trim to word boundary)
  let rawSnippet = sourceSnippet.slice(0, 120)
  if (rawSnippet.length === 120) {
    const lastSpace = rawSnippet.lastIndexOf(' ')
    if (lastSpace > 80) rawSnippet = rawSnippet.slice(0, lastSpace) + '...'
  }

  return {
    language,
    form,
    ...(extraVariants.length ? { variants: extraVariants } : {}),
    ...(transliteration ? { transliteration } : {}),
    meaning,
    isReconstructed: isReconstructedForm(form, language),
    rawSnippet,
  }
}

/**
 * Normalize language name variations to canonical form.
 */
export function normalizeLanguageName(name: string): string {
  const lower = canonicalizeWord(name)
  if (lower === 'pie') return 'Proto-Indo-European'
  if (HISTORICAL_LANGUAGE_ALIASES[lower]) return HISTORICAL_LANGUAGE_ALIASES[lower]
  if (LOCALIZED_LANGUAGES[lower]) return LOCALIZED_LANGUAGES[lower]
  // Capitalize first letter of each word
  return name.replace(/\b\w/g, (c) => c.toUpperCase())
}

export function isReconstructedForm(form: unknown, language: unknown): boolean {
  return (
    (typeof form === 'string' && form.startsWith('*')) ||
    (typeof language === 'string' &&
      canonicalizeWord(normalizeLanguageName(language)).startsWith('proto-'))
  )
}

/**
 * Split text into "from ..." segments.
 * Handles both "from Latin ..." and "from PIE root *..." patterns.
 */
function splitFromSegments(text: string): Array<{ segment: string; snippet: string }> {
  const matches = [
    ...text.matchAll(
      /(?:^|\n)Etymology:\s+(?:(?:from|dal|dalla|dallo|del|della|dello|du|des|do|da|de|au)\s+)?|(?:^|[,;\s])\s*(?:from|dal|dalla|dallo|del|della|dello|du|des|do|da|de|au)\s+/gi
    ),
  ]
  return matches.map((match, index) => {
    const end = matches[index + 1]?.index ?? text.length
    const isEtymologyPrefix = /^(?:^|\n)Etymology:\s+/i.test(match[0])
    const segment = text.slice(match.index! + match[0].length, end).trim()
    const connector = isEtymologyPrefix ? match[0].replace(/^(?:^|\n)Etymology:\s+/i, '') : ''
    return {
      segment,
      // Keep the publisher's connector and spelling in evidence snippets.
      snippet: isEtymologyPrefix
        ? `${connector}${segment}`.trim()
        : text
            .slice(match.index, end)
            .replace(/^[,;\s]+/, '')
            .trim(),
    }
  })
}

/**
 * Shared parsing of explicit language-and-form origin statements.
 */
function parseSourceText(text: string, word: string, source: SourceProviderId): ParsedEtymChain {
  const dateAttested = extractDate(text, source)
  const segments = splitFromSegments(text)

  const links: ParsedEtymLink[] = []
  let previous: ParsedEtymLink | undefined
  for (const { segment, snippet } of segments) {
    // Explicit reconstructed forms can continue the preceding Proto-language
    // chain without restating its name. Ordinary and grammatical roots cannot.
    const scopedSegment =
      previous?.language.startsWith('Proto-') && /^\*/.test(segment)
        ? `${previous.language} ${segment}`
        : segment
    const link = parseSegment(scopedSegment, snippet)
    previous = link ?? undefined
    if (link) {
      links.push(link)
    }
  }

  return { source, word, links, dateAttested }
}

/**
 * Parse Etymonline text into a structured etymology chain.
 * Etymonline follows patterns like:
 *   "from Latin perfidia 'faithlessness, falsehood, treachery,' from perfidus 'faithless'"
 */
export function parseEtymonlineText(text: string, word: string): ParsedEtymChain {
  return parseSourceText(text, word, 'etymonline')
}

/**
 * Parse Wiktionary text into a structured etymology chain.
 * Wiktionary uses similar "from" patterns but also has:
 *   "Borrowed from French X, from Latin Y" and parenthesized meanings.
 */
export function parseWiktionaryText(
  text: string,
  word: string,
  identity?: ParsedChainIdentity
): ParsedEtymChain {
  return { ...parseSourceText(text, word, 'wiktionary'), ...identity }
}

/** The caller supplies a single dictionary history, never a combined results page. */
export function parseDictionaryText(
  text: string,
  word: string,
  provider: SourceProviderId,
  identity?: ParsedChainIdentity
): ParsedEtymChain {
  return {
    ...parseSourceText(text, word, provider),
    sourceFamily: sourceFamily(provider),
    provider,
    ...identity,
  }
}

/**
 * Escape XML special characters in interpolated values to prevent injection
 * in the formatted chain output sent to the LLM prompt.
 */
function escapeXml(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] ?? c)
}

/**
 * Format parsed chains into a human-readable string for the LLM prompt.
 * This gets appended to the research data so the LLM can use parsed chains
 * as ground truth for ancestry stages.
 */
export function formatParsedChainsForPrompt(chains: ParsedEtymChain[]): string {
  const primaryChains = chains.filter((chain) => !chain.corroborationOnly)
  if (primaryChains.length === 0) return ''

  const sections: string[] = [
    '=== Pre-Parsed Etymology Chains ===',
    '(Extracted from source text. These are ground truth — do NOT add PIE or Proto-* stages not listed below.)',
    '',
  ]

  for (const chain of primaryChains) {
    const scope = chain.historyId ? ` for history ${escapeXml(chain.historyId)}` : ''
    sections.push(`--- Chain from ${escapeXml(chain.provider ?? chain.source)}${scope} ---`)
    if (chain.subject) {
      sections.push(
        `Subject: ${escapeXml(chain.subject.language)}: ${escapeXml(chain.subject.word)}`
      )
    }
    if (chain.dateAttested) {
      sections.push(`First attested: ${chain.dateAttested}`)
    }

    for (const link of chain.links) {
      let line = `  ${escapeXml(link.language)}: ${escapeXml(link.form)}`
      if (link.relation) line += ` [${escapeXml(link.relation)}]`
      if (link.transliteration) line += ` (${escapeXml(link.transliteration)})`
      if (link.variants?.length) {
        line += ` [source-explicit variants: ${link.variants.map(escapeXml).join(', ')}]`
      }
      if (link.meaning) {
        line += ` "${escapeXml(link.meaning)}"`
      }
      if (link.isReconstructed) {
        line += ' [RECONSTRUCTED]'
      }
      sections.push(line)
    }
    sections.push('')
  }

  return sections.join('\n')
}
