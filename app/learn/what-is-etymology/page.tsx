import type { Metadata } from 'next'
import Link from 'next/link'
import { PageFrame } from '@/components/PageFrame'
import { WordLink } from '@/components/WordLink'
import { SITE_ORIGIN, SITE_SHORT_NAME } from '@/lib/site'

const PAGE_TITLE = 'What is Etymology? A Complete Guide to Word Origins'
const PAGE_DESCRIPTION =
  'Etymology is the study of word origins and how meanings evolve over time. Learn about the linguistic roots of English, Proto-Indo-European, and how words change.'
const PAGE_URL = '/learn/what-is-etymology'

export const metadata: Metadata = {
  title: PAGE_TITLE,
  description: PAGE_DESCRIPTION,
  alternates: {
    canonical: PAGE_URL,
  },
  openGraph: {
    title: PAGE_TITLE,
    description:
      'Etymology is the study of word origins and how meanings evolve over time. Learn about the linguistic roots of English.',
    url: PAGE_URL,
    siteName: SITE_SHORT_NAME,
    type: 'article',
    images: [
      {
        url: '/og',
        width: 1200,
        height: 630,
        alt: `${PAGE_TITLE} - ${SITE_SHORT_NAME}`,
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: PAGE_TITLE,
    description:
      'Etymology is the study of word origins and how meanings evolve over time. Learn about the linguistic roots of English.',
    images: ['/og'],
  },
}

const ARTICLE_SCHEMA = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Article',
      headline: PAGE_TITLE,
      description: PAGE_DESCRIPTION,
      url: `${SITE_ORIGIN}${PAGE_URL}`,
      mainEntityOfPage: `${SITE_ORIGIN}${PAGE_URL}`,
      image: `${SITE_ORIGIN}/og`,
      inLanguage: 'en',
      author: {
        '@type': 'Person',
        name: 'Pushkar Patel',
        url: 'https://www.thepushkarp.com/',
      },
      publisher: {
        '@type': 'Organization',
        name: SITE_SHORT_NAME,
        url: SITE_ORIGIN,
      },
    },
    {
      '@type': 'BreadcrumbList',
      itemListElement: [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'Home',
          item: SITE_ORIGIN,
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'What is etymology?',
          item: `${SITE_ORIGIN}${PAGE_URL}`,
        },
      ],
    },
  ],
}

const WORD_CHANGE_PATTERNS = [
  {
    title: 'Semantic shift',
    description:
      'Meanings broaden, narrow, or reverse. Nice once meant foolish before settling into pleasant.',
  },
  {
    title: 'Borrowing',
    description:
      'English takes freely from its neighbors: algorithm from Arabic, piano from Italian, tsunami from Japanese.',
  },
  {
    title: 'Compounding',
    description:
      'Fresh words arise by joining older ones, from smartphone today to nostril as nose-hole centuries ago.',
  },
  {
    title: 'Back-formation',
    description:
      'Sometimes a newer-looking root gets imagined backward: edit from editor, burgle from burglar.',
  },
]

// Rounded shares of ~80,000 dictionary headwords in the Shorter Oxford English
// Dictionary surveyed by Finkenstaedt & Wolff (1973), Ordered Profusion.
const ORIGINS = [
  { label: 'French', share: 28 },
  { label: 'Latin', share: 28 },
  { label: 'Germanic', share: 25 },
  { label: 'Greek', share: 5 },
  { label: 'Other / uncertain', share: 14 },
]

