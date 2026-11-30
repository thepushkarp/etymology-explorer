import { canonicalizeWord } from './orthography'
import { LANGUAGES, type LanguageCode } from './languages'
import type { ResearchEntryContext, SourceData, SourceProviderId } from './types'

interface WikidataText {
  language?: string
  value?: string
}

interface WikidataEntity {
  id?: string
  lemmas?: Record<string, WikidataText>
  forms?: Array<{ representations?: Record<string, WikidataText> }>
}

interface WikidataPayload {
  entities?: Record<string, WikidataEntity>
}

function stableToken(value: string): string {
  let hash = 0x811c9dc5
  for (const character of canonicalizeWord(value)) {
    hash ^= character.codePointAt(0) ?? 0
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function historyIdentity(parts: string[]): { id: string; evidenceScopeId: string } {
  const token = stableToken(parts.join('\u001f'))
  return { id: `history:${token}`, evidenceScopeId: `scope:${token}` }
}

function selectedValue(
  values: Record<string, WikidataText> | undefined,
  language: LanguageCode
): string | null {
  const match = Object.values(values ?? {}).find(
    (value) => value.language?.toLocaleLowerCase().split('-')[0] === language && value.value
  )
  return match?.value ?? null
}

function wikidataIdentities(
  source: SourceData | null,
  word: string,
  language: LanguageCode
): { queryIsLemma: boolean; formTargets: string[] } {
  if (!source) return { queryIsLemma: false, formTargets: [] }
  try {
    const payload = JSON.parse(source.text) as WikidataPayload
    const normalizedWord = canonicalizeWord(word)
    let queryIsLemma = false
    const formTargets = new Set<string>()
    for (const entity of Object.values(payload.entities ?? {})) {
      const lemma = selectedValue(entity.lemmas, language)
      if (!lemma) continue
      if (canonicalizeWord(lemma) === normalizedWord) queryIsLemma = true
      const queryIsForm = (entity.forms ?? []).some(
        (form) =>
          canonicalizeWord(selectedValue(form.representations, language) ?? '') === normalizedWord
      )
      if (queryIsForm && canonicalizeWord(lemma) !== normalizedWord) formTargets.add(lemma)
    }
    return { queryIsLemma, formTargets: [...formTargets] }
  } catch {
    return { queryIsLemma: false, formTargets: [] }
  }
}

function containsWholeLexeme(text: string, lexeme: string): boolean {
  const target = canonicalizeWord(lexeme)
  const normalized = canonicalizeWord(text)
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{M}\\p{N}])`, 'u').test(
    normalized
  )
}

function matchingEtymologyLine(preamble: string, heading: string): string | null {
  const marker = `(${canonicalizeWord(heading)})`
  return (
    preamble
      .split('\n')
      .find((line) => canonicalizeWord(line).startsWith(marker))
      ?.trim() ?? null
  )
}

function numberedPreambleBlocks(preamble: string): Array<{ heading: string; text: string }> {
  const lines = preamble.split('\n')
  const starts = lines.flatMap((line, index) => {
    const match = line.match(
      /^\s*-?\s*((?:[^:\n]{2,60}\(\d+(?:\s*[-–]\s*\d+)?\)|[^\d:\n]{2,60}\d+(?:\s*[-–]\s*\d+)?\s*\([^:\n()]+\))):\s*/u
    )
    return match ? [{ index, heading: match[1].trim() }] : []
  })
  if (starts.length < 2) return []
  return starts.map((start, index) => ({
    heading: start.heading,
    text: lines
      .slice(start.index, starts[index + 1]?.index ?? lines.length)
      .join('\n')
      .trim(),
  }))
}

/**
 * Derives history boundaries from source structure and structured Wikidata
 * lemma/form identity. Localized headings are retained only as display
 * metadata; they never decide whether an entry is a form.
 */
export function deriveEntryContexts(
  word: string,
  language: LanguageCode,
  sourceName: SourceProviderId,
  source: SourceData | null,
  wikidata: SourceData | null
): ResearchEntryContext[] {
  if (!source) return []
  // Specialist adapters validate exact headwords and retain each numbered entry.
  // Their boundaries do not depend on MediaWiki form-of section conventions.
  if (!['wiktionaryEnglish', 'wiktionaryNative', 'wiktionary', 'etymonline'].includes(sourceName)) {
    return (source.entryGroups ?? []).map((group) => ({
      ...historyIdentity([language, word, sourceName, group.anchor]),
      source: sourceName,
      heading: group.heading,
      text: group.text,
      relations: group.relations,
      etymologyText: group.etymologyText,
      sectionHeadings: group.sections.map((section) => section.heading),
      sourceUrl: group.sourceUrl ?? source.url,
      entryKind: 'lemma' as const,
    }))
  }
  const identity = wikidataIdentities(wikidata, word, language)
  // Every headword-bound definition is form-of markup (the form targets prove a headword was
  // bound), so text left after removing form sections (pronunciation, anagrams) is not a
  // lemma history of its own.
  const formOnlyPage =
    source.lookup?.hasIndependentEntry === false &&
    source.lookup.targets.some((target) => target.relationship === 'form')
  // English has no Wikidata lookup, so English Wiktionary's structured form-of markup
  // ("past participle of <link>plummet</link>") supplies its lemma/form identity. Only a
  // form-only page qualifies: a section can mix an independent sense with a form-of sense,
  // and splitting it would strip the independent sense from its own history.
  if (language === 'en' && formOnlyPage) {
    for (const target of source.lookup?.targets ?? []) {
      if (
        target.relationship === 'form' &&
        target.language === language &&
        canonicalizeWord(target.word) !== canonicalizeWord(word) &&
        !identity.formTargets.some(
          (known) => canonicalizeWord(known) === canonicalizeWord(target.word)
        )
      )
        identity.formTargets.push(target.word)
    }
  }
  const groups = source.entryGroups ?? []
  const contexts: ResearchEntryContext[] = []

  for (const group of groups) {
    const references = group.sections.filter(
      (s) =>
        s.japaneseDefinitions?.length === 1 &&
        s.japaneseDefinitions[0].target &&
        s.japaneseDefinitions[0].glosses.length
    )
    if (
      language === 'ja' &&
      sourceName === 'wiktionaryEnglish' &&
      group.heading === 'Japanese' &&
      !source.incomplete &&
      !group.etymologyText &&
      !group.relations?.length &&
      references.length &&
      !identity.formTargets.length
    ) {
      for (const section of group.sections.filter(
        (s) =>
          references.includes(s) ||
          /^(?:Symbol|Pronoun|Noun|Verb|Adjective|Adverb|Interjection|Prefix|Suffix|Particle|Proper noun|Counter|Conjunction|Determiner|Numeral|Proverb|Phrase|Expression|Idiom|Kanji|Letter|Affix)$/.test(
            s.heading
          )
      )) {
        const ref = references.includes(section) ? section.japaneseDefinitions![0] : undefined
        contexts.push({
          ...historyIdentity([language, word, sourceName, section.anchor, 'lemma']),
          source: sourceName,
          sourceUrl: source.url,
          heading: section.heading,
          text: section.text,
          sectionHeadings: [section.heading],
          entryKind: 'unresolved',
          ...(ref?.target
            ? {
                definitionReference: {
                  word: ref.target,
                  heading: section.heading,
                  glosses: ref.glosses,
                },
                counterparts: [{ word: ref.target, language }],
                transliteration: group.transliteration,
              }
            : {}),
        })
      }
      continue
    }
    const groupContextStart = contexts.length
    const formSections = identity.formTargets.flatMap((target) => {
      const matches = group.sections.filter((section) => containsWholeLexeme(section.text, target))
      if (matches.length === 0) return []
      // One structured form target is one lexical history even when several
      // headings mention it (definition, pronunciation, derived terms, etc.).
      const section =
        matches.find((candidate) =>
          sourceName !== 'wiktionaryNative'
            ? /\b(?:plural|singular|form|inflection|past|participle|tense) of\b/i.test(
                candidate.text
              )
            : LANGUAGES[language].nativeWiktionary?.formHeading.test(candidate.heading)
        ) ?? matches[0]
      return [{ section, target }]
    })

    const firstSectionOffset = Math.min(
      ...group.sections
        .map((section) => group.text.indexOf(section.text))
        .filter((offset) => offset >= 0),
      group.text.length
    )
    const preamble = group.text.slice(0, firstSectionOffset)
    const numberedBlocks = numberedPreambleBlocks(preamble)
    const lemmaSections = group.sections.filter(
      (section) =>
        !formSections.some((form) => form.section.index === section.index) &&
        matchingEtymologyLine(preamble, section.heading)
    )

    if (numberedBlocks.length >= 2) {
      for (const block of numberedBlocks) {
        const entryIdentity = historyIdentity([
          language,
          word,
          sourceName,
          group.anchor,
          block.heading,
          'lemma',
        ])
        contexts.push({
          id: entryIdentity.id,
          source: sourceName,
          heading: block.heading,
          transliteration: group.transliteration,
          text: block.text,
          etymologyText: block.text,
          relations: group.relations?.filter((relation) => block.text.includes(relation.snippet)),
          sectionHeadings: [block.heading],
          evidenceScopeId: entryIdentity.evidenceScopeId,
          sourceUrl: source.url,
          entryKind: identity.queryIsLemma || language === 'en' ? 'lemma' : 'unresolved',
        })
      }
    } else if (lemmaSections.length >= 2) {
      for (const section of lemmaSections) {
        const entryIdentity = historyIdentity([
          language,
          word,
          sourceName,
          group.anchor,
          section.anchor,
          'lemma',
        ])
        contexts.push({
          id: entryIdentity.id,
          source: sourceName,
          heading: section.heading,
          transliteration: group.transliteration,
          text: `${matchingEtymologyLine(preamble, section.heading)}\n${section.text}`,
          etymologyText: matchingEtymologyLine(preamble, section.heading) ?? undefined,
          relations: group.relations?.filter((relation) => section.text.includes(relation.snippet)),
          sectionHeadings: section.path,
          evidenceScopeId: entryIdentity.evidenceScopeId,
          sourceUrl: source.url,
          entryKind: identity.queryIsLemma || language === 'en' ? 'lemma' : 'unresolved',
        })
      }
    } else {
      let lemmaText = group.text
      for (const { section } of formSections) lemmaText = lemmaText.replace(section.text, '').trim()
      // When every section is a form section and the group has no etymology, what is left
      // is only the language heading, not a history of its own (pt.wiktionary's cantaram).
      const headingOnlyLeftover =
        formSections.length > 0 &&
        !group.etymologyText &&
        group.sections.every((section) =>
          formSections.some((form) => form.section.index === section.index)
        )
      const leftoverIsLemma =
        lemmaText && !headingOnlyLeftover && !(formSections.length && formOnlyPage)
      if (leftoverIsLemma || (formSections.length === 0 && identity.queryIsLemma)) {
        const entryIdentity = historyIdentity([language, word, sourceName, group.anchor, 'lemma'])
        contexts.push({
          id: entryIdentity.id,
          source: sourceName,
          heading: group.heading,
          transliteration: group.transliteration,
          text: lemmaText || group.text,
          etymologyText: group.etymologyText,
          relations: group.relations,
          sectionHeadings: group.sections
            .filter((section) => !formSections.some((form) => form.section.index === section.index))
            .map((section) => section.heading),
          evidenceScopeId: entryIdentity.evidenceScopeId,
          sourceUrl: source.url,
          entryKind: identity.queryIsLemma || language === 'en' ? 'lemma' : 'unresolved',
        })
      }
    }

    for (const { section, target } of formSections) {
      const entryIdentity = historyIdentity([
        language,
        word,
        sourceName,
        group.anchor,
        section.anchor,
        'form',
        target,
      ])
      contexts.push({
        id: entryIdentity.id,
        source: sourceName,
        heading: section.heading,
        transliteration: group.transliteration,
        text: section.text,
        sectionHeadings: section.path,
        evidenceScopeId: entryIdentity.evidenceScopeId,
        sourceUrl: source.url,
        entryKind: 'form',
        formOf: { word: target, language },
      })
    }
    if (contexts.length === groupContextStart + 1) {
      contexts[groupContextStart].counterparts = group.counterparts
      if (!source.incomplete && group.caseForm)
        contexts[groupContextStart].caseForm = group.caseForm
    }
  }

  if (contexts.length > 0) return contexts
  const fallbackIdentity = historyIdentity([language, word, sourceName, 'selected-language'])
  return [
    {
      id: fallbackIdentity.id,
      source: sourceName,
      heading: word,
      text: source.text,
      sectionHeadings: [],
      evidenceScopeId: fallbackIdentity.evidenceScopeId,
      sourceUrl: source.url,
      entryKind: identity.queryIsLemma || language === 'en' ? 'lemma' : 'unresolved',
    },
  ]
}
