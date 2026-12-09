import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { createLexemeResearchSession, researchLexemeKey } from './lexemeResearch'
import { SourceFetchBudget } from './sourceFetchBudget'
import {
  ancestorCandidates,
  conductAgenticResearch,
  expandLexemes,
  hasCredibleMainSource,
} from './research'
import { parseDictionaryText } from './etymologyParser'
import type { ExaBudgetRedis } from './exaBudget'
import * as sourceCache from './sourceCache'
import type { ResearchContext, StreamEvent } from './types'

const originalFetch = globalThis.fetch
const originalExaKey = process.env.EXA_API_KEY
const originalExaEnabled = process.env.EXA_ENABLED
afterEach(() => {
  mock.restore()
  globalThis.fetch = originalFetch
  if (originalExaKey === undefined) delete process.env.EXA_API_KEY
  else process.env.EXA_API_KEY = originalExaKey
  if (originalExaEnabled === undefined) delete process.env.EXA_ENABLED
  else process.env.EXA_ENABLED = originalExaEnabled
})

function serve(
  respond: (url: URL, init?: RequestInit) => Response | Promise<Response> = () =>
    new Response('', { status: 404 })
) {
  const requests: URL[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (process.env.KV_REST_API_URL && url.origin === new URL(process.env.KV_REST_API_URL).origin) {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      return Response.json(
        Array.isArray(body?.[0]) ? body.map(() => ({ result: null })) : { result: null }
      )
    }
    requests.push(url)
    return respond(url, init)
  }) as typeof fetch
  return requests
}

function context(word = 'fixture'): ResearchContext {
  return {
    language: 'en',
    mainWord: { word, etymonline: null, wiktionary: null },
    identifiedRoots: [],
    rootResearch: [],
    relatedResearch: [],
    totalSourcesFetched: 0,
  }
}

const allowance: ExaBudgetRedis = {
  async eval(_script, _keys, args) {
    return args.length === 4 ? 'reserved' : 1
  },
  async hgetall() {
    return null
  },
}

test('source failures remain incomplete while confirmed Wiktionary misses stay absent', async () => {
  for (const [host, source, failure] of [
    ['en.wiktionary.org', 'wiktionaryEnglish', 'parse'],
    ['pt.wiktionary.org', 'wiktionaryNative', 'blocked'],
    ['freedictionaryapi.com', 'multilingualDictionary', 'network'],
    ['www.wikidata.org', 'wikidataLexeme', 'http'],
    ['www.wikidata.org', 'wikidataLexeme', 'details'],
    ['www.wikidata.org', 'wikidataLexeme', 'api'],
    ['www.wikidata.org', 'wikidataLexeme', 'detailsApi'],
    ['api.dicionario-aberto.net', 'dicionarioAberto', 'http'],
    ['pt.wikipedia.org', 'wikipedia', 'http'],
    ['pt.wikipedia.org', 'wikipedia', 'api'],
  ]) {
    serve((url) => {
      if (url.hostname !== host) return new Response('', { status: 404 })
      if (failure === 'network') throw new TypeError('Network unavailable')
      if (failure === 'parse') return new Response('{')
      if (failure.startsWith('details') && url.searchParams.get('action') === 'wbsearchentities')
        return Response.json({ search: [{ id: 'L1' }] })
      if (failure === 'api' || failure === 'detailsApi')
        return Response.json({ error: { code: 'maxlag' } })
      return new Response('', { status: failure === 'blocked' ? 403 : 503 })
    })
    const session = createLexemeResearchSession({
      budget: new SourceFetchBudget(32),
      exaBudgetClient: null,
    })
    const result = await session.lookup({ word: 'fixture', language: 'pt' }, { primary: true })
    expect(result.outcomes.find((entry) => entry.source === source)?.outcome.status).toBe(
      failure === 'blocked' ? 'blocked' : 'unavailable'
    )
    expect(result.incomplete).toBe(true)
  }

  serve((url) =>
    url.hostname === 'en.wiktionary.org'
      ? Response.json({ error: { code: 'missingtitle' } })
      : new Response('', { status: 404 })
  )
  const session = createLexemeResearchSession({
    budget: new SourceFetchBudget(32),
    exaBudgetClient: null,
  })
  const missing = await session.lookup({ word: 'fixture', language: 'pt' }, { primary: true })
  expect(missing.sources).toHaveLength(0)
  expect(missing.incomplete).toBe(false)
})

