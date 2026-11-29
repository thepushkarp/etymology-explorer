import type { LanguageCode } from '@/lib/languages'
import { sourceLabel } from '@/lib/sourceLabels'
import type { SourceReference } from '@/lib/types'
import { Section } from './Section'
import { SourceIcon } from '@/components/SourceIcon'

function groupByOrigin(sources: SourceReference[]) {
  const groups = new Map<string, SourceReference[]>()
  for (const source of sources) {
    groups.set(source.name, [...(groups.get(source.name) ?? []), source])
  }
  return [...groups.entries()]
    .map(([name, entries]) => ({ label: sourceLabel(name), entries }))
    .sort((a, b) => a.label.localeCompare(b.label))
}

export function SourcesSection({ sources }: { sources: SourceReference[] }) {
  if (sources.length === 0) return null
  const jmdict = sources.find(
    (source) => source.license && (source.name === 'jmdict' || source.sourceFamily === 'jmdict')
  )
  const merriamWebster = sources.some(
    (source) => source.name === 'merriamWebster' || source.sourceFamily === 'merriamWebster'
  )
  const freeDictionary = sources.some((source) => source.name === 'multilingualDictionary')
  return (
    <Section id="entry-sources" title="Sources">
      <ul className="space-y-2 text-sm">
        {groupByOrigin(sources).map(({ label, entries }) => (
          <li key={label} className="flex flex-col gap-1 sm:flex-row sm:gap-6">
            <span className="flex w-32 shrink-0 items-center gap-1.5 text-muted">
              <SourceIcon source={entries[0].name} />
              {label}
            </span>
            <span className="font-serif text-ink">
              {entries.map((source, index) => (
                <span key={`${source.word}-${source.url}-${index}`}>
                  {index > 0 && ', '}
                  {source.url ? (
                    <a href={source.url} target="_blank" rel="noopener noreferrer" className="link">
                      {source.word || label}
                    </a>
                  ) : (
                    <span>{source.word || label}</span>
                  )}
                </span>
              ))}
            </span>
          </li>
        ))}
      </ul>
      {merriamWebster && (
        <div className="mt-5 flex items-center gap-3 text-sm text-muted">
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
            Etymologies, first-known-use dates, and definitions include material from{' '}
            <a
              href="https://www.merriam-webster.com/"
              target="_blank"
              rel="noopener noreferrer"
              className="link"
            >
              Merriam-Webster&apos;s Collegiate<sup>®</sup> Dictionary
            </a>{' '}
            (Merriam-Webster Inc.).
          </p>
        </div>
      )}
      {freeDictionary && (
        <p className="mt-4 text-sm text-muted">
          Lexical fallback data via{' '}
          <a
            href="https://freedictionaryapi.com/"
            target="_blank"
            rel="noopener noreferrer"
            className="link"
          >
            FreeDictionaryAPI.com
          </a>
          , sourced from Wiktionary under{' '}
          <a
            href="https://creativecommons.org/licenses/by-sa/4.0/"
            target="_blank"
            rel="noopener noreferrer"
            className="link"
          >
            CC BY-SA 4.0
          </a>
          .
        </p>
      )}
      {jmdict && (
        <p className="mt-4 text-sm text-muted">
          JMdict data by the{' '}
          <a
            href="https://www.edrdg.org/"
            target="_blank"
            rel="noopener noreferrer"
            className="link"
          >
            Electronic Dictionary Research and Development Group (EDRDG)
          </a>
          , used under{' '}
          <a
            href="https://creativecommons.org/licenses/by-sa/4.0/"
            target="_blank"
            rel="noopener noreferrer"
            className="link"
          >
            CC BY-SA 4.0
          </a>
          .
        </p>
      )}
    </Section>
  )
}

const SCHOLARLY_REFERENCES: Partial<Record<LanguageCode, Array<{ label: string; url: string }>>> = {
  it: [
    { label: 'TLIO', url: 'https://tlio.ovi.cnr.it/TLIO/' },
    { label: 'GDLI / ArchiDATA', url: 'https://www.gdli.it/' },
    { label: 'Treccani', url: 'https://www.treccani.it/vocabolario/' },
  ],
  es: [
    { label: 'RAE DLE', url: 'https://dle.rae.es/' },
    { label: 'RAE DHLE', url: 'https://www.rae.es/dhle/' },
  ],
  fr: [
    { label: 'TLFi', url: 'https://www.cnrtl.fr/definition/' },
    { label: 'TLF-Étym', url: 'https://www.atilf.fr/ressources/tlf-etym/' },
    { label: 'DMF', url: 'http://www.atilf.fr/dmf/' },
    { label: 'DÉRom', url: 'http://www.atilf.fr/DERom/' },
  ],
  pt: [
    { label: 'DELPo', url: 'https://delpo.prp.usp.br/' },
    { label: 'Priberam', url: 'https://dicionario.priberam.org/' },
    { label: 'Academia das Ciências de Lisboa', url: 'https://dicionario.acad-ciencias.pt/' },
  ],
}

/** Reference dictionaries for languages whose scholarly sources the synthesis does not read. */
export function ScholarlyReferences({ language }: { language: LanguageCode }) {
  const references = SCHOLARLY_REFERENCES[language]
  if (!references) return null
  return (
    <Section title="Further scholarly references">
      <p className="text-sm text-muted">
        Reference links only; these dictionaries were not read by the synthesis.
      </p>
      <p className="mt-3 font-serif text-ink">
        {references.map((reference, index) => (
          <span key={reference.label}>
            {index > 0 && ' · '}
            <a href={reference.url} target="_blank" rel="noopener noreferrer" className="link">
              {reference.label}
            </a>
          </span>
        ))}
      </p>
    </Section>
  )
}
