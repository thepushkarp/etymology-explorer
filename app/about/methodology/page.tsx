import type { Metadata } from 'next'
import Link from 'next/link'
import { PageFrame } from '@/components/PageFrame'
import { SITE_ORIGIN, SITE_SHORT_NAME } from '@/lib/site'

const PAGE_TITLE = 'Methodology: How EtymEx Researches Word Origins'
const PAGE_DESCRIPTION =
  'How EtymEx retrieves dictionary sources, enforces licensing standards, matches lineage stages against scoped evidence, scores confidence, and keeps independent word histories separate.'
const PAGE_URL = '/about/methodology'

export const metadata: Metadata = {
  title: PAGE_TITLE,
  description: PAGE_DESCRIPTION,
  alternates: {
    canonical: PAGE_URL,
  },
  openGraph: {
    title: `${PAGE_TITLE} | ${SITE_SHORT_NAME}`,
    description: PAGE_DESCRIPTION,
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
    title: `${PAGE_TITLE} | ${SITE_SHORT_NAME}`,
    description: PAGE_DESCRIPTION,
    images: ['/og'],
  },
}

const CONFIDENCE_LEVELS = [
  {
    level: 'High confidence',
    description:
      'The historical form is corroborated across two or more independent parsed source chains within the history’s evidence scope.',
  },
  {
    level: 'Medium confidence',
    description:
      'The form is supported by a single parsed source chain, with its exact source snippet retained for verification.',
  },
  {
    level: 'Low confidence',
    description:
      'No parsed source chain directly corroborates the stage. Unsupported lineage claims are pruned rather than presented as established fact.',
  },
]

const METHODOLOGY_SCHEMA = {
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
          name: 'Methodology',
          item: `${SITE_ORIGIN}${PAGE_URL}`,
        },
      ],
    },
  ],
}

function Heading({ children }: { children: React.ReactNode }) {
  return <h2 className="mb-5 mt-14 font-serif text-2xl text-ink">{children}</h2>
}

