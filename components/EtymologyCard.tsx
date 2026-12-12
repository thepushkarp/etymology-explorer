import { memo, type ReactNode } from 'react'
import type { EtymologyEntry } from '@/lib/types'
import { splitOriginStory } from '@/lib/originLead'
import { StoryText } from '@/components/etymology-card/StoryText'
import { AncestryTree } from './AncestryTree'
import { ContextSection } from './etymology-card/ContextSection'
import { EntryHeader } from './etymology-card/EntryHeader'
import { ExamplesList } from './etymology-card/ExamplesSection'
import { KinSection } from './etymology-card/KinSection'
import { ModernUsageSection } from './etymology-card/ModernUsageSection'
import { RelatedWordsSection } from './etymology-card/RelatedWordsSection'
import { LineageSkeleton, Section, Skeleton } from './etymology-card/Section'
import { ScholarlyReferences, SourcesSection } from './etymology-card/SourcesSection'
import { UsageSection } from './etymology-card/UsageSection'

interface EtymologyCardProps {
  result: EtymologyEntry
  /** Streaming: sections that have not arrived yet render as placeholders. */
  pending?: boolean
  usageUnavailable?: boolean
  actions?: ReactNode
  navigation?: ReactNode
  subheader?: ReactNode
  pronunciationWord?: string
  /** Saved entries show when they were traced. */
  tracedAt?: string
  /** Saved-corpus sections (reverse relationships, sibling languages) placed after the kin. */
  corpusSections?: ReactNode
}

export const EtymologyCard = memo(function EtymologyCard({
  result,
  pending = false,
  usageUnavailable = false,
  actions,
  navigation,
  subheader,
  pronunciationWord,
  tracedAt,
  corpusSections,
}: EtymologyCardProps) {
  const hasAncestry = result.ancestryGraph.branches.length > 0
  const { lead, rest } = splitOriginStory(result.lore)
  const wikipedia = result.rawSources?.wikipedia

  return (
    <article aria-busy={pending}>
      <EntryHeader
        result={result}
        actions={actions}
        navigation={navigation}
        lead={lead}
        subheader={subheader}
        pending={pending}
        pronunciationWord={pronunciationWord}
        tracedAt={tracedAt}
      />

      {(hasAncestry || pending) && (
        <Section id="entry-ancestry" title="Lineage">
          {hasAncestry ? (
            <AncestryTree
              graph={result.ancestryGraph}
              word={result.word}
              language={result.language}
              definition={result.definition}
              transliteration={result.transliteration}
            />
          ) : (
            <LineageSkeleton />
          )}
        </Section>
      )}

      {(rest || (pending && !lead)) && (
        <Section id="entry-story" title="The story">
          {rest ? (
            <StoryText text={rest} />
          ) : (
            <Skeleton widths={['w-full', 'w-11/12', 'w-full', 'w-3/5']} />
          )}
        </Section>
      )}

      {(result.examples?.length || pending) && (
        <Section id="entry-examples" title="In use">
          {result.examples?.length ? (
            <ExamplesList examples={result.examples} language={result.language} />
          ) : (
            <Skeleton widths={['w-10/12', 'w-8/12']} />
          )}
        </Section>
      )}

      <UsageSection ngram={result.ngram} unavailable={usageUnavailable} />

      {result.modernUsage?.hasSlangMeaning && (
        <ModernUsageSection modernUsage={result.modernUsage} />
      )}

      {/* Suggestion strings carry no language identity: English entries link
          them to English pages, and other languages show only suggestions that a
          saved entry in the same language corroborates. */}
      {result.suggestions && (
        <RelatedWordsSection suggestions={result.suggestions} language={result.language} />
      )}

      <KinSection roots={result.roots} language={result.language} />

      {corpusSections}

      {wikipedia && (
        <ContextSection
          extract={wikipedia}
          url={result.sources.find((source) => source.name === 'wikipedia')?.url}
        />
      )}

      <SourcesSection sources={result.sources} />

      {!pending && <ScholarlyReferences language={result.language} />}
    </article>
  )
})
