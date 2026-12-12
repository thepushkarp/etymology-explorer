import type { WordSuggestions } from '@/lib/types'
import type { LanguageCode } from '@/lib/languages'
import { gateWordLink, parseSuggestion } from '@/lib/wordLinks'
import { usePublishedTargets } from '../PublishedTargets'
import { WordLink } from '../WordLink'
import { Section } from './Section'

const ROWS: Array<{ key: keyof WordSuggestions; label: string }> = [
  { key: 'synonyms', label: 'Synonyms' },
  { key: 'antonyms', label: 'Antonyms' },
  { key: 'homophones', label: 'Homophones' },
  { key: 'easilyConfusedWith', label: 'Confused with' },
  { key: 'seeAlso', label: 'See also' },
]

interface RelatedWordsSectionProps {
  suggestions: WordSuggestions
  /** The entry's language. Suggestion strings carry no language identity of their own. */
  language?: LanguageCode
}

/**
 * English suggestions link to English pages (published ones crawlably, untraced
 * ones nofollow). Other languages' suggestions are shown only when a saved
 * entry in the same language corroborates their identity.
 */
export function RelatedWordsSection({ suggestions, language = 'en' }: RelatedWordsSectionProps) {
  const targets = usePublishedTargets()
  const rows = ROWS.map(({ key, label }) => ({
    key,
    label,
    words: (suggestions[key] ?? []).flatMap((raw) => {
      const { word, annotation } = parseSuggestion(raw)
      const link = gateWordLink(targets, word, language, {
        requirePublished: language !== 'en',
      })
      return link ? [{ raw, word, annotation, link }] : []
    }),
  })).filter(({ words }) => words.length > 0)
  if (rows.length === 0) return null

  return (
    <Section id="entry-related" title="Related words">
      <dl className="space-y-3">
        {rows.map(({ key, label, words }) => (
          <div key={key} className="flex flex-col gap-1 sm:flex-row sm:gap-6">
            <dt className="w-32 shrink-0 text-sm text-muted">{label}</dt>
            <dd className="font-serif leading-relaxed text-ink">
              {words.map(({ raw, word, annotation, link }, index) => (
                <span key={raw}>
                  {index > 0 && ', '}
                  <WordLink
                    word={word}
                    language={link.language}
                    lang={language}
                    rel={link.rel}
                    title={annotation}
                  />
                </span>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </Section>
  )
}