test.each([
  ['en', 'ahdictionary.com'],
  ['it', 'dizionario.internazionale.it'],
  ['es', 'dle.rae.es'],
  ['fr', 'www.cnrtl.fr'],
  ['pt', 'dicionario.priberam.org'],
] as const)(
  '%s combines general and language-specific sources and memoizes the whole lexeme',
  async (language, specialist) => {
    const requests = serve()
    const budget = new SourceFetchBudget(32)
    const session = createLexemeResearchSession({ budget, exaBudgetClient: null })
    const first = await session.lookup({ word: 'fixture', language })
    const before = requests.length
    const again = await session.lookup({ word: 'FIXTURE', language })
    expect(again).toBe(first)
    expect(requests.length).toBe(before)
    const hosts = requests.map((url) => url.hostname)
    expect(hosts).toContain('en.wiktionary.org')
    expect(hosts).toContain(`${language}.wikipedia.org`)
    expect(hosts).toContain(specialist)
    if (language !== 'en') expect(hosts).toContain(`${language}.wiktionary.org`)
    if (language === 'pt') expect(hosts).toContain('michaelis.uol.com.br')
    if (language === 'es') expect(hosts).toContain('www.asale.org')
    expect(budget.attempts).toBeLessThanOrEqual(32)
  }
)

test('historical lexemes query their specialist plus selected English Wiktionary and Wikipedia', async () => {
  const requests = serve()
  const budget = new SourceFetchBudget(32)
  const session = createLexemeResearchSession({ budget, exaBudgetClient: null })
  await session.lookupMany([
    { word: 'casa', language: 'Latin' },
    { word: 'hūs', language: 'Old English' },
    { word: 'λόγος', language: 'Ancient Greek' },
  ])
  expect(requests.filter((url) => url.hostname === 'en.wiktionary.org')).toHaveLength(3)
  expect(requests.filter((url) => url.hostname === 'en.wikipedia.org')).toHaveLength(3)
  expect(requests.filter((url) => url.hostname === 'anastrophe.uchicago.edu')).toHaveLength(2)
  expect(requests.filter((url) => url.hostname === 'bosworthtoller.com')).toHaveLength(1)
  expect(researchLexemeKey({ word: 'casa', language: 'Latin' })).not.toBe(
    researchLexemeKey({ word: 'casa', language: 'it' })
  )
})

test('unique ancestor limit preserves every history binding and round-robin source admission', async () => {
  const requests = serve()
  const research = context()
  const chain = parseDictionaryText(
    'From Latin casa, from Latin domus, from Old English hūs, from Ancient Greek λόγος, from Latin villa.',
    'fixture',
    'wiktionary'
  )
  research.parsedChains = [
    {
      ...chain,
      historyId: 'first',
      evidenceScopeId: 'first-scope',
      links: Array(5).fill(chain.links[0]),
    },
    { ...chain, historyId: 'second', evidenceScopeId: 'second-scope' },
  ]
  const candidates = ancestorCandidates(research)
  expect(new Set(candidates.map((candidate) => researchLexemeKey(candidate.lexeme))).size).toBe(4)
  expect(
    candidates
      .filter((candidate) => candidate.lexeme.word === 'casa')
      .map((candidate) => candidate.parentHistoryId)
  ).toEqual(['first', 'second'])
  const budget = new SourceFetchBudget(4)
  const session = createLexemeResearchSession({ budget, exaBudgetClient: null })
  await expandLexemes(research, budget, undefined, session)
  expect(
    research.rootResearch.filter((root) => root.root === 'casa').map((root) => root.parentHistoryId)
  ).toEqual(['first', 'second'])
  expect(requests).toHaveLength(4)
  expect(new Set(requests.map((url) => url.searchParams.get('page'))).size).toBe(4)
  expect(research.sourceOutcomes?.some(({ outcome }) => outcome.status === 'budget_skipped')).toBe(
    true
  )
})

