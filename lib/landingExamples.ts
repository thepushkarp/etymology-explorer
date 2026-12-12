import type { FeaturedWord } from './corpusIndex'
import { LANGUAGES, SUPPORTED_LANGUAGE_CODES, type LanguageCode } from './languages'
import { parseRecentSearchPreviews, type RecentSearchPreview } from './recentSearchPreview'

/**
 * Compile-time homepage examples. Shared by the server homepage (which asks
 * the corpus index which of them are published) and the client Landing
 * fallback, so it lives outside the 'use client' module.
 */
export const CURATED_WORDS: Record<LanguageCode, Array<{ word: string; teaser: string }>> = {
  en: [
    { word: 'nice', teaser: "once meant 'foolish'" },
    { word: 'villain', teaser: 'used to mean farmworker' },
    { word: 'muscle', teaser: "Latin for 'little mouse'" },
    { word: 'window', teaser: "Old Norse for 'wind-eye'" },
  ],
  it: [
    { word: 'casa', teaser: "Latin for 'hut'" },
    { word: 'ciao', teaser: "began as 'your servant'" },
    { word: 'finestra', teaser: 'inherited from Latin fenestra' },
    { word: 'lavoro', teaser: "from Latin labor, 'toil'" },
  ],
  es: [
    { word: 'ojalá', teaser: 'from an Arabic expression' },
    { word: 'izquierda', teaser: 'borrowed from Basque' },
    { word: 'ventana', teaser: "built from the word for 'wind'" },
    { word: 'alcalde', teaser: "from Arabic for 'judge'" },
  ],
  fr: [
    { word: 'fenêtre', teaser: 'inherited from Latin fenestra' },
    { word: 'fromage', teaser: "from Latin for something 'formed'" },
    { word: 'travail', teaser: 'linked to Latin tripalium' },
    { word: "aujourd'hui", teaser: "still carries an old word for 'today'" },
  ],
  pt: [
    { word: 'janela', teaser: "Latin for 'little door'" },
    { word: 'obrigado', teaser: "literally 'obliged'" },
    { word: 'esquerda', teaser: 'a Basque loan shared across Iberia' },
    { word: 'saudade', teaser: 'an origin etymologists still debate' },
  ],
  hi: [
    { word: 'पानी', teaser: 'inherited through generations of Indo-Aryan speech' },
    { word: 'किताब', teaser: 'an Arabic word carried through Persian' },
    { word: 'जंगल', teaser: "the source of English 'jungle'" },
    { word: 'नमस्ते', teaser: 'a greeting borrowed from Sanskrit' },
  ],
  ur: [
    { word: 'پانی', teaser: 'an inherited word for water' },
    { word: 'کتاب', teaser: 'an Arabic word carried through Persian' },
    { word: 'دل', teaser: "Persian for 'heart'" },
    { word: 'زبان', teaser: "a Persian word for 'tongue' and 'language'" },
  ],
  sa: [
    { word: 'अग्नि', teaser: 'an ancient word for fire' },
    { word: 'धर्म', teaser: "built on a root meaning 'hold'" },
    { word: 'योग', teaser: "the source of English 'yoga'" },
    { word: 'विद्या', teaser: 'knowledge with an ancient lineage' },
  ],
  ja: [
    { word: '電話', teaser: 'a Japanese coinage built from Chinese elements' },
    { word: '山', teaser: 'an inherited Japanese word written with a Chinese character' },
    { word: 'パン', teaser: 'a Portuguese word for bread' },
    { word: 'コンセント', teaser: 'a shortened Japanese coinage for an electrical outlet' },
  ],
}

/** Curated previews for a language, or the first example of every language in Auto. */
export function curatedPreviews(language?: LanguageCode): RecentSearchPreview[] {
  return language
    ? CURATED_WORDS[language].map((entry) => ({ ...entry, language }))
    : SUPPORTED_LANGUAGE_CODES.map((code) => ({ ...CURATED_WORDS[code][0], language: code }))
}

/** Every curated example, Auto's one-per-language picks first. */
export const PREFERRED_FEATURED_EXAMPLES: Array<{ word: string; language: LanguageCode }> = [
  ...curatedPreviews(),
  ...SUPPORTED_LANGUAGE_CODES.flatMap((language) =>
    CURATED_WORDS[language].slice(1).map(({ word }) => ({ word, language }))
  ),
].map(({ word, language }) => ({ word, language }))

function curatedTeaser(word: string, language: LanguageCode): string | undefined {
  return CURATED_WORDS[language].find((entry) => entry.word === word)?.teaser
}

/**
 * Published featured words as previews. The hand-written teaser wins for
 * curated words; other words use their saved summary, and a word with neither
 * is left out so every row keeps the same two-line shape.
 */
export function featuredPreviews(
  featured: FeaturedWord[],
  language?: LanguageCode
): RecentSearchPreview[] {
  return parseRecentSearchPreviews(
    featured
      .filter((entry) => !language || entry.language === language)
      .map((entry) => ({
        word: entry.word,
        language: entry.language,
        teaser: curatedTeaser(entry.word, entry.language) ?? entry.summary ?? '',
      }))
  )
}

/** Hub path for a language. Mirrors languageHubPath in lib/tracedWords.ts, which is server-only. */
export function landingHubPath(code: LanguageCode): string {
  return `/words/${LANGUAGES[code].englishName.toLowerCase()}`
}