export default function MethodologyPage() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(METHODOLOGY_SCHEMA).replace(/</g, '\\u003c'),
        }}
      />
      <PageFrame
        title="Methodology"
        subtitle="How EtymEx retrieves dictionary evidence, scores lineage confidence, and keeps word histories grounded."
      >
        <article className="max-w-2xl space-y-5 font-serif text-lg leading-[1.8] text-ink [&_p]:text-pretty">
          <p>
            Every entry on EtymEx is built from retrieved lexicographical evidence rather than
            open-ended generation. When a word is traced, the pipeline gathers primary dictionary
            entries across up to nine supported languages — English, Italian, Spanish, French,
            Portuguese, Hindi, Urdu, Sanskrit, and Japanese — parses source-local etymological
            chains before synthesis, and verifies every proposed ancestry stage against the
            retrieved text.
          </p>

          <Heading>Multi-source retrieval</Heading>
          <p>
            EtymEx queries edition-specific Wiktionary entries alongside dedicated etymological and
            specialist dictionaries for each language. Depending on the word and language, retrieval
            combines general lexical editions with:
          </p>
          <ul className="my-6 list-disc space-y-2 pl-6 text-base text-muted">
            <li>
              <strong className="font-normal text-ink">English &amp; European specialists:</strong>{' '}
              Online Etymology Dictionary (Etymonline), American Heritage Dictionary,
              Merriam-Webster&apos;s Collegiate<sup>®</sup> Dictionary, De Mauro (Italian), DLE and
              Diccionario de americanismos (Spanish), CNRTL&apos;s TLFi, Littré, and Académie
              collections (French), and Priberam and Michaelis (Portuguese).
            </li>
            <li>
              <strong className="font-normal text-ink">Historical lexicons:</strong> Bosworth–Toller
              for Old English, Lewis &amp; Short for Classical Latin, and Liddell–Scott–Jones (LSJ)
              for Ancient Greek when tracing older ancestor forms.
            </li>
            <li>
              <strong className="font-normal text-ink">Japanese local indexes:</strong> official
              JMdict XML snapshots (EDRDG) for supplementary lexical evidence, plus released NINJAL
              and Oxford–NINJAL Corpus of Old Japanese datasets for dated historical context.
            </li>
          </ul>
          <p>
            Explicit spelling variants, redirects, independent phrase components, and unique
            attested ancestors are followed in their own language before synthesis. Complete
            extracted source text is preserved without arbitrary prompt clipping, and every entry
            links back to the exact dictionary pages consulted.
          </p>

          <Heading>Source-admission and evidence roles</Heading>
          <p>
            Publicly viewable web pages are not automatically treated as reusable sources. EtymEx
            admits dictionaries only after reviewing reuse licenses, attribution rules, and scope
            boundaries; dictionaries whose terms restrict automated ingestion or public synthesis
            are omitted unless cleared. Full attributions and license links are listed on the{' '}
            <Link href="/faq#attributions" className="link">
              FAQ attributions section
            </Link>
            .
          </p>
          <p>
            Admitted sources are separated by evidence role. Encyclopedic articles (such as
            Wikipedia), community usage notes, and dated historical wordlists supply cultural or
            chronological context only — they can never establish etymological ancestry. Fallback
            lexical APIs supply definitions and pronunciation when direct Wiktionary editions are
            unavailable, but never count as independent etymological corroboration. Likewise,
            component words alone cannot establish the origin of a whole phrase or idiom.
          </p>

          <Heading>Programmatic evidence matching and confidence</Heading>
          <p>
            Before any synthesis occurs, a deterministic parser extracts etymological chains
            directly from the retrieved dictionary prose. After synthesis produces a structured
            ancestry graph, an automated enricher matches each proposed stage back to those scoped
            source chains and assigns programmatic confidence:
          </p>
          <dl className="my-8 space-y-5">
            {CONFIDENCE_LEVELS.map((item) => (
              <div key={item.level}>
                <dt className="italic">{item.level}</dt>
                <dd className="text-base text-muted">{item.description}</dd>
              </div>
            ))}
          </dl>
          <p>
            Reconstructed forms — prefixed with an asterisk (<em>*</em>), such as
            Proto-Indo-European or Proto-Germanic roots — are explicitly flagged as reconstructed
            rather than attested. They represent scholarly inferences derived through the
            comparative method, distinct from directly attested historical spellings and grammatical
            roots (marked <em>√</em> in Sanskrit descriptions).
          </p>

          <Heading>Independent histories, homographs, and disputed origins</Heading>
          <p>
            A single spelling often spans multiple languages or unrelated origins. EtymEx stores one
            durable entry per spelling with independent language tabs, and preserves primary
            dictionary boundaries within each language: distinct homographs, numbered etymology
            sections, and inflected forms remain selectable histories with their own stories,
            lineage trees, and scoped source lists rather than being merged into one composite
            account.
          </p>
          <p>
            When lexicographers disagree — whether over an uncertain early borrowing or a disputed
            Japanese coinage and stratum classification (such as <em>wago</em>, <em>kango</em>,{' '}
            <em>gairaigo</em>, or <em>wasei</em> compounds) — EtymEx preserves the competing
            accounts with attribution instead of flattening them into a single guess.
          </p>

          <Heading>Caching, durability, and freshness</Heading>
          <p>
            Once traced, word entries are stored durably so repeat visits, direct links, and search
            crawlers are served directly from cache without triggering new research or language
            model calls. Entries remain readable indefinitely, carrying their original research
            timestamp and pipeline revision.
          </p>
          <p>
            After 90 days (or following a pipeline revision update), an explicit in-app search or
            the Retrace button refreshes the entry in the background while keeping the saved text
            visible, merging newly refreshed languages with durable prior results.
          </p>

          <Heading>Explore further</Heading>
          <p>
            Browse traced words in the{' '}
            <Link href="/words" className="link">
              word index
            </Link>
            , read our{' '}
            <Link href="/learn/what-is-etymology" className="link">
              introduction to etymology
            </Link>
            , or check the{' '}
            <Link href="/faq" className="link">
              frequently asked questions
            </Link>
            .
          </p>
        </article>
      </PageFrame>
    </>
  )
}