test('a later variant retains its own binding when its target was already researched', async () => {
  const requests = serve((url) => {
    if (url.hostname === 'en.wikipedia.org') {
      const query = url.searchParams.get('titles')!
      return Response.json({
        query: {
          redirects: query === 'colour' ? [{ from: 'colour', to: 'Color' }] : [],
          pages: [
            {
              title: 'Color',
              ns: 0,
              extract: 'An independent encyclopedic description.',
              fullurl: 'https://en.wikipedia.org/wiki/Color',
            },
          ],
        },
      })
    }
    return new Response('', { status: 404 })
  })
  const research = context('color colour')
  const budget = new SourceFetchBudget(32)
  const session = createLexemeResearchSession({ budget, exaBudgetClient: null })
  await expandLexemes(research, budget, undefined, session)
  expect(
    research.rootResearch.some((root) => root.root === 'color' && root.relationship === 'component')
  ).toBe(true)
  expect(
    research.rootResearch.some(
      (root) =>
        root.root === 'Color' &&
        root.relationship === 'redirect' &&
        root.variantOf?.word === 'colour'
    )
  ).toBe(true)
  expect(
    requests.filter(
      (url) => url.hostname === 'en.wikipedia.org' && url.searchParams.get('titles') === 'color'
    )
  ).toHaveLength(1)
})

test('an empty etymology heading triggers discovery and verified publisher text remains contextual', async () => {
  process.env.EXA_API_KEY = 'test-exa-key'
  process.env.EXA_ENABLED = 'true'
  const requests = serve((url) => {
    if (url.hostname === 'en.wiktionary.org')
      return Response.json({
        parse: {
          title: 'fixture',
          text: '<h2 id="English">English</h2><h3 id="Etymology">Etymology</h3><p>Unknown.</p>',
          tocdata: {
            sections: [
              { index: '1', line: 'English', anchor: 'English', hLevel: 2, number: '1' },
              { index: '2', line: 'Etymology', anchor: 'Etymology', hLevel: 3, number: '1.1' },
            ],
          },
        },
      })
    if (url.hostname === 'api.exa.ai')
      return Response.json({
        results: [
          {
            url: 'https://ahdictionary.com/word/search.html?q=fixture',
            title: 'fixture - American Heritage',
            text: '<h1>fixture</h1><p>A complete historical discussion whose exact entry sections were flattened.</p>',
          },
          {
            url: 'https://ahdictionary.com/word/search.html?q=unrelated',
            title: 'fixture - American Heritage',
            text: 'Wrong URL identity.',
          },
        ],
        statuses: [],
        costDollars: { total: 0.007 },
      })
    return new Response('', { status: 404 })
  })
  const session = createLexemeResearchSession({
    budget: new SourceFetchBudget(32),
    exaBudgetClient: allowance,
  })
  const result = await session.lookup({ word: 'fixture', language: 'en' })
  expect(
    requests.filter((url) => url.hostname === 'api.exa.ai' && url.pathname === '/search')
  ).toHaveLength(1)
  const recovered = result.sources.find((source) => source.provider === 'americanHeritage')!
  expect(recovered.evidenceRole ?? recovered.data.evidenceRole).toBe('context')
  expect(recovered.data.retrieval?.method).toBe('exa')
  expect(result.sources.some((source) => source.data.text.includes('Wrong URL identity.'))).toBe(
    false
  )
  const onlyContext = context()
  onlyContext.mainWord.sources = [recovered]
  expect(hasCredibleMainSource(onlyContext)).toBe(false)
})

