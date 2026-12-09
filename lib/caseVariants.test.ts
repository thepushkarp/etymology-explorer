import { expect, test } from 'bun:test'
import { extractWiktionaryLanguage } from './wiktionary'
import { scopeHistories } from './research'
import { finalizeResult } from './llm'
import { etymologyResult } from './testSupport/etymologyResult'
import { entryNavigation } from './entryNavigation'
import { entryPagePath, selectionFromLocation } from './entrySelection'
import { historyEntry } from './resultHistories'
import type { ResearchContext, SourceRecord } from './types'

const alias =
  '<span class="form-of-definition">Alternative letter-case form of <span class="form-of-definition-link"><i lang="en"><a href="/wiki/Macarena#English">Macarena</a></i></span></span>.<ul><li>A usage example.</li></ul>'
type Section = [heading: string, content: string]

function source(title: string, sections: Section[]): SourceRecord {
  const rows: Section[] = [['English', ''], ...sections]
  const toc = rows.map(([line], i) => ({
    line,
    index: String(i),
    anchor: 'h' + i,
    number: String(i),
    hLevel: i === 0 ? 2 : line.startsWith('Etymology') ? 3 : 4,
  }))
  const html = rows
    .map(([heading, body], i) => {
      const level = toc[i].hLevel
      return (
        `<h${level} id="h${i}">${heading}</h${level}>` +
        (['Noun', 'Proper noun', 'Verb'].includes(heading)
          ? `<p><strong lang="en" class="Latn headword">${title}</strong></p><ol>${body}</ol>`
          : body)
      )
    })
    .join('')
  const data = extractWiktionaryLanguage(
    { title, requestedWord: title, sections: toc, html, redirects: [] },
    'English'
  )!
  return { provider: 'wiktionary', sourceFamily: 'wiktionary', data }
}

function research(lower: Section[], upper: Section[]) {
  const context: ResearchContext = {
    language: 'en',
    mainWord: {
      word: 'macarena',
      etymonline: null,
      wiktionary: null,
      sources: [source('macarena', lower), source('Macarena', upper)],
    },
    rootResearch: [],
    identifiedRoots: [],
    relatedResearch: [],
    totalSourcesFetched: 0,
  }
  scopeHistories(context)
  return finalizeResult(
    etymologyResult({ word: 'macarena', definition: 'Meaning' }, context),
    context
  )
}

const variant: Section[] = [['Noun', `<li>${alias}</li>`]]
const dance: Section[] = [['Noun', '<li>A dance.</li>']]

test('a pure dictionary variant shares one story, both publisher URLs and the old meaning link', () => {
  const before = research([['Noun', '<li>Independent.</li>']], dance)
  const after = research(variant, dance)
  expect(after.histories.map((h) => h.id)).toEqual([before.histories[1].id])
  const selected = historyEntry(after)
  expect(selected.sourceTitle).toBe('Macarena')
  expect(selected.spellingVariants).toEqual([
    {
      word: 'macarena',
      sourceUrl: 'https://en.wiktionary.org/wiki/macarena',
      previousHistoryId: before.histories[0].id,
    },
  ])
  expect(selected.sources.map((s) => s.url).sort()).toEqual([
    'https://en.wiktionary.org/wiki/Macarena',
    'https://en.wiktionary.org/wiki/macarena',
  ])
  const input = { word: 'macarena', language: 'en' as const, histories: after.histories }
  expect(
    entryNavigation({ ...input, selection: { historyId: before.histories[0].id } }).historyId
  ).toBe(after.primaryHistoryId)
  expect(entryNavigation(input).historyId).toBe(after.primaryHistoryId)
})

