/**
 * Internal word-link targets shared by the server word page (which batches one
 * published-corpus lookup for them) and the client entry components (which
 * gate each link on that lookup). Pure functions only, so server routes can
 * import this module without pulling in client components.
 */
import { languageFromName, type LanguageCode } from './languages'
import type { AncestryStage, EtymologyResult, ScriptTarget, WordSuggestions } from './types'
import { canonicalizeWord, isValidWord } from './validation'

/** Published languages per canonical word, primary language first. */
export type PublishedTargets = Record<string, LanguageCode[]>

/** True when a stage is non-reconstructed and affirmatively attested by confidence or evidence. */
export function isAffirmativelyAttestedStage(stage: AncestryStage | null | undefined): boolean {
  if (!stage || stage.isReconstructed || stage.confidence === 'low') return false
  return (
    stage.confidence === 'high' ||
    stage.confidence === 'medium' ||
    Boolean(
      stage.evidence?.some((item) => typeof item?.snippet === 'string' && item.snippet.trim())
    )
  )
}

/** An attested ancestry stage in a supported language can link to its own entry. */
export function ancestryLinkTarget(stage: AncestryStage): ScriptTarget | undefined {
  const language = languageFromName(stage.stage)
  if (
    !language ||
    !isAffirmativelyAttestedStage(stage) ||
    typeof stage.form !== 'string' ||
    /^-|-$/.test(stage.form.trim()) ||
    !isValidWord(stage.form)
  )
    return undefined
  return { word: stage.form, language }
}

/**
 * Extract just the word from an LLM suggestion string.
 *   "endure (to tolerate)" → { word: "endure", annotation: "to tolerate" }
 *   "ensure (to make certain)—inure means..." → { word: "ensure", annotation: "to make certain" }
 *   "habituate, meaning to accustom" → { word: "habituate" }
 *   "ad hoc" → { word: "ad hoc" }
 */
export function parseSuggestion(raw: string): { word: string; annotation?: string } {
  let text = raw.trim()

  // 1. A parenthetical: the word precedes it, the annotation is inside.
  const parenMatch = text.match(/^([^(]+?)\s*\(([^)]+)\)/)
  if (parenMatch) {
    return { word: parenMatch[1].trim(), annotation: parenMatch[2].trim() }
  }

  // 2. Split on em-dash, en-dash, or " - " and take the first part.
  const dashParts = text.split(/\s*[—–]\s*|\s+-\s+/)
  if (dashParts.length > 1) text = dashParts[0]

  // 3. A comma followed by description-like text ("habituate, meaning to accustom"),
  //    but not a comma inside a phrase list ("ice cream, gelato").
  const commaMatch = text.match(/^([^,]+),\s*(meaning|i\.e\.|which|to\b|that\b)/i)
  if (commaMatch) text = commaMatch[1]

  // 4. A colon followed by a description.
  const colonMatch = text.match(/^([^:]+):\s*.{5,}/)
  if (colonMatch) text = colonMatch[1]

  // 5. An unreasonably long result is probably a sentence: keep the first word-like chunk.
  text = text.trim()
  if (text.length > 40) {
    const firstWord = text.match(/^[\wÀ-ɏ]+(?:[\s-][\wÀ-ɏ]+)?/)
    if (firstWord) text = firstWord[0]
  }

  // 6. Strip trailing punctuation.
  text = text.replace(/[.,;:!?]+$/, '').trim()

  return { word: text || raw.trim() }
}

/** Forms tagged with a language, written in another script, or reconstructed are cognates. */
export function isCognate(word: string): boolean {
  return /\([A-Z][a-z]+\)/.test(word) || /[^\x00-\x7F]/.test(word) || /^\*|Proto-|PIE/.test(word)
}

export const SUGGESTION_KEYS: Array<keyof WordSuggestions> = [
  'synonyms',
  'antonyms',
  'homophones',
  'easilyConfusedWith',
  'seeAlso',
]

/** Upper bound on the words one page sends to the published-corpus lookup. */
export const MAX_LINK_CANDIDATES = 200

/**
 * Every word a rendered entry may link to: related-word suggestions, derived
 * kin and attested ancestry stages across all of the result's histories.
 */
export function collectLinkCandidates(result: EtymologyResult): string[] {
  const words = new Set<string>()
  const add = (word: string | undefined) => {
    if (!word || words.size >= MAX_LINK_CANDIDATES) return
    const canonical = canonicalizeWord(word)
    if (isValidWord(canonical)) words.add(canonical)
  }
  for (const key of SUGGESTION_KEYS) {
    for (const raw of result.suggestions?.[key] ?? []) add(parseSuggestion(raw).word)
  }
  const histories = result.histories?.length ? result.histories : [result]
  for (const history of histories) {
    for (const root of history.roots ?? []) {
      for (const word of root.relatedWords ?? []) if (!isCognate(word)) add(word)
    }
    const graph = history.ancestryGraph
    const stages = [
      ...(graph?.branches ?? []).flatMap((branch) => branch.stages ?? []),
      ...(graph?.postMerge ?? []),
    ]
    for (const stage of stages) add(ancestryLinkTarget(stage)?.word)
  }
  return [...words]
}

export interface GatedWordLink {
  /** Destination language segment; undefined links the bare (primary) URL. */
  language?: LanguageCode
  /** Untraced destinations stay clickable for a live trace but are not endorsed to crawlers. */
  rel?: 'nofollow'
}

/**
 * Decide how to link `word` in `language`.
 *
 * Without published-target data (live traces) links keep their previous form:
 * qualified when `qualify` is set, otherwise bare. With data, a published
 * destination links its canonical URL (bare for its primary language) and an
 * untraced one is `rel="nofollow"`. `requirePublished` returns null for
 * untraced destinations, for links whose language identity is not evidenced.
 */
export function gateWordLink(
  targets: PublishedTargets | undefined,
  word: string,
  language: LanguageCode,
  {
    qualify = false,
    requirePublished = false,
  }: { qualify?: boolean; requirePublished?: boolean } = {}
): GatedWordLink | null {
  if (!targets) {
    if (requirePublished) return null
    return qualify ? { language } : {}
  }
  const key = canonicalizeWord(word)
  const rawPublished = Object.hasOwn(targets, key) ? targets[key] : undefined
  const published = Array.isArray(rawPublished) ? rawPublished : undefined
  if (published?.includes(language)) {
    return published[0] === language ? {} : { language }
  }
  if (requirePublished) return null
  // A word published only in another language would open that language bare.
  return { ...(qualify || published?.length ? { language } : {}), rel: 'nofollow' }
}