test('a blocked Etymonline source remains blocked when Exa is disabled', async () => {
  process.env.EXA_ENABLED = 'false'
  serve(
    (url) =>
      new Response('', {
        status: url.hostname === 'www.etymonline.com' ? 403 : 404,
        headers: { 'cf-mitigated': 'challenge' },
      })
  )
  const events: StreamEvent[] = []
  const session = createLexemeResearchSession({
    budget: new SourceFetchBudget(32),
    exaBudgetClient: null,
    onProgress: (event) => events.push(event),
  })
  await session.lookup({ word: 'fixture', language: 'en' }, { primary: true })
  const outcomes = events.filter(
    (event) => event.type === 'source_outcome' && event.source === 'etymonline'
  )
  expect(outcomes.at(-1)).toMatchObject({ outcome: { status: 'blocked' } })
  expect(events.some((event) => 'source' in event && event.source === 'exa')).toBe(false)
})

test('historical enrichment and memoized lookups report progress to each consuming query language', async () => {
  serve()
  const events: StreamEvent[] = []
  const session = createLexemeResearchSession({
    budget: new SourceFetchBudget(32),
    exaBudgetClient: null,
    onProgress: (event) => events.push(event),
  })
  const lexeme = { word: 'casa', language: 'Latin' }
  await session.lookup(lexeme, { progressLanguage: 'it' })
  const italian = events.filter((event) => event.language === 'it')
  expect(
    italian.some((event) => event.type === 'source_started' && event.source === 'lewisShort')
  ).toBe(true)
  expect(
    italian.some((event) => event.type === 'source_outcome' && event.source === 'lewisShort')
  ).toBe(true)
  await session.lookup(lexeme, { progressLanguage: 'fr' })
  expect(
    events
      .filter((event) => event.language === 'fr')
      .map((event) => ({ ...event, language: undefined }))
  ).toEqual(italian.map((event) => ({ ...event, language: undefined })))
  expect(events.every((event) => event.language === 'it' || event.language === 'fr')).toBe(true)
})

test('Exa activity starts at dispatch and terminates on failure or caller cancellation', async () => {
  process.env.EXA_API_KEY = 'test-exa-key'
  process.env.EXA_ENABLED = 'true'
  for (const cancel of [false, true]) {
    const controller = new AbortController()
    let release!: () => void
    let observed!: () => void
    const dispatched = new Promise<void>((resolve) => {
      observed = resolve
    })
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    serve(async (url) => {
      if (url.hostname === 'api.exa.ai') {
        observed()
        await waiting
        if (cancel) throw controller.signal.reason
        return new Response('', { status: 503 })
      }
      return new Response('', { status: url.hostname === 'www.etymonline.com' ? 403 : 404 })
    })
    const events: StreamEvent[] = []
    const session = createLexemeResearchSession({
      budget: new SourceFetchBudget(32),
      exaBudgetClient: allowance,
      signal: controller.signal,
      onProgress: (event) => events.push(event),
    })
    const pending = session.lookup({ word: 'fixture', language: 'en' })
    await dispatched
    const activity = events.filter((event) => 'source' in event && event.source === 'exa')
    expect(activity).toHaveLength(1)
    expect(activity[0]).toMatchObject({ type: 'source_started', language: 'en' })
    if (cancel) controller.abort()
    release()
    if (cancel) await expect(pending).rejects.toThrow()
    else await pending
    expect(
      events.filter((event) => 'source' in event && event.source === 'exa').at(-1)
    ).toMatchObject(
      cancel
        ? { type: 'source_failed', error: 'Cancelled' }
        : { type: 'source_outcome', outcome: { status: 'unavailable' } }
    )
  }
})

test('cached discovery reports publisher progress without live Exa activity', async () => {
  serve()
  const records = [
    {
      provider: 'americanHeritage' as const,
      sourceFamily: 'americanHeritage' as const,
      data: {
        text: 'A verified cached entry.',
        url: 'https://ahdictionary.com/word/search.html?q=fixture',
      },
    },
  ]
  spyOn(sourceCache, 'getCachedSourceBundle').mockImplementation(async (provider) =>
    provider === 'discovery' ? records : null
  )
  const events: StreamEvent[] = []
  const session = createLexemeResearchSession({
    budget: new SourceFetchBudget(32),
    exaBudgetClient: null,
    onProgress: (event) => events.push(event),
  })
  const result = await session.lookup({ word: 'fixture', language: 'en' })
  expect(result.sources).toEqual(records)
  expect(
    events
      .filter((event) => event.type === 'source_outcome' && event.source === 'americanHeritage')
      .at(-1)
  ).toMatchObject({ outcome: { status: 'found' }, language: 'en' })
  expect(events.some((event) => 'source' in event && event.source === 'exa')).toBe(false)
})

