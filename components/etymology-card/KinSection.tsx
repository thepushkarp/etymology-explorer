import type { Root } from '@/lib/types'
import { languageFromName, type LanguageCode } from '@/lib/languages'
import { gateWordLink, isCognate } from '@/lib/wordLinks'
import { usePublishedTargets } from '../PublishedTargets'
import { WordLink } from '../WordLink'
import { Section } from './Section'
import { FormText } from './StoryText'

interface KinSectionProps {
  roots: Root[]
  /**
   * The entry's language. Related terms are only language-tagged for English;
   * other languages' kin links only to saved entries in the same language and
   * otherwise stays plain text.
   */
  language?: LanguageCode
}

export function KinSection({ roots, language = 'en' }: KinSectionProps) {
  const withWords = roots.filter((root) => root.relatedWords.length > 0)
  if (withWords.length === 0) return null

  return (
    <Section id="entry-kin" title="Words from the same roots">
      <div className="grid gap-10 sm:grid-cols-2">
        {withWords.map((root, index) => {
          const cognates = root.relatedWords.filter(isCognate)
          const derived = root.relatedWords.filter((word) => !isCognate(word))
          return (
            <div key={`${root.root}-${index}`}>
              <p className="font-serif text-ink">
                <em>
                  <FormText text={root.root} language={languageFromName(root.origin)} />
                </em>{' '}
                <span className="text-muted">
                  · {root.origin}, &lsquo;{root.meaning}&rsquo;
                </span>
              </p>
              <WordList label="Derived" words={derived} language={language} />
              <WordList label="Cognates" words={cognates} />
            </div>
          )
        })}
      </div>
    </Section>
  )
}

function WordList({
  label,
  words,
  language,
}: {
  label: string
  words: string[]
  /** Omitted for lists that never link (cognates). */
  language?: LanguageCode
}) {
  const targets = usePublishedTargets()
  if (words.length === 0) return null
  return (
    <p className="mt-3 font-serif leading-relaxed text-ink">
      <span className="mr-2 text-sm text-muted">{label}</span>
      {words.map((word, index) => {
        const link =
          language && gateWordLink(targets, word, language, { requirePublished: language !== 'en' })
        return (
          <span key={`${word}-${index}`}>
            {index > 0 && ', '}
            {link ? (
              <WordLink word={word} language={link.language} lang={language} rel={link.rel} />
            ) : (
              <FormText text={word} />
            )}
          </span>
        )
      })}
    </p>
  )
}
