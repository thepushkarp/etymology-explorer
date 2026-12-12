import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { EtymologyCard } from './EtymologyCard'
import { PublishedTargetsProvider } from './PublishedTargets'
import { FormText } from './etymology-card/StoryText'
import type { EtymologyEntry } from '@/lib/types'

function result(language: 'en' | 'it'): EtymologyEntry {
  return {
    language,
    word: 'fede',
    pronunciation: '/ˈfe.de/',
    definition: 'faith',
    roots: [{ root: 'fides', origin: 'Latin', meaning: 'faith', relatedWords: ['fidelity'] }],
    ancestryGraph: { branches: [] },
    lore: 'A history of trust.',
    sources: [],
  }
}

describe('EtymologyCard', () => {
  test('shows missing origin evidence under the definition, without an empty lineage section', () => {
    const entry = { ...result('it'), lore: '', roots: [], rawSources: { dateAttested: '1400' } }
    const markup = renderToStaticMarkup(<EtymologyCard result={entry} />)
    expect(markup).toContain('No origin account is available for this meaning.')
    expect(markup).not.toContain('first attested')
    expect(markup).not.toContain('id="entry-ancestry"')
    expect(renderToStaticMarkup(<EtymologyCard result={entry} pending />)).not.toContain(
      'No origin account'
    )
    const form = renderToStaticMarkup(
      <EtymologyCard result={{ ...entry, formOf: { word: 'fidare', language: 'it' } }} />
    )
    expect(form).toContain('A grammatical form of')
    expect(form).not.toContain('No origin account')
  })

  test('marks unknown Han and kana forms by script while preserving supplied languages', () => {
    const markup = renderToStaticMarkup(
      <>
        <FormText text="山" />
        <FormText text="やま" />
        <FormText text="パン" />
        <FormText text="山" language="zh" />
      </>
    )
    expect(markup).toContain('<bdi lang="und-Hani" dir="auto">山</bdi>')
    expect(markup).toContain('<bdi lang="und-Hira" dir="auto">やま</bdi>')
    expect(markup).toContain('<bdi lang="und-Kana" dir="auto">パン</bdi>')
    expect(markup).toContain('<bdi lang="zh" dir="auto">山</bdi>')
  })

  test('formats the story as paragraphs with italic forms', () => {
    const entry = {
      ...result('en'),
      lore: 'From *fides*.\n\nFrom *bher-; **faith** remains *unfinished.',
    }
    const markup = renderToStaticMarkup(<EtymologyCard result={entry} />)
    expect(markup).toContain('>From <em><bdi lang="und" dir="auto">fides</bdi></em>.</p>')
    expect(markup).toContain('<p>From *bher-; **faith** remains *unfinished.</p>')
    expect(markup.indexOf('id="entry-origin"')).toBeLessThan(markup.indexOf('id="entry-story"'))
    expect(markup.split('From <em><bdi lang="und" dir="auto">fides</bdi>').slice(1)).toHaveLength(1)
    expect(markup).not.toContain('<strong>')
  })

  test('links English kin to word pages', () => {
    const markup = renderToStaticMarkup(<EtymologyCard result={result('en')} />)
    expect(markup).toContain('href="/word/fidelity"')
  })

  test('writes other-language entries in English and keeps their untagged kin as plain text', () => {
    const entry = { ...result('it'), suggestions: { synonyms: ['fiducia'] } }
    const markup = renderToStaticMarkup(<EtymologyCard result={entry} />)
    expect(markup).toContain('Words from the same roots')
    expect(markup).toContain('<bdi lang="und" dir="auto">fidelity</bdi>')
    expect(markup).not.toContain('href="/word/fidelity"')
    expect(markup).not.toContain('fiducia')
    expect(markup).toContain('Further scholarly references')
  })

  test('sets usage examples after the story', () => {
    const entry = {
      ...result('en'),
      examples: [{ text: 'She kept *fede* with them.' }, { text: 'A second sentence.' }],
    }
    const markup = renderToStaticMarkup(<EtymologyCard result={entry} />)
    expect(markup.indexOf('id="entry-examples"')).toBeGreaterThan(
      markup.indexOf('id="entry-story"')
    )
    expect(markup).toContain('<em><bdi lang="und" dir="auto">fede</bdi></em>')
    expect(markup).toContain('A second sentence.')
  })

  test('glosses foreign-language examples with their translation', () => {
    const entry = {
      ...result('it'),
      examples: [{ text: 'Ha perso la fede.', translation: 'They lost their faith.' }],
    }
    const markup = renderToStaticMarkup(<EtymologyCard result={entry} />)
    expect(markup).toContain('lang="it"')
    expect(markup).toContain('Ha perso la fede.')
    expect(markup).toContain('They lost their faith.')
  })

  test('isolates native forms within English prose and places romanization beside IPA', () => {
    const entry: EtymologyEntry = {
      ...result('en'),
      language: 'ur',
      word: 'کتاب',
      transliteration: 'kitāb',
      pronunciation: '/kɪ.t̪ɑːb/',
      lore: 'From Persian *کتاب* (kitāb). The Hindi spelling is किताब.',
      roots: [{ root: 'کتاب', origin: 'Persian', meaning: 'book', relatedWords: [] }],
    }
    const markup = renderToStaticMarkup(<EtymologyCard result={entry} />)
    expect(markup).toContain('lang="ur" dir="auto"')
    expect(markup).toContain('<span lang="en" dir="ltr" class="font-serif">kitāb</span>')
    expect(markup.indexOf('>kitāb</span>')).toBeLessThan(markup.indexOf('/kɪ.t̪ɑːb/'))
    expect(markup).toContain('<em><bdi lang="und-Arab" dir="auto">کتاب</bdi></em>')
    expect(markup).toContain('<bdi lang="und-Deva" dir="auto">किताब</bdi>.')
  })

  test('displays a supported Japanese stratum and credits licensed JMdict data', () => {
    const entry: EtymologyEntry = {
      ...result('en'),
      language: 'ja',
      word: '電話',
      stratum: 'wasei-kango',
      transliteration: 'denwa',
      definition: 'telephone',
      roots: [],
      sources: [
        {
          name: 'jmdict',
          sourceFamily: 'jmdict',
          word: '電話',
          url: 'https://jisho.org/search/電話',
          license:
            'JMdict by the Electronic Dictionary Research and Development Group (EDRDG), https://www.edrdg.org/ — CC BY-SA 4.0, https://creativecommons.org/licenses/by-sa/4.0/',
        },
      ],
    }
    const markup = renderToStaticMarkup(<EtymologyCard result={entry} />)
    expect(markup).toContain('lang="ja" dir="auto"')
    expect(markup).toContain('Wasei-kango · Japanese coinage from Chinese elements')
    expect(markup).toContain('href="https://www.edrdg.org/"')
    expect(markup).toContain('href="https://creativecommons.org/licenses/by-sa/4.0/"')
    expect(markup).toContain('CC BY-SA 4.0')
    expect(markup).not.toContain(entry.sources[0].license!)
    expect(markup.match(/Electronic Dictionary Research and Development Group/g)).toHaveLength(1)

    const withoutMetadata = renderToStaticMarkup(
      <EtymologyCard result={{ ...entry, stratum: undefined, sources: [] }} />
    )
    expect(withoutMetadata).not.toContain('Wasei-kango')
    expect(withoutMetadata).not.toContain('EDRDG')
  })

  test('pairs each pronunciation button beside its matching IPA reading', () => {
    const entry: EtymologyEntry = {
      ...result('en'),
      word: 'quiescent',
      pronunciation: '/kwaɪˈɛsənt/, /kwiˈɛsənt/',
    }
    const markup = renderToStaticMarkup(<EtymologyCard result={entry} />)
    const firstIpa = markup.indexOf('/kwaɪˈɛsənt/')
    const firstButton = markup.indexOf('aria-label="Play pronunciation of quiescent /kwaɪˈɛsənt/"')
    const secondIpa = markup.indexOf('/kwiˈɛsənt/')
    const secondButton = markup.indexOf('aria-label="Play pronunciation of quiescent /kwiˈɛsənt/"')

    expect(firstIpa).toBeGreaterThan(-1)
    expect(firstButton).toBeGreaterThan(firstIpa)
    expect(secondIpa).toBeGreaterThan(firstButton)
    expect(secondButton).toBeGreaterThan(secondIpa)
    expect(markup).toContain('title="Listen /kwaɪˈɛsənt/ (p)"')
    expect(markup).toContain('title="Listen /kwiˈɛsənt/"')
  })

  test('labels Sanskrit speech as a Hindi reading without changing lexical identity', () => {
    const markup = renderToStaticMarkup(
      <EtymologyCard
        result={{
          ...result('en'),
          language: 'sa',
          word: 'धर्म',
          pronunciation: '/ˈdʱɐr.mɐ/, /ˈdʱɐr.mɐh/',
        }}
      />
    )
    expect(markup).toContain('lang="sa" dir="auto"')
    expect(markup.match(/aria-label="Play Hindi reading of धर्म"/g)).toHaveLength(1)
    expect(markup).toContain('title="Listen to Hindi reading (p)"')
  })

  test('renders Merriam-Webster branding and FreeDictionaryAPI attribution when cited', () => {
    const entry: EtymologyEntry = {
      ...result('en'),
      word: 'voluminous',
      sources: [
        {
          name: 'merriamWebster',
          sourceFamily: 'merriamWebster',
          word: 'voluminous',
          url: 'https://www.merriam-webster.com/dictionary/voluminous',
        },
        {
          name: 'multilingualDictionary',
          sourceFamily: 'wiktionary',
          word: 'voluminous',
          url: 'https://en.wiktionary.org/wiki/voluminous',
        },
      ],
    }
    const markup = renderToStaticMarkup(<EtymologyCard result={entry} />)
    expect(markup).toContain('/source-icons/merriam-webster-light.png')
    expect(markup).toContain('/source-icons/merriam-webster-dark.png')
    expect(markup).toContain('Merriam-Webster&#x27;s Collegiate<sup>®</sup> Dictionary')
    expect(markup).toContain('Merriam-Webster Inc.')
    expect(markup).toContain('href="https://freedictionaryapi.com/"')
    expect(markup).toContain('CC BY-SA 4.0')
  })

  test('omits examples for entries cached before they existed', () => {
    const markup = renderToStaticMarkup(<EtymologyCard result={result('en')} />)
    expect(markup).not.toContain('id="entry-examples"')
  })

  test('holds places for sections that have not streamed in yet', () => {
    const streaming = { ...result('en'), definition: '', lore: '' }
    const markup = renderToStaticMarkup(<EtymologyCard result={streaming} pending />)
    expect(markup).toContain('aria-busy="true"')
    expect(markup).toContain('id="entry-ancestry"')
    expect(markup).toContain('id="entry-story"')
    expect(markup).toContain('id="entry-examples"')
  })

  test('shows a quiet UTC traced date for saved entries and omits it while streaming', () => {
    const saved = renderToStaticMarkup(
      <EtymologyCard result={result('en')} tracedAt="2026-11-10T00:00:00.000Z" />
    )
    expect(saved).toContain('Traced ')
    expect(saved).toContain('<time dateTime="2026-11-10T00:00:00.000Z">November 10, 2026</time>')

    const streaming = renderToStaticMarkup(
      <EtymologyCard result={result('en')} tracedAt="2026-11-10T00:00:00.000Z" pending />
    )
    expect(streaming).not.toContain('Traced ')
  })

  test('gates related and kin links on published targets and enables evidence-backed non-English links', () => {
    const english = {
      ...result('en'),
      roots: [
        {
          root: 'fides',
          origin: 'Latin',
          meaning: 'faith',
          relatedWords: ['fidelity', 'untracedkin'],
        },
      ],
      suggestions: { synonyms: ['trust', 'untracedsyn'] },
    }
    const enHtml = renderToStaticMarkup(
      <PublishedTargetsProvider targets={{ fidelity: ['en'], trust: ['fr', 'en'] }}>
        <EtymologyCard result={english} />
      </PublishedTargetsProvider>
    )
    // Published primary English kin links bare without nofollow.
    expect(enHtml).toMatch(/<a[^>]*href="\/word\/fidelity"[^>]*>fidelity<\/a>/)
    expect(enHtml).not.toMatch(/<a[^>]*href="\/word\/fidelity"[^>]*rel="nofollow"/)
    // Published secondary English suggestion links to /word/en/trust without nofollow.
    expect(enHtml).toMatch(/<a[^>]*href="\/word\/en\/trust"[^>]*>trust<\/a>/)
    expect(enHtml).not.toMatch(/<a[^>]*href="\/word\/en\/trust"[^>]*rel="nofollow"/)
    // Untraced English targets remain clickable with rel="nofollow".
    expect(enHtml).toMatch(/<a[^>]*rel="nofollow"[^>]*href="\/word\/untracedkin"/)
    expect(enHtml).toMatch(/<a[^>]*rel="nofollow"[^>]*href="\/word\/untracedsyn"/)

    // Non-English entry links only targets corroborated in that language.
    const italian = {
      ...result('it'),
      roots: [
        {
          root: 'fides',
          origin: 'Latin',
          meaning: 'faith',
          relatedWords: ['fedele', 'fidelity'],
        },
      ],
      suggestions: { synonyms: ['fiducia', 'unverified'] },
    }
    const itHtml = renderToStaticMarkup(
      <PublishedTargetsProvider
        targets={{ fedele: ['it'], fiducia: ['en', 'it'], fidelity: ['en'] }}
      >
        <EtymologyCard result={italian} />
      </PublishedTargetsProvider>
    )
    expect(itHtml).toMatch(/<a[^>]*href="\/word\/fedele"[^>]*>fedele<\/a>/)
    expect(itHtml).toMatch(/<a[^>]*href="\/word\/it\/fiducia"[^>]*>fiducia<\/a>/)
    expect(itHtml).not.toContain('href="/word/fidelity"')
    expect(itHtml).not.toContain('href="/word/it/fidelity"')
    expect(itHtml).not.toContain('unverified')
  })
})