// The kana headword points to the kanji in its definition, not via a spelling redirect.
test.each([false, true])(
  'a definition link recovers only a uniquely matching pronunciation and sense (ambiguous=%s)',
  async (ambiguous) => {
    const word = 'なに'
    const target = '何'
    const what = '<a href="/wiki/what">what</a>'
    const head = (spelling: string, gloss: string) =>
      `<p><strong class="Jpan headword" lang="ja">${spelling}</strong></p><ol><li>${gloss}</li></ol>`
    const page = (title: string, rows: [string, string, number, string][]) =>
      Response.json({
        parse: {
          title,
          text: rows
            .map(([line, id, n, body]) => `<h${n} id="${id}">${line}</h${n}>${body}`)
            .join(''),
          tocdata: {
            sections: rows.map(([line, anchor, hLevel], i) => ({
              line,
              anchor,
              hLevel,
              index: String(i + 1),
              number: ['1', '1.1', '1.1.1', '1.2', '1.2.1'][i],
            })),
          },
        },
      })
    serve((url) => {
      if (url.hostname !== 'en.wiktionary.org') return new Response('', { status: 404 })
      switch (url.searchParams.get('page')) {
        case word:
          return page(word, [
            ['Japanese', 'Japanese', 2, ''],
            [
              'Pronoun',
              'Pronoun',
              3,
              head(
                word,
                `<span lang="ja"><a href="/wiki/%E4%BD%95#Japanese">何</a></span>: interrogative pronoun; ${what}`
              ),
            ],
            ['Symbol', 'Symbol', 3, '<p>A placeholder.</p>'],
          ])
        case target:
          return page(target, [
            ['Japanese', 'Japanese', 2, ''],
            [
              'Etymology 1',
              'Etymology_1',
              3,
              '<p>From Old Japanese, from Proto-Japonic *n-anu-.</p>',
            ],
            ['Pronoun', 'Pronoun', 4, head('<ruby>何<rt>なに</rt></ruby>', what)],
            ['Etymology 2', 'Etymology_2', 3, '<p>From Middle Chinese.</p>'],
            [
              'Pronoun',
              'Pronoun_2',
              4,
              head('<ruby>何<rt>なに</rt></ruby>', ambiguous ? what : `in ${what} way`),
            ],
          ])
        default:
          return new Response('', { status: 404 })
      }
    })
    const context = await conductAgenticResearch(word, { language: 'ja', exaBudgetClient: null })
    const pronoun = context.entryContexts?.find((e) => e.heading === 'Pronoun')
    expect(pronoun?.definitionReference?.word).toBe(target)
    expect(
      context.entryContexts?.find((e) => e.heading === 'Symbol')?.originReference
    ).toBeUndefined()
    expect(context.originCoverage?.sources).toContainEqual({
      source: 'wiktionaryEnglish',
      word: target,
      status: ambiguous ? 'no_evidence' : 'found',
    })
    if (ambiguous) expect(pronoun?.originReference).toBeUndefined()
    else {
      expect(pronoun?.originReference?.url).toEndWith('#Etymology_1')
      expect(pronoun?.etymologyText).toContain('*n-anu-')
    }
  }
)

test.each([
  [503, false, 2],
  [503, true, 1],
  [429, false, 1],
] as const)(
  'primary recovery for HTTP %i with backoff=%s uses %i attempts',
  async (status, backoff, count) => {
    const requests = serve((url) =>
      url.hostname === 'en.wiktionary.org'
        ? new Response('', { status, headers: backoff ? { 'Retry-After': '5' } : {} })
        : new Response('', { status: 404 })
    )
    const session = createLexemeResearchSession({
      budget: new SourceFetchBudget(32),
      exaBudgetClient: null,
    })
    await session.lookup({ word: 'なに', language: 'ja' }, { primary: true })
    expect(requests.filter((u) => u.hostname === 'en.wiktionary.org')).toHaveLength(count)
  }
)

