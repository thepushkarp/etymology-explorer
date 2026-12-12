'use client'

import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { WordLink } from '@/components/WordLink'
import { EtymologyCard } from '@/components/EtymologyCard'
import { EntryHeader } from '@/components/etymology-card/EntryHeader'
import { EntryNavigation } from '@/components/EntryNavigation'
import {
  getCompletedEntry,
  noCompletedEntry,
  subscribeCompletedEntries,
} from '@/lib/completedEntries'
import { entryNavigation } from '@/lib/entryNavigation'
import { entryPagePath, type EntrySelection } from '@/lib/entrySelection'
import { useLookupGroup } from '@/lib/hooks/useLookupGroup'
import { useEntrySelection } from '@/lib/hooks/useEntrySelection'
import { ScriptLinks } from '@/components/ScriptLinks'
import { ShareButton } from '@/components/ShareButton'
import { TraceStatus } from '@/components/TraceStatus'
import { useNgram } from '@/lib/hooks/useNgram'
import { useStreamingEtymology } from '@/lib/hooks/useStreamingEtymology'
import { scheduleTraceIntent } from '@/lib/traceIntent'
import { lookupGroupForWord } from '@/lib/lookupGroups'
import { LANGUAGES, type LanguageCode } from '@/lib/languages'
import { historyEntry } from '@/lib/resultHistories'
import { spellingPronunciation } from '@/lib/scriptTargets'
import { toPartialResult } from '@/lib/streamReducer'
import { recentSearchPreview } from '@/lib/recentSearchPreview'
import { canonicalizeWord } from '@/lib/validation'
import { gateWordLink, type PublishedTargets } from '@/lib/wordLinks'
import { PublishedTargetsProvider, usePublishedTargets } from '@/components/PublishedTargets'
import { Section } from '@/components/etymology-card/Section'
import type {
  EntrySpelling,
  EtymologyResult,
  LanguageFailure,
  LookupGroup,
  WordEntry,
} from '@/lib/types'

export interface ReverseRelatedWord {
  word: string
  language: LanguageCode
}

interface EntryViewProps {
  entry: WordEntry
  language?: LanguageCode
  /** Resolved primary published language for bare /word/{word} canonical routing. */
  primaryLanguage?: LanguageCode
  stale?: boolean
  lookupGroup?: LookupGroup
  selection?: EntrySelection
  traceAlternatives?: boolean
  /** One server-side published-corpus lookup for the entry's link targets. */
  publishedTargets?: PublishedTargets
  /** Saved entries whose attested ancestry passes through this word in `language`. */
  reverseRelated?: ReverseRelatedWord[]
  /** Bare /word/{word} pages summarize the entry's other languages. */
  languageSummaries?: boolean
}

export function EntryView({ publishedTargets, ...props }: EntryViewProps) {
  return (
    <PublishedTargetsProvider targets={publishedTargets}>
      <EntryViewContent {...props} />
    </PublishedTargetsProvider>
  )
}