test('mixed spellings retain the independent choice and a capitalized search opens the matching entry', () => {
  const result = research([['Noun', `<li>${alias}</li><li>An independent definition.</li>`]], dance)
  const input = { word: 'macarena', language: 'en' as const, histories: result.histories }
  expect(result.histories[0].partsOfSpeech).toContainEqual({
    pos: 'noun',
    definition: 'An independent definition.',
  })
  expect(result.histories[0].label).toContain('An independent definition.')
  expect(result.histories[1].label).not.toContain('An independent definition.')
  expect(entryNavigation(input)).toMatchObject({ historyId: result.histories[0].id })
  const href = entryPagePath('Macarena', 'en')
  expect(href).toBe('/word/en/macarena?case=initial')
  expect(
    entryNavigation({ ...input, selection: selectionFromLocation(href, 'macarena') })
  ).toMatchObject({ historyId: result.histories[1].id })
  expect(
    entryNavigation({ ...input, selection: { historyId: result.histories[0].id } }).historyId
  ).toBe(result.histories[0].id)
})

test('an unqualified link to two noun histories defaults to the first matching history, while a matching part of speech identifies one history', () => {
  const two = (second: string): Section[] => [
    ['Etymology 1', '<p>First origin.</p>'],
    ...dance,
    ['Etymology 2', '<p>Second origin.</p>'],
    [second, '<li>Second meaning.</li>'],
  ]
  const multiple = research(variant, two('Noun'))
  expect(multiple.histories).toHaveLength(2)
  expect(multiple.histories.every((h) => h.spellingVariants?.[0].entryOnly)).toBe(true)
  const previous = multiple.histories[0].spellingVariants![0].previousHistoryId!
  const input = { word: 'macarena', language: 'en' as const, histories: multiple.histories }
  for (const selection of [{}, { capitalized: true }, { historyId: previous }]) {
    expect(entryNavigation({ ...input, selection })).toMatchObject({
      historyId: multiple.histories[0].id,
      unresolved: false,
    })
  }
  const distinguished = research(variant, two('Verb'))
  expect(entryNavigation({ ...input, histories: distinguished.histories }).historyId).toBe(
    distinguished.histories[0].id
  )
})

test('a quotation, a cross-language link or a mismatched title cannot retire a history', () => {
  expect(research(variant, [['Verb', '<li>A different verb.</li>']]).histories).toHaveLength(2)
  for (const content of [
    'A distinct meaning.<ul><li>' + alias + '</li></ul>',
    alias.replace('#English', '#French'),
    alias.replace('/wiki/Macarena', '/wiki/Another'),
  ]) {
    const result = research([['Noun', '<li>' + content + '</li>']], dance)
    expect(result.histories).toHaveLength(2)
    expect(result.histories.every((h) => !h.spellingVariants)).toBe(true)
  }
})

test('a capitalized-only Wiktionary entry aligns capitalized specialists without manufacturing a lowercase history', () => {
  const wiktionary = source('Christmas', [
    ['Etymology 1', '<p>From Middle English Cristemasse, from Old English Cristes mæsse.</p>'],
    ['Proper noun', '<li>A Christian holiday.</li>'],
    ['Etymology 2', '<p>Short for Jiminy Christmas.</p>'],
    ['Noun', '<li>An exclamation of surprise.</li>'],
  ])
  const ahd: SourceRecord = {
    provider: 'americanHeritage',
    sourceFamily: 'americanHeritage',
    evidenceRole: 'etymology',
    data: {
      text: 'Christ·mas [Middle English Cristemas, from Old English Crīstes mæsse.]',
      url: 'https://ahdictionary.com/word/search.html?q=christmas',
      requestedWord: 'christmas',
      resolvedWord: 'Christmas',
      entryGroups: [
        {
          index: 'C1',
          number: 'C1',
          heading: 'Christ·mas',
          anchor: 'C1',
          level: 2,
          text: 'Christ·mas [Middle English Cristemas, from Old English Crīstes mæsse.]',
          etymologyText: '[Middle English Cristemas, from Old English Crīstes mæsse.]',
          sections: [],
        },
      ],
    },
  }
  const wikipedia: SourceRecord = {
    provider: 'wikipedia',
    sourceFamily: 'wikipedia',
    evidenceRole: 'context',
    data: {
      text: 'Christmas is an annual festival.',
      url: 'https://en.wikipedia.org/wiki/Christmas',
      requestedWord: 'christmas',
      resolvedWord: 'Christmas',
    },
  }
  const context: ResearchContext = {
    language: 'en',
    mainWord: {
      word: 'christmas',
      etymonline: null,
      wiktionary: null,
      sources: [ahd, wikipedia, wiktionary],
    },
    rootResearch: [],
    identifiedRoots: [],
    relatedResearch: [],
    totalSourcesFetched: 0,
  }
  scopeHistories(context)
  expect(context.entryContexts?.map((entry) => [entry.source, entry.sourceTitle])).toEqual([
    ['wiktionary', 'Christmas'],
    ['wiktionary', 'Christmas'],
  ])
  const candidate = etymologyResult({ word: 'christmas', definition: 'Annual holiday' }, context)
  candidate.histories[0].ancestryGraph = {
    branches: [
      {
        root: 'Christmas',
        stages: [
          { stage: 'Old English', form: 'Cristes', note: 'Christ' },
          { stage: 'Middle English', form: 'Cristemasse', note: 'Christmas Day' },
        ],
      },
    ],
  }
  const result = finalizeResult(candidate, context)
  expect(result.histories).toHaveLength(2)
  expect(result.histories.every((history) => history.sourceTitle === 'Christmas')).toBe(true)
  expect(
    historyEntry(result)
      .sources.map((s) => s.name)
      .sort()
  ).toEqual(['americanHeritage', 'wikipedia', 'wiktionary'])
})

