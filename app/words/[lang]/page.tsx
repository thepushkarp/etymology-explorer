import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { PageFrame } from '@/components/PageFrame'
import { WordLink } from '@/components/WordLink'
import { BETA_ROBOTS, isBetaChannel } from '@/lib/channelRobots'
import {
  LANGUAGES,
  SUPPORTED_LANGUAGE_CODES,
  wordPagePath,
  type LanguageCode,
} from '@/lib/languages'
import { buildPageMetadata, serializeJsonLd } from '@/lib/metadata'
import { SITE_ORIGIN } from '@/lib/site'
import {
  getTracedWords,
  languageCodeFromSlug,
  languageHubPath,
  languageSlugForCode,
  tracedWordsInLanguage,
  wordPageLanguage,
  type TracedWord,
} from '@/lib/tracedWords'

// Cache-only language hub: reads the published corpus snapshot, never research.
export const revalidate = 86400
export const dynamicParams = false

interface LanguageHubProps {
  params: Promise<{ lang: string }>
}

/** Structured data lists a bounded sample; the page itself links every word. */
const MAX_JSON_LD_TERMS = 100

const INTRODUCTIONS: Record<LanguageCode, string[]> = {
  en: [
    'English keeps a Germanic core from Old English, a thick layer of Norman French from after 1066, and a scholarly vocabulary taken straight from Latin and Greek. That is why it can say kingly, royal, and regal for nearly the same idea.',
    'English histories rest on Wiktionary and Etymonline alongside dictionaries such as American Heritage, with Bosworth–Toller for Old English forms.',
  ],
  it: [
    'Italian grew out of the Latin spoken across the peninsula, then borrowed Latin back again through scholars and the Church. The result is pairs like vizio and vezzo, one learned and one inherited from the same Latin word.',
    'Italian histories follow Italian Wiktionary first, with De Mauro and other specialist dictionaries as independent evidence.',
  ],
  es: [
    'Spanish is Latin at heart, but centuries of al-Andalus left hundreds of Arabic words, many still carrying the article al-, and the Americas added words from Nahuatl, Quechua and Taíno.',
    'Spanish histories follow Spanish Wiktionary, with the Real Academia’s DLE and its Diccionario de americanismos as specialist sources.',
  ],
  fr: [
    'French reshaped Latin more than its sister languages did, absorbed Frankish words from its Germanic rulers, and later re-borrowed Latin in learned form, giving doublets such as frêle and fragile.',
    'French histories follow French Wiktionary, with the TLFi, Littré and Académie dictionaries from CNRTL as specialist sources.',
  ],
  pt: [
    'Portuguese descends from the Latin of the western Iberian Peninsula. Arabic, Tupi, African and Asian languages left their marks along trade and colonial routes, in words from açúcar to jacaré.',
    'Portuguese histories follow Portuguese Wiktionary, with Priberam and Michaelis as specialist sources.',
  ],
  hi: [
    'Hindi is written in Devanagari. Its words come in layers: tatsama words borrowed directly from Sanskrit, tadbhava words worn down through the Prakrits, and later Persian, Arabic, Portuguese and English loans.',
    'Hindi histories use English Wiktionary as their primary account, alongside Hindi Wiktionary. A Sanskrit root marked √ is a root, not an attested word.',
  ],
  ur: [
    'Urdu is written right to left in a Perso-Arabic script. It shares its everyday Hindustani grammar and vocabulary with Hindi, but its literary register draws heavily on Persian and Arabic.',
    'Urdu histories use English Wiktionary as their primary account and are kept independent of Hindi, even when the spoken words sound alike.',
  ],
  sa: [
    'Sanskrit, written here in Devanagari, preserves some of the oldest attested Indo-European forms, from the Vedic hymns to the classical literature. Its grammarians analysed words into roots, which makes the difference between a root and an attested word important.',
    'Sanskrit histories use English Wiktionary as their primary account. Reconstructed Proto-Indo-European forms are marked as reconstructions, not attestations.',
  ],
  ja: [
    'Japanese is written in kanji and kana. Its vocabulary mixes native wago, Sino-Japanese kango built from Chinese characters, gairaigo loanwords, and words coined in Japan from foreign parts, such as wasei-eigo.',
    'Japanese histories use English Wiktionary first, with Japanese Wiktionary, JMdict and NINJAL historical dictionaries as independent, dated context.',
  ],
}

export function generateStaticParams() {
  return SUPPORTED_LANGUAGE_CODES.map((code) => ({ lang: languageSlugForCode(code) }))
}

