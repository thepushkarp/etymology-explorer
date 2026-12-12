import { Fragment, type ReactNode } from 'react'
import type { EtymologyEntry } from '@/lib/types'
import { LANGUAGES, languageFromName, type EtymologyStratum } from '@/lib/languages'
import { PronunciationButton } from '../PronunciationButton'
import { Skeleton } from './Section'
import { emphasize, FormText } from './StoryText'
import { pronunciationSegments } from '@/lib/pronunciation'

interface EntryHeaderProps {
  result: EtymologyEntry
  actions?: ReactNode
  navigation?: ReactNode
  lead?: string
  subheader?: ReactNode
  pending?: boolean
  pronunciationWord?: string
  /** When the saved entry was traced; shown as a quiet dated line. */
  tracedAt?: string
}

const TRACED_DATE_FORMAT = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  timeZone: 'UTC',
})

/** UTC so the server and the hydrating client always print the same day. */
export function tracedDate(tracedAt: string | undefined): string | undefined {
  const time = tracedAt ? Date.parse(tracedAt) : NaN
  return Number.isFinite(time) && time > 0 ? TRACED_DATE_FORMAT.format(time) : undefined
}

const STRATUM_LABELS: Record<EtymologyStratum, string> = {
  wago: 'Wago · native Japanese',
  kango: 'Kango · Sino-Japanese',
  gairaigo: 'Gairaigo · loanword',
  'wasei-eigo': 'Wasei-eigo · Japanese coinage from English',
  'wasei-kango': 'Wasei-kango · Japanese coinage from Chinese elements',
  hybrid: 'Hybrid',
}

export function EntryHeader({
  result,
  actions,
  navigation,
  lead,
  subheader,
  pending,
  pronunciationWord,
  tracedAt,
}: EntryHeaderProps) {
  const traced = pending ? undefined : tracedDate(tracedAt)
  const partsOfSpeech = [...new Set(result.partsOfSpeech?.map((part) => part.pos) ?? [])]
  const spokenWord = pronunciationWord ?? result.word
  const supportsIpaSpeech =
    languageFromName(LANGUAGES[result.language].ttsLanguageCode ?? '') === result.language
  const pronunciationParts = supportsIpaSpeech
    ? pronunciationSegments(result.pronunciation ?? '')
    : []
  const firstIpaIndex = pronunciationParts.findIndex((segment) => Boolean(segment.ipa))
  const spellings = [
    ...new Set(
      result.spellingVariants
        ?.filter((variant) => !variant.entryOnly)
        .map((variant) => variant.word)
    ),
  ]

  return (
    <header>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-2">
        <h1
          lang={result.language}
          dir="auto"
          className="min-w-0 break-words font-serif text-[clamp(2.75rem,11vw,4.5rem)] leading-none tracking-tight text-ink"
        >
          {result.sourceTitle ?? result.word}
        </h1>
        {actions && <div className="ml-auto self-center">{actions}</div>}
      </div>

      <p className="mt-4 flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 text-muted">
        {result.transliteration && (
          <span lang="en" dir="ltr" className="font-serif">
            {result.transliteration}
          </span>
        )}
        {result.pronunciation &&
          (firstIpaIndex !== -1 ? (
            <span lang="en" dir="ltr" className="font-serif">
              {pronunciationParts.map((segment, index) =>
                segment.ipa ? (
                  <span
                    key={`${index}-${segment.ipa}`}
                    className="inline-flex items-center gap-1.5"
                  >
                    {segment.text}
                    <PronunciationButton
                      word={spokenWord}
                      language={result.language}
                      ipa={segment.ipa}
                      hotkey={index === firstIpaIndex}
                    />
                  </span>
                ) : (
                  <Fragment key={index}>{segment.text}</Fragment>
                )
              )}
            </span>
          ) : (
            <span lang="en" dir="ltr" className="inline-flex items-center gap-1.5 font-serif">
              {result.pronunciation}
              <PronunciationButton word={spokenWord} language={result.language} hotkey />
            </span>
          ))}
        {partsOfSpeech.length > 0 && (
          <span className="font-serif italic">{partsOfSpeech.join(', ')}</span>
        )}
        {result.stratum && <span className="label">{STRATUM_LABELS[result.stratum]}</span>}
      </p>

      {navigation}
      {spellings.length > 0 && (
        <p className="mt-3 text-sm text-muted">
          Also written <bdi lang={result.language}>{spellings.join(', ')}</bdi>.
        </p>
      )}
      {(lead || result.definition || result.formOf) && (
        <div id="entry-origin" lang="en" dir="ltr" className="mt-5 max-w-prose">
          <p className="font-serif text-lg leading-[1.75] text-ink">
            {emphasize(lead || result.definition)}
          </p>
          {!lead && result.formOf && (
            <p className="mt-2 font-serif">
              A grammatical form of <FormText text={result.formOf.word} />.
            </p>
          )}
          {!lead && !result.formOf && !pending && !result.ancestryGraph.branches.length && (
            <p className="mt-2 text-sm text-muted">
              {result.originCoverage?.sources.some((row) =>
                ['blocked', 'unavailable', 'budget_skipped'].includes(row.status)
              )
                ? 'Some sources could not be loaded. No origin account is available for this meaning.'
                : 'No origin account is available for this meaning.'}
            </p>
          )}
          {result.sources.some((source) => source.url) && (
            <a href="#entry-sources" className="link mt-2 inline-block text-sm text-muted">
              Sources for this meaning
            </a>
          )}
        </div>
      )}
      {!lead && !result.definition && pending && (
        <div className="mt-5">
          <Skeleton widths={['w-11/12', 'w-2/3']} />
        </div>
      )}
      {subheader}
      {traced && (
        <p className="mt-3 text-xs text-muted">
          Traced <time dateTime={new Date(Date.parse(tracedAt!)).toISOString()}>{traced}</time>
        </p>
      )}
    </header>
  )
}
