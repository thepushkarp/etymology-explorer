import Link from 'next/link'
import { PageFrame } from '@/components/PageFrame'
import { WordLink } from '@/components/WordLink'
import { detectScripts, LANGUAGES, SUPPORTED_LANGUAGE_CODES, wordPagePath } from '@/lib/languages'
import { buildPageMetadata, serializeJsonLd } from '@/lib/metadata'
import { SITE_ORIGIN } from '@/lib/site'
import {
  getTracedWords,
  languageHubPath,
  tracedWordsInLanguage,
  type TracedWord,
} from '@/lib/tracedWords'

// This cache-only index provides an internal link to every corpus word.
export const revalidate = 86400

const DESCRIPTION =
  'Every word EtymEx has traced, grouped by initial or script. Each entry follows the word back through the languages it passed through, with its sources.'

export const metadata = buildPageMetadata({
  title: 'Index of words',
  description: DESCRIPTION,
  canonical: '/words',
})

/** Structured data lists a bounded sample; the page itself links every word. */
const MAX_JSON_LD_TERMS = 100

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
const OTHER_INITIAL = '#'

/** Latin diacritics fold into A–Z; other scripts retain their names. */
function groupOf(word: string): string {
  const scripts = detectScripts(word)
  if (scripts.some((script) => script !== 'Latin')) return scripts.join(' / ')
  const initial = word.normalize('NFD').charAt(0).toUpperCase()
  return ALPHABET.includes(initial) ? initial : OTHER_INITIAL
}

function anchorFor(group: string): string {
  return group === OTHER_INITIAL ? 'other' : group.toLowerCase().replace(/\W+/g, '-')
}

function structuredData(traced: TracedWord[]) {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'DefinedTermSet',
        '@id': `${SITE_ORIGIN}/words#terms`,
        name: 'EtymEx index of words',
        description: DESCRIPTION,
        url: `${SITE_ORIGIN}/words`,
        hasDefinedTerm: traced.slice(0, MAX_JSON_LD_TERMS).map(({ word, primaryLanguage }) => ({
          '@type': 'DefinedTerm',
          name: word,
          url: `${SITE_ORIGIN}${wordPagePath(word)}`,
          ...(primaryLanguage ? { inLanguage: primaryLanguage } : {}),
          inDefinedTermSet: `${SITE_ORIGIN}/words#terms`,
        })),
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'EtymEx', item: SITE_ORIGIN },
          {
            '@type': 'ListItem',
            position: 2,
            name: 'Index of words',
            item: `${SITE_ORIGIN}/words`,
          },
        ],
      },
    ],
  }
}

export default async function WordsIndexPage() {
  const traced = await getTracedWords()
  const groups = new Map<string, TracedWord[]>()
  for (const entry of [...traced].sort((a, b) =>
    a.word.localeCompare(b.word, 'en', { sensitivity: 'base' })
  )) {
    const group = groupOf(entry.word)
    const words = groups.get(group) ?? []
    words.push(entry)
    groups.set(group, words)
  }
  const groupNames = [...groups.keys()].sort((a, b) => {
    const rank = (group: string) => (ALPHABET.includes(group) ? 0 : group === OTHER_INITIAL ? 2 : 1)
    return rank(a) - rank(b) || a.localeCompare(b)
  })
  const navigation = [...ALPHABET, ...groupNames.filter((group) => !ALPHABET.includes(group))]
  const subtitle =
    traced.length > 0
      ? `${traced.length} ${traced.length === 1 ? 'word' : 'words'} traced so far.`
      : 'No words have been traced yet.'

  return (
    <PageFrame title="Index" subtitle={subtitle}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(structuredData(traced)) }}
      />
      <nav aria-label="Languages" className="mb-6 flex flex-wrap gap-x-4 gap-y-1 font-serif">
        {SUPPORTED_LANGUAGE_CODES.map((language) => {
          const count = tracedWordsInLanguage(traced, language).length
          return (
            <Link
              key={language}
              href={languageHubPath(language)}
              className="text-muted transition-colors hover:text-accent"
            >
              {LANGUAGES[language].englishName} <span className="text-faint">({count})</span>
            </Link>
          )
        })}
      </nav>
      {traced.length > 0 && (
        <nav
          aria-label="Word index"
          className="flex flex-wrap gap-x-3 gap-y-1 font-serif text-muted"
        >
          {navigation.map((group) =>
            groups.has(group) ? (
              <a
                key={group}
                href={`#${anchorFor(group)}`}
                className="transition-colors hover:text-accent"
              >
                {group}
              </a>
            ) : (
              <span key={group} className="text-faint" aria-hidden>
                {group}
              </span>
            )
          )}
        </nav>
      )}
      <div className="mt-6 border-t border-rule">
        {groupNames.map((group) => (
          <section
            key={group}
            id={anchorFor(group)}
            aria-labelledby={`${anchorFor(group)}-heading`}
            className="scroll-mt-6 border-b border-rule py-5"
          >
            <h2
              id={`${anchorFor(group)}-heading`}
              className="font-serif text-2xl italic text-accent"
            >
              {group}
            </h2>
            <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-2">
              {groups.get(group)?.map(({ word, primaryLanguage }) => (
                <li key={word}>
                  <WordLink
                    word={word}
                    lang={primaryLanguage}
                    className="font-serif text-lg text-ink transition-colors hover:text-accent"
                  >
                    <bdi>{word}</bdi>
                  </WordLink>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </PageFrame>
  )
}