test('an English historical compound with a synchronic surface analysis accepts both historical and surface merges', () => {
  const wiktionary = source('Christmas', [
    [
      'Etymology 1',
      '<p>From Middle English Cristemasse, from Old English Cristes mæsse. Analysable as <i lang="en">Christ</i> + <i lang="en">-mas</i>.</p>',
    ],
    ['Proper noun', '<li>A Christian holiday.</li>'],
  ])
  const context: ResearchContext = {
    language: 'en',
    mainWord: {
      word: 'christmas',
      etymonline: null,
      wiktionary: null,
      sources: [wiktionary],
    },
    rootResearch: [],
    identifiedRoots: [],
    relatedResearch: [],
    totalSourcesFetched: 0,
  }
  scopeHistories(context)
  const historyId = context.entryContexts![0].id
  context.parsedChains!.push({
    source: 'wiktionary',
    provider: 'wiktionary',
    word: 'Christ',
    historyId,
    evidenceScopeId: 'scope:continuation:English:christ:wiktionary:Etymology',
    subject: { word: 'Christ', language: 'English' },
    links: [
      {
        language: 'Old English',
        form: 'Crist',
        rawSnippet: 'from Old English Crist',
        isReconstructed: false,
      },
      {
        language: 'Latin',
        form: 'Chrīstus',
        variants: ['Chrīst'],
        rawSnippet: 'from Latin Chrīst(us)',
        isReconstructed: false,
      },
    ],
  })
  context.lexicalGraph!.histories[0].evidenceScopeIds.push(
    'scope:continuation:English:christ:wiktionary:Etymology'
  )

  const historical = etymologyResult({ word: 'christmas', definition: 'Annual holiday' }, context)
  historical.histories[0].ancestryGraph = {
    branches: [
      {
        root: 'Crist',
        stages: [
          { stage: 'Latin', form: 'Chrīstus', note: 'anointed one' },
          { stage: 'Old English', form: 'Crist', note: 'Christ' },
        ],
      },
      {
        root: 'mæsse',
        stages: [{ stage: 'Old English', form: 'mæsse', note: 'mass' }],
      },
    ],
    mergePoint: { form: 'Cristes mæsse', note: "Christ's mass" },
    postMerge: [
      { stage: 'Middle English', form: 'Cristemasse', note: 'Christmas Day' },
      { stage: 'English', form: 'Christmas', note: 'holiday' },
    ],
  }
  const finalizedHistorical = finalizeResult(historical, context)
  expect(finalizedHistorical.ancestryGraph.mergePoint?.form).toBe('Cristes mæsse')
  expect(finalizedHistorical.ancestryGraph.branches[0].stages[0].confidence).toBe('medium')
  expect(finalizedHistorical.ancestryGraph.branches[0].stages[1].confidence).toBe('medium')
  expect(finalizedHistorical.ancestryGraph.postMerge?.[0].confidence).toBe('medium')

  const surface = etymologyResult({ word: 'christmas', definition: 'Annual holiday' }, context)
  surface.histories[0].ancestryGraph = {
    branches: [
      {
        root: 'Christ',
        stages: [
          { stage: 'Latin', form: 'Chrīstus', note: 'anointed one' },
          { stage: 'Old English', form: 'Crist', note: 'Christ' },
          { stage: 'English', form: 'Christ', note: 'Christ' },
        ],
      },
      {
        root: '-mas',
        stages: [
          { stage: 'Late Latin', form: 'missa', note: 'dismissal' },
          { stage: 'English', form: '-mas', note: 'festival suffix' },
        ],
      },
    ],
    mergePoint: { form: 'Christmas', note: 'holiday' },
  }
  const finalizedSurface = finalizeResult(surface, context)
  expect(finalizedSurface.ancestryGraph.mergePoint?.form).toBe('Christmas')
  expect(finalizedSurface.ancestryGraph.branches[0].stages[0].confidence).toBe('medium')

  const inventedMerge = etymologyResult(
    { word: 'christmas', definition: 'Annual holiday' },
    context
  )
  inventedMerge.histories[0].ancestryGraph = {
    branches: [
      {
        root: 'Christ',
        stages: [{ stage: 'English', form: 'Christ', note: 'Christ' }],
      },
      {
        root: '-mas',
        stages: [{ stage: 'English', form: '-mas', note: 'mass' }],
      },
    ],
    mergePoint: { form: 'invented compound', note: 'unattested' },
    postMerge: [{ stage: 'English', form: 'Christmas', note: 'holiday' }],
  }
  expect(() => finalizeResult(inventedMerge, context)).toThrow(
    'compound merge lacks its source-attested identity'
  )

  const unattestedPostMerge = etymologyResult(
    { word: 'christmas', definition: 'Annual holiday' },
    context
  )
  unattestedPostMerge.histories[0].ancestryGraph = {
    branches: structuredClone(historical.histories[0].ancestryGraph.branches),
    mergePoint: { form: 'Cristes mæsse', note: "Christ's mass" },
    postMerge: [
      { stage: 'Middle English', form: 'Inventedmasse', note: 'unattested' },
      { stage: 'English', form: 'Christmas', note: 'holiday' },
    ],
  }
  expect(() => finalizeResult(unattestedPostMerge, context)).toThrow(
    'post-merge ancestry is not source-attested'
  )

  const reversedPostMerge = etymologyResult(
    { word: 'christmas', definition: 'Annual holiday' },
    context
  )
  reversedPostMerge.histories[0].ancestryGraph = {
    branches: structuredClone(historical.histories[0].ancestryGraph.branches),
    mergePoint: { form: 'Cristes mæsse', note: "Christ's mass" },
    postMerge: [
      { stage: 'English', form: 'Christmas', note: 'holiday' },
      { stage: 'Middle English', form: 'Cristemasse', note: 'Christmas Day' },
    ],
  }
  expect(() => finalizeResult(reversedPostMerge, context)).toThrow(
    'post-merge ancestry is not source-attested'
  )

  const unattestedBranch = etymologyResult(
    { word: 'christmas', definition: 'Annual holiday' },
    context
  )
  unattestedBranch.histories[0].ancestryGraph = {
    branches: [
      {
        root: 'invented',
        stages: [{ stage: 'Old English', form: 'invented', note: 'unattested' }],
      },
      {
        root: 'mæsse',
        stages: [{ stage: 'Old English', form: 'mæsse', note: 'mass' }],
      },
    ],
    mergePoint: { form: 'Cristes mæsse', note: "Christ's mass" },
    postMerge: [{ stage: 'English', form: 'Christmas', note: 'holiday' }],
  }
  expect(() => finalizeResult(unattestedBranch, context)).toThrow(
    'ancestry branch is not an attested component'
  )

  const missingMerge = etymologyResult({ word: 'christmas', definition: 'Annual holiday' }, context)
  missingMerge.histories[0].ancestryGraph = {
    branches: structuredClone(historical.histories[0].ancestryGraph.branches),
  }
  expect(() => finalizeResult(missingMerge, context)).toThrow(
    'compound merge lacks its source-attested identity'
  )
})