function OriginsTable() {
  return (
    <figure className="my-10">
      <figcaption className="label mb-4">
        Share of English dictionary headwords (Finkenstaedt &amp; Wolff, 1973)
      </figcaption>
      <ul className="space-y-2">
        {ORIGINS.map((origin) => (
          <li key={origin.label} className="flex items-center gap-4 text-sm">
            <span className="w-36 font-serif text-ink">{origin.label}</span>
            <span className="h-px flex-1 bg-rule">
              <span className="block h-px bg-ink" style={{ width: `${origin.share * 3}%` }} />
            </span>
            <span className="w-10 text-right tabular-nums text-muted">{origin.share}%</span>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-sm leading-relaxed text-muted">
        Based on ~80,000 headwords in the <em>Shorter Oxford English Dictionary</em>, counting rare
        literary and technical entries equally with common words. Everyday running speech has a far
        higher Germanic share.
      </p>
    </figure>
  )
}

function Heading({ children }: { children: React.ReactNode }) {
  return <h2 className="mb-5 mt-14 font-serif text-2xl text-ink">{children}</h2>
}

export default function WhatIsEtymologyPage() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(ARTICLE_SCHEMA).replace(/</g, '\\u003c'),
        }}
      />
      <PageFrame
        title="What is etymology?"
        subtitle="How words begin, how their meanings move, and why old forms still matter."
      >
        <article className="max-w-2xl space-y-5 font-serif text-lg leading-[1.8] text-ink [&_p]:text-pretty">
          <p>
            <strong className="font-normal">Etymology</strong> is the study of the origin of words
            and the historical development of their meanings. It traces words through time and
            across languages, revealing how sounds, spellings, and meanings have shifted from
            ancient roots to modern usage. The word itself comes from the Greek <em>etymologia</em>,
            combining <em>etymon</em> (true sense) and <em>logia</em> (study of): &ldquo;the study
            of the true meaning of words.&rdquo;
          </p>
          <p className="text-muted">
            Etymology shows language as a living system, shaped by migration, conquest, trade, and
            cultural exchange over thousands of years.
          </p>

          <Heading>Where English words come from</Heading>
          <p>
            How much of English comes from Latin, French, or Germanic depends sharply on whether you
            count <em>dictionary headwords</em> (word types) or <em>words as actually spoken</em>{' '}
            (running tokens). In Thomas Finkenstaedt and Dieter Wolff&apos;s 1973 computerized
            survey of roughly 80,000 headwords in the <em>Shorter Oxford English Dictionary</em>,
            more than half of the dictionary lexicon traces to French or Latin, reflecting centuries
            of Norman, scholarly, and scientific borrowing.
          </p>
          <OriginsTable />
          <p>
            Joseph M. Williams&apos;s 1975 study of the 10,000 most frequent words in formal
            business correspondence likewise found a large French and Latin share in educated prose,
            while showing that Germanic words steadily rise in share toward the top of the frequency
            scale. In everyday conversation, Germanic words — including core function words like{' '}
            <WordLink word="the" />, <WordLink word="be" />, <WordLink word="have" />, and{' '}
            <WordLink word="do" /> — make up the overwhelming majority of the hundred most common
            words and dominate running speech.
          </p>

          <blockquote className="my-10 border-l border-accent pl-6 italic">
            &ldquo;Etymology is the study of words at rest, as it were, without which the study of
            words in motion would be impossible.&rdquo;
            <footer className="mt-2 text-sm not-italic text-muted">
              — <cite>Ernest Weekley, The Romance of Words (1912)</cite>
            </footer>
          </blockquote>

          <Heading>How words change over time</Heading>
          <p>
            Words shift in meaning, pronunciation, and spelling across generations. Linguists group
            those changes into a few recurring patterns.
          </p>
          <dl className="my-8 space-y-5">
            {WORD_CHANGE_PATTERNS.map((pattern) => (
              <div key={pattern.title}>
                <dt className="italic">{pattern.title}</dt>
                <dd className="text-base text-muted">{pattern.description}</dd>
              </div>
            ))}
          </dl>
          <p>
            A borrowed word can shift in meaning, gain a local spelling, and then seed a new family
            of compounds. That overlap is what makes etymology feel less like a glossary and more
            like a living record.
          </p>

          <Heading>Proto-Indo-European, the common ancestor</Heading>
          <p>
            Proto-Indo-European (PIE) is the reconstructed common ancestor of the Indo-European
            language family, probably spoken around 4500–2500 BCE on the Pontic-Caspian steppe.
            Through its descendants, from English and Spanish to Hindi, Russian, and Persian, it
            connects roughly half of the world&apos;s population.
          </p>
          <p>
            Trace many English words back far enough and you reach a reconstructed PIE root:{' '}
            <WordLink word="mother" /> derives from <em>*méh₂tēr</em>, which also gave Latin{' '}
            <em>māter</em>, Greek <em>mḗtēr</em>, and Sanskrit <em>mātṛ́</em>.
          </p>

          <Heading>Why it matters</Heading>
          <p>
            Knowing a word&apos;s history helps you decode unfamiliar vocabulary, explains irregular
            spellings, and shows how cultures met and borrowed from one another. Try{' '}
            <WordLink word="nice" />, <WordLink word="algorithm" />, or <WordLink word="window" />,
            browse all traced entries in the{' '}
            <Link href="/words" className="link">
              word index
            </Link>
            , or read how EtymEx retrieves and verifies dictionary evidence in our{' '}
            <Link href="/about/methodology" className="link">
              methodology
            </Link>
            .
          </p>

          <Heading>Sources &amp; further reading</Heading>
          <ul className="space-y-2 text-base text-muted">
            <li>
              Thomas Finkenstaedt &amp; Dieter Wolff,{' '}
              <em>Ordered Profusion: Studies in Dictionaries and the English Lexicon</em> (Carl
              Winter Universitätsverlag, 1973) — computerized origin survey of the{' '}
              <em>Shorter Oxford English Dictionary</em>.
            </li>
            <li>
              Joseph M. Williams,{' '}
              <em>Origins of the English Language: A Social and Linguistic History</em> (Free Press,
              1975) — register- and frequency-sensitive origin counts across English vocabulary.
            </li>
            <li>
              C. T. Onions (ed.), <em>The Oxford Dictionary of English Etymology</em> (Oxford
              University Press, 1966).
            </li>
            <li>
              Ernest Weekley, <em>The Romance of Words</em> (John Murray, 1912).
            </li>
            <li>
              Douglas Harper,{' '}
              <a
                href="https://www.etymonline.com/word/etymology"
                target="_blank"
                rel="noopener noreferrer"
                className="link"
              >
                Online Etymology Dictionary — &ldquo;etymology&rdquo;
              </a>
              .
            </li>
            <li>
              English Wiktionary,{' '}
              <a
                href="https://en.wiktionary.org/wiki/etymology"
                target="_blank"
                rel="noopener noreferrer"
                className="link"
              >
                &ldquo;etymology&rdquo;
              </a>
              .
            </li>
          </ul>
        </article>
      </PageFrame>
    </>
  )
}