test('capitalized compound components fetch their exact Wiktionary title, bind continuation, and skip Wikipedia', async () => {
  const wiktionaryPage = (title: string, body: string) =>
    Response.json({
      parse: {
        title,
        redirects: [],
        text: `<h2 id="English">English</h2><h3 id="Etymology">Etymology</h3><p>${body}</p><h3 id="Noun">Noun</h3><p><strong class="headword" lang="en">${title}</strong></p><ol><li>A definition.</li></ol>`,
        tocdata: {
          sections: [
            { index: '1', line: 'English', anchor: 'English', hLevel: 2, number: '1' },
            { index: '2', line: 'Etymology', anchor: 'Etymology', hLevel: 3, number: '1.1' },
            { index: '3', line: 'Noun', anchor: 'Noun', hLevel: 3, number: '1.2' },
          ],
        },
      },
    })
  const requests = serve((url) => {
    if (url.hostname === 'en.wiktionary.org') {
      const page = url.searchParams.get('page')
      if (page === 'Christ') return wiktionaryPage('Christ', 'From Old English Crist.')
      if (page === 'christ') return wiktionaryPage('christ', 'Alternative letter-case form.')
      if (page === '-mas') return wiktionaryPage('-mas', 'From Old English mæsse.')
    }
    return new Response('', { status: 404 })
  })
  const budget = new SourceFetchBudget(32)
  const session = createLexemeResearchSession({ budget, exaBudgetClient: null })
  // An earlier lowercase lookup must not hide the capitalized component lookup.
  await session.lookup({ word: 'christ', language: 'en' })
  const research: ResearchContext = {
    language: 'en',
    mainWord: { word: 'christmas', etymonline: null, wiktionary: null, sources: [] },
    entryContexts: [
      {
        id: 'history:christmas',
        source: 'wiktionary',
        heading: 'Etymology 1',
        sourceTitle: 'Christmas',
        text: 'From Christ + -mas.',
        etymologyText: 'From Christ + -mas.',
        sectionHeadings: ['Proper noun'],
        evidenceScopeId: 'scope:christmas',
        sourceUrl: 'https://en.wiktionary.org/wiki/Christmas',
        entryKind: 'lemma',
      },
    ],
    parsedChains: [
      {
        source: 'wiktionary',
        provider: 'wiktionary',
        word: 'Christmas',
        historyId: 'history:christmas',
        evidenceScopeId: 'scope:christmas',
        subject: { word: 'Christmas', language: 'English' },
        links: [
          {
            language: 'English',
            form: 'Christ',
            relation: 'compound_from',
            rawSnippet: 'Christ + -mas',
            isReconstructed: false,
          },
          {
            language: 'English',
            form: '-mas',
            relation: 'compound_from',
            rawSnippet: 'Christ + -mas',
            isReconstructed: false,
          },
        ],
      },
    ],
    rootResearch: [],
    identifiedRoots: [],
    relatedResearch: [],
    totalSourcesFetched: 0,
  }
  await expandLexemes(research, budget, undefined, session)
  expect(
    requests.some(
      (url) => url.hostname === 'en.wiktionary.org' && url.searchParams.get('page') === 'Christ'
    )
  ).toBe(true)
  expect(
    requests.some(
      (url) => url.hostname === 'en.wikipedia.org' && url.searchParams.get('titles') === 'christ'
    )
  ).toBe(true) // only from the earlier standalone lowercase lookup, not from Christ component
  expect(
    requests.filter(
      (url) => url.hostname === 'en.wikipedia.org' && url.searchParams.get('titles') === '-mas'
    )
  ).toHaveLength(0)
  expect(
    research.parsedChains?.some(
      (chain) =>
        chain.historyId === 'history:christmas' &&
        chain.subject?.word === 'Christ' &&
        chain.links.some((link) => link.language === 'Old English' && link.form === 'Crist')
    )
  ).toBe(true)
})