function EntryViewContent({
  entry,
  language,
  primaryLanguage,
  stale = false,
  selection: initialSelection,
  lookupGroup,
  traceAlternatives = false,
  reverseRelated,
  languageSummaries = false,
}: Omit<EntryViewProps, 'publishedTargets'>) {
  const { progress, search } = useStreamingEtymology(undefined, entry.word, lookupGroup, language)
  const [backgroundWord, setBackgroundWord] = useState<string>()
  const [retryLanguage, setRetryLanguage] = useState<LanguageCode>()
  const completed = useSyncExternalStore(
    subscribeCompletedEntries,
    () => getCompletedEntry(entry.word, language),
    noCompletedEntry
  )
  const displayed =
    progress.result ??
    (completed && completed.word === entry.word && completed.tracedAt >= entry.tracedAt
      ? completed
      : entry)
  const selection = useEntrySelection(displayed.word, language, initialSelection)
  const defaultLanguage = primaryLanguage ?? displayed.languages[0]
  const selected = selection.language ?? language ?? defaultLanguage
  const result = selected ? displayed.entries[selected] : undefined
  const [explicitSearch, setExplicitSearch] = useState<{ word: string; lookup: string }>()
  // Retained same-page state must not reauthorize a consumed search on Back.
  if (
    explicitSearch &&
    (explicitSearch.word !== displayed.word ||
      explicitSearch.lookup !== (selection.lookup ?? displayed.word))
  ) {
    setExplicitSearch(undefined)
  }
  const intentWord =
    selection.lookup && lookupGroupForWord(selection.lookup, lookupGroup)
      ? selection.lookup
      : entry.word
  const related = useLookupGroup({
    word: displayed.word,
    initial: lookupGroup,
    entry: displayed,
    lookup: selection.lookup,
    activity:
      (explicitSearch?.word === displayed.word &&
        explicitSearch.lookup === (selection.lookup ?? displayed.word)) ||
      ((traceAlternatives || progress.result) && !selection.lookup)
        ? 'trace'
        : progress.result
          ? 'refresh'
          : undefined,
  })
  const { group, preview } = related
  const histories =
    preview?.word === displayed.word && preview.language === selected
      ? preview.histories
      : undefined
  const selectedPreview = histories?.find((h) => h.id === selection.historyId)
  const navigation = useMemo(
    () =>
      entryNavigation({
        word: displayed.word,
        language: selected,
        entry: displayed,
        group,
        selection,
        otherScripts: displayed.otherScripts,
        histories: histories ?? result?.histories,
      }),
    [displayed, selected, group, selection, histories, result?.histories]
  )
  const { historyId } = navigation
  const failure = selected ? displayed.failedLanguages?.[selected] : undefined
  const spellings = useMemo(
    () => displayed.spellings?.filter((spelling) => spelling.language === selected) ?? [],
    [displayed.spellings, selected]
  )

  const recovering = progress.status === 'loading' && retryLanguage === selected
  const background = backgroundWord === displayed.word && progress.status === 'loading'
  const showProgress =
    progress.status === 'loading' && !background && (!retryLanguage || recovering)

  useEffect(() => {
    // A server default redirect retains the validated lookup owner. Meaning
    // links consume no new search intent, so only an explicit search starts the batch.
    return scheduleTraceIntent(intentWord, undefined, (_, hint) => {
      setExplicitSearch({ word: entry.word, lookup: intentWord })
      if (stale && result && !failure && displayed === entry && progress.status !== 'loading') {
        setBackgroundWord(entry.word)
        search(entry.word, hint, { refresh: true })
      }
    })
  }, [entry, intentWord, stale, result, failure, displayed, progress.status, search])

  const navigationRow = <EntryNavigation model={navigation} />
  const notices = (
    <>
      {related.loading && (
        <p role="status" className="mt-3 text-sm text-muted">
          {related.status ?? 'Checking related entries…'}
        </p>
      )}
      {related.error && (
        <p role="status" className="mt-3 text-sm text-muted">
          {related.error}{' '}
          <button type="button" className="link" onClick={related.retry}>
            Retry
          </button>
        </p>
      )}
      {group && !group.choices.length && !related.loading && !related.error && (
        <button type="button" className="link mt-3 text-sm text-muted" onClick={related.retry}>
          Check related entries
        </button>
      )}
    </>
  )
  const recovery = failure && (
    <FailedLanguage
      key={`${selected}:${failure.retryAt}`}
      language={selected}
      failure={failure}
      busy={progress.status === 'loading'}
      loading={recovering}
      error={progress.status === 'error' ? progress.error?.message : undefined}
      onRetry={() => {
        setBackgroundWord(undefined)
        setRetryLanguage(selected)
        search(displayed.word, selected, { refresh: true })
      }}
    />
  )
  const actions = (
    <div className="flex items-center gap-4">
      {stale && !progress.result && (
        <button
          type="button"
          className="link text-sm text-muted"
          disabled={progress.status === 'loading'}
          onClick={() => {
            setBackgroundWord(undefined)
            setRetryLanguage(undefined)
            search(entry.word, selected, { refresh: true })
          }}
        >
          {progress.status === 'loading' ? 'Retracing…' : 'Retrace'}
        </button>
      )}
      <ShareButton />
    </div>
  )
  if (navigation.defaultTarget && !selection.historyId && progress.status !== 'loading') {
    const target = navigation.defaultTarget
    return (
      <OpenDefaultEntry href={entryPagePath(target.word, target.language, target)}>
        <EntryHeader
          result={toPartialResult(displayed.word, {}, selected)}
          navigation={navigationRow}
          subheader={notices}
          actions={actions}
          pending
        />
      </OpenDefaultEntry>
    )
  }
  if (selectedPreview)
    return (
      <EtymologyCard
        result={toPartialResult(displayed.word, selectedPreview, selected)}
        navigation={navigationRow}
        subheader={notices}
        actions={actions}
      />
    )
  if (!result || navigation.unresolved) {
    return (
      <EntryHeader
        actions={actions}
        navigation={navigationRow}
        result={toPartialResult(displayed.word, {}, selected)}
        subheader={
          <>
            {notices}
            {navigation.unresolved ? (
              <div className="mt-8">
                <p role="status" className="font-serif italic text-muted">
                  This reading is not available in the saved entry.
                </p>
                <WordLink
                  word={displayed.word}
                  language={selected}
                  className="link mt-4 inline-block text-sm text-muted"
                >
                  View all entries for {displayed.word}
                </WordLink>
              </div>
            ) : failure ? (
              recovery
            ) : (
              <p role="status" className="mt-8 font-serif italic text-muted">
                {progress.byLanguage[selected]?.error ??
                  (selected &&
                  displayed.incomplete &&
                  !displayed.attemptedLanguages?.includes(selected)
                    ? `The ${LANGUAGES[selected].englishName} entry is temporarily unavailable. Try again later.`
                    : selected
                      ? `No supported ${LANGUAGES[selected].englishName} entry was found for “${displayed.word}”.`
                      : `No supported entry was found for “${displayed.word}”.`)}
              </p>
            )}
            {showProgress && <TraceStatus progress={progress} language={selected} />}
          </>
        }
      />
    )
  }

  return (
    <FinishedLanguage
      key={`${result.language}:${result.primaryHistoryId}`}
      result={result}
      historyId={historyId!}
      grouped={navigation.grouped}
      navigation={navigationRow}
      spellings={spellings}
      tracedAt={displayed.tracedAt}
      corpusSections={
        <>
          {selected === (language ?? defaultLanguage) && reverseRelated?.length ? (
            <ReverseRelatedSection words={reverseRelated} />
          ) : null}
          {languageSummaries && selected === defaultLanguage && (
            <LanguageSummaries entry={displayed} current={selected} />
          )}
        </>
      }
      subheader={
        <>
          {notices}
          {recovery}
          {spellings.length > 0 && (
            <p className="mt-3 flex flex-wrap items-baseline gap-x-4 gap-y-2 text-sm text-muted">
              <span>Also written</span>
              {spellings.map((spelling) => (
                <span key={spelling.word}>
                  <WordLink
                    word={displayed.word}
                    language={spelling.language}
                    historyId={historyId}
                    lookup={group?.reading}
                    lang={spelling.language}
                    className="link font-serif text-ink"
                  >
                    {spelling.word}
                  </WordLink>
                  {spelling.kind === 'misspelling' && ' (misspelling)'}
                  {spelling.kind === 'romanization' && ' (rōmaji)'}
                </span>
              ))}
            </p>
          )}
          {showProgress && <TraceStatus progress={progress} language={selected} />}
        </>
      }
      actions={actions}
      status={progress.status === 'error' && !failure ? progress.error?.message : undefined}
    />
  )
}

