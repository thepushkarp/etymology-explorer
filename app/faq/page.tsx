import type { Metadata } from 'next'
import { faqs } from '@/data/faq'
import { PageFrame } from '@/components/PageFrame'
import { FaqAccordion } from '@/components/FaqAccordion'
import { FaqSchema } from '@/components/FaqSchema'

export const metadata: Metadata = {
  title: 'Frequently Asked Questions',
  description:
    'Common questions about etymology, word origins, and how to use EtymEx. Learn what etymology is, how words change over time, and more.',
  alternates: {
    canonical: '/faq',
  },
  openGraph: {
    title: 'FAQ - EtymEx',
    description: 'Common questions about etymology, word origins, and how to use EtymEx.',
    url: '/faq',
  },
}

export default function FaqPage() {
  return (
    <>
      <FaqSchema faqs={faqs} />
      <PageFrame title="Questions" subtitle="Short answers about words and how EtymEx traces them.">
        <FaqAccordion faqs={faqs} />
        <section
          id="attributions"
          className="animate-rise mt-16 scroll-mt-8 border-t border-rule pt-10"
        >
          <h2 className="label mb-6">Sources &amp; attributions</h2>
          <div className="space-y-5 text-sm leading-relaxed text-muted">
            <div className="flex items-start gap-4">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/source-icons/merriam-webster-light.png"
                alt="Merriam-Webster logo"
                width={50}
                height={50}
                loading="lazy"
                decoding="async"
                className="size-[50px] shrink-0 object-contain dark:hidden"
              />
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/source-icons/merriam-webster-dark.png"
                alt="Merriam-Webster logo"
                width={50}
                height={50}
                loading="lazy"
                decoding="async"
                className="hidden size-[50px] shrink-0 object-contain dark:block"
              />
              <p>
                English etymologies, first-known-use dates, and definitions include material from{' '}
                <a
                  href="https://www.merriam-webster.com/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="link"
                >
                  Merriam-Webster&apos;s Collegiate<sup>®</sup> Dictionary
                </a>{' '}
                by Merriam-Webster Inc., accessed via the{' '}
                <a
                  href="https://dictionaryapi.com/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="link"
                >
                  Merriam-Webster Dictionary API
                </a>
                .
              </p>
            </div>
            <p>
              Lexical fallback data is provided by{' '}
              <a
                href="https://freedictionaryapi.com/"
                target="_blank"
                rel="noopener noreferrer"
                className="link"
              >
                FreeDictionaryAPI.com
              </a>{' '}
              (sourced from{' '}
              <a
                href="https://en.wiktionary.org/"
                target="_blank"
                rel="noopener noreferrer"
                className="link"
              >
                Wiktionary
              </a>{' '}
              under{' '}
              <a
                href="https://creativecommons.org/licenses/by-sa/4.0/"
                target="_blank"
                rel="noopener noreferrer"
                className="link"
              >
                CC BY-SA 4.0
              </a>
              ).
            </p>
            <p>
              Japanese supplementary lexical entries use JMdict data by the{' '}
              <a
                href="https://www.edrdg.org/"
                target="_blank"
                rel="noopener noreferrer"
                className="link"
              >
                Electronic Dictionary Research and Development Group (EDRDG)
              </a>{' '}
              under{' '}
              <a
                href="https://creativecommons.org/licenses/by-sa/4.0/"
                target="_blank"
                rel="noopener noreferrer"
                className="link"
              >
                CC BY-SA 4.0
              </a>
              , and historical Japanese annotations use released{' '}
              <a
                href="https://www2.ninjal.ac.jp/textdb_dataset/en/"
                target="_blank"
                rel="noopener noreferrer"
                className="link"
              >
                NINJAL
              </a>{' '}
              and{' '}
              <a
                href="https://oncoj.ninjal.ac.jp/"
                target="_blank"
                rel="noopener noreferrer"
                className="link"
              >
                Oxford–NINJAL Corpus of Old Japanese
              </a>{' '}
              datasets under{' '}
              <a
                href="https://creativecommons.org/licenses/by/4.0/"
                target="_blank"
                rel="noopener noreferrer"
                className="link"
              >
                CC BY 4.0
              </a>
              .
            </p>
          </div>
        </section>
      </PageFrame>
    </>
  )
}