async function resolveLanguage(params: LanguageHubProps['params']): Promise<LanguageCode> {
  const { lang } = await params
  const language = languageCodeFromSlug(lang)
  if (!language) notFound()
  return language
}

function describe(language: LanguageCode): string {
  return `${LANGUAGES[language].englishName} word origins traced by EtymEx: each entry follows the word back through the languages it passed through, with its sources.`
}

export async function generateMetadata({ params }: LanguageHubProps): Promise<Metadata> {
  const language = await resolveLanguage(params)
  const words = tracedWordsInLanguage(await getTracedWords(), language)
  const robots = isBetaChannel()
    ? BETA_ROBOTS
    : words.length
      ? undefined
      : { index: false, follow: true }
  return {
    ...buildPageMetadata({
      title: `${LANGUAGES[language].englishName} word origins`,
      description: describe(language),
      canonical: languageHubPath(language),
    }),
    ...(robots ? { robots } : {}),
  }
}

function hubWordPath(entry: TracedWord, language: LanguageCode): string {
  return wordPagePath(entry.word, wordPageLanguage(entry, language))
}

function structuredData(language: LanguageCode, words: TracedWord[]) {
  const name = LANGUAGES[language].englishName
  const url = `${SITE_ORIGIN}${languageHubPath(language)}`
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'DefinedTermSet',
        '@id': `${url}#terms`,
        name: `${name} word origins`,
        description: describe(language),
        url,
        inLanguage: language,
        hasDefinedTerm: words.slice(0, MAX_JSON_LD_TERMS).map((entry) => ({
          '@type': 'DefinedTerm',
          name: entry.word,
          url: `${SITE_ORIGIN}${hubWordPath(entry, language)}`,
          inLanguage: language,
          inDefinedTermSet: `${url}#terms`,
          ...(entry.summary && entry.primaryLanguage === language
            ? { description: entry.summary }
            : {}),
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
          { '@type': 'ListItem', position: 3, name, item: url },
        ],
      },
    ],
  }
}

export default async function LanguageHubPage({ params }: LanguageHubProps) {
  const language = await resolveLanguage(params)
  const definition = LANGUAGES[language]
  const traced = await getTracedWords()
  const words = tracedWordsInLanguage(traced, language).sort((a, b) =>
    a.word.localeCompare(b.word, language)
  )
  const subtitle =
    words.length > 0
      ? `${words.length} ${words.length === 1 ? 'word' : 'words'} traced so far.`
      : 'No words have been traced in this language yet.'

  return (
    <PageFrame title={`${definition.englishName} words`} subtitle={subtitle}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(structuredData(language, words)) }}
      />
      <nav aria-label="Breadcrumb" className="mb-4 font-serif text-sm text-muted">
        <Link href="/words" className="transition-colors hover:text-accent">
          Index of words
        </Link>{' '}
        / <span aria-current="page">{definition.englishName}</span>
      </nav>
      <section aria-label={`About ${definition.englishName} etymologies`} className="space-y-4">
        {INTRODUCTIONS[language].map((paragraph) => (
          <p key={paragraph} className="font-serif text-lg leading-relaxed text-ink">
            {paragraph}
          </p>
        ))}
      </section>
      <nav
        aria-label="Languages"
        className="mt-8 flex flex-wrap gap-x-4 gap-y-1 font-serif text-muted"
      >
        {SUPPORTED_LANGUAGE_CODES.map((code) =>
          code === language ? (
            <span key={code} aria-current="page" className="text-accent">
              {LANGUAGES[code].englishName}
            </span>
          ) : (
            <Link
              key={code}
              href={languageHubPath(code)}
              className="transition-colors hover:text-accent"
            >
              {LANGUAGES[code].englishName}
            </Link>
          )
        )}
      </nav>
      {words.length > 0 && (
        <ul
          lang={language}
          dir={definition.direction}
          className="mt-6 divide-y divide-rule border-y border-rule"
        >
          {words.map((entry) => {
            const transliteration = entry.transliterations?.[language]
            return (
              <li key={entry.word} className="py-3">
                <WordLink
                  word={entry.word}
                  language={wordPageLanguage(entry, language)}
                  lang={language}
                  className="font-serif text-lg text-ink transition-colors hover:text-accent"
                >
                  <bdi>{entry.word}</bdi>
                </WordLink>
                {transliteration && (
                  <span lang={`${language}-Latn`} dir="ltr" className="ms-2 text-muted italic">
                    <bdi>{transliteration}</bdi>
                  </span>
                )}
                {entry.summary && entry.primaryLanguage === language && (
                  <p lang="en" dir="ltr" className="mt-1 text-sm text-muted">
                    {entry.summary}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </PageFrame>
  )
}