function OpenDefaultEntry({ href, children }: { href: string; children: ReactNode }) {
  const router = useRouter()
  useEffect(() => {
    router.replace(href, { scroll: false })
  }, [router, href])
  return children
}

/** The first sentence of a saved teaser, so each sibling language reads as one line. */
function firstSentence(text: string): string {
  const match = text.match(/^.+?[.!?](?=\s|$)/u)
  return (match?.[0] ?? text).trim()
}

function LanguageSummaries({ entry, current }: { entry: WordEntry; current: LanguageCode }) {
  const targets = usePublishedTargets()
  const siblings = entry.languages.flatMap((code) => {
    if (code === current || !entry.entries[code]) return []
    const teaser = recentSearchPreview({ ...entry, languages: [code] })?.teaser
    const link = gateWordLink(targets, entry.word, code, { qualify: true })
    return link ? [{ code, teaser: teaser ? firstSentence(teaser) : undefined, link }] : []
  })
  if (!siblings.length) return null

  return (
    <Section id="entry-languages" title="Also in other languages">
      <ul className="space-y-4">
        {siblings.map(({ code, teaser, link }) => (
          <li key={code} className="flex flex-col gap-1 sm:flex-row sm:gap-6">
            <span className="w-32 shrink-0 text-sm text-muted">{LANGUAGES[code].englishName}</span>
            <span className="max-w-prose font-serif leading-relaxed text-ink">
              <WordLink
                word={entry.word}
                language={code}
                lang={code}
                rel={link.rel}
                className="link text-ink"
              >
                <bdi lang={code} dir={LANGUAGES[code].direction}>
                  {entry.word}
                </bdi>
              </WordLink>
              {teaser && (
                <span lang="en" dir="ltr" className="text-muted">
                  {' '}
                  — {teaser}
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </Section>
  )
}

function ReverseRelatedSection({ words }: { words: ReverseRelatedWord[] }) {
  const targets = usePublishedTargets()
  return (
    <Section id="entry-descendants" title="Words tracing back to this form">
      <ul className="flex flex-wrap gap-x-6 gap-y-2 font-serif text-ink">
        {words.map(({ word, language }) => {
          const key = canonicalizeWord(word)
          const rawPublished = targets && Object.hasOwn(targets, key) ? targets[key] : undefined
          const published = Array.isArray(rawPublished) ? rawPublished : undefined
          const linkLanguage = published?.[0] === language ? undefined : language
          return (
            <li key={`${language}:${word}`}>
              <WordLink word={word} language={linkLanguage} lang={language}>
                <bdi lang={language} dir={LANGUAGES[language].direction}>
                  {word}
                </bdi>
              </WordLink>{' '}
              <span className="text-sm text-muted">{LANGUAGES[language].englishName}</span>
            </li>
          )
        })}
      </ul>
    </Section>
  )
}

function FailedLanguage({
  language,
  failure,
  busy,
  loading,
  error,
  onRetry,
}: {
  language: LanguageCode
  failure: LanguageFailure
  busy: boolean
  loading: boolean
  error?: string
  onRetry: () => void
}) {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const remaining = Date.parse(failure.retryAt) - Date.now()
    // The timer only enables a human action; it never starts a trace.
    const timer = window.setTimeout(() => setReady(true), Math.max(0, remaining))
    return () => window.clearTimeout(timer)
  }, [failure.retryAt])

  return (
    <div className="mt-8">
      <p role="status" className="font-serif italic text-muted">
        {error ?? failure.message}
      </p>
      {!ready && (
        <p className="mt-3 text-sm text-muted">
          You can retry after{' '}
          <time dateTime={failure.retryAt}>{new Date(failure.retryAt).toUTCString()}</time>.
        </p>
      )}
      <button
        type="button"
        className="link mt-4 text-sm text-muted disabled:cursor-wait disabled:no-underline"
        disabled={!ready || busy}
        onClick={onRetry}
      >
        {loading
          ? `Retrying ${LANGUAGES[language].englishName}…`
          : `Retry ${LANGUAGES[language].englishName}`}
      </button>
    </div>
  )
}

function FinishedLanguage({
  navigation,
  result,
  subheader,
  actions,
  status,
  spellings,
  historyId,
  grouped,
  tracedAt,
  corpusSections,
}: {
  result: EtymologyResult
  navigation: ReactNode
  subheader: ReactNode
  actions: ReactNode
  status?: string
  spellings: EntrySpelling[]
  historyId: string
  grouped: boolean
  tracedAt?: string
  corpusSections?: ReactNode
}) {
  const ngram = useNgram(result.word, result.language)
  const display = useMemo(
    () => ({
      ...historyEntry(result, historyId),
      ngram: ngram.status === 'ready' ? ngram.data : undefined,
    }),
    [result, ngram, historyId]
  )

  return (
    <EtymologyCard
      result={display}
      navigation={navigation}
      pronunciationWord={
        result.histories.length === 1
          ? spellingPronunciation(result.language, spellings)
          : undefined
      }
      usageUnavailable={ngram.status === 'unavailable'}
      actions={actions}
      tracedAt={tracedAt}
      corpusSections={corpusSections}
      subheader={
        <>
          {subheader}
          {status && (
            <p role="status" className="mt-4 text-sm text-muted">
              {status}
            </p>
          )}
          {!grouped && (
            <ScriptLinks
              heading="Other written forms"
              targets={display.counterparts?.filter(
                (target) =>
                  !spellings.some(
                    (spelling) =>
                      spelling.word === target.word && spelling.language === target.language
                  )
              )}
            />
          )}
        </>
      }
    />
  )
}
