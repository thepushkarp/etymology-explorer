import { afterEach, describe, expect, test } from 'bun:test'
import { conductAgenticResearch } from './research'
import { finalizeResult } from './llm'
import type { MerriamWebsterBudgetRedis } from './merriamWebsterBudget'

const originalFetch = globalThis.fetch
const originalMwKey = process.env.MERRIAM_WEBSTER_API_KEY
const originalMwEnabled = process.env.MERRIAM_WEBSTER_ENABLED

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalMwKey === undefined) delete process.env.MERRIAM_WEBSTER_API_KEY
  else process.env.MERRIAM_WEBSTER_API_KEY = originalMwKey
  if (originalMwEnabled === undefined) delete process.env.MERRIAM_WEBSTER_ENABLED
  else process.env.MERRIAM_WEBSTER_ENABLED = originalMwEnabled
})

const allowMwQuota: MerriamWebsterBudgetRedis = {
  async eval() {
    return 'reserved'
  },
}

describe('fallback-to-primary promotions and multilingual fallback', () => {
  test('promotes Etymonline or Merriam-Webster to primary when Wiktionary is a definitions-only stub', async () => {
    process.env.MERRIAM_WEBSTER_API_KEY = 'test-mw-key'
    delete process.env.MERRIAM_WEBSTER_ENABLED

    globalThis.fetch = (async (input: string | URL | Request) => {
      const { hostname } = new URL(String(input))
      if (hostname === 'en.wiktionary.org') {
        return Response.json({
          parse: {
            title: 'voluminous',
            text: '<h2 id="English">English</h2><h3 id="Adjective">Adjective</h3><p>Having large volume.</p>',
            tocdata: {
              sections: [
                { index: '1', line: 'English', anchor: 'English', hLevel: 2, number: '1' },
                { index: '2', line: 'Adjective', anchor: 'Adjective', hLevel: 3, number: '1.1' },
              ],
            },
          },
        })
      }
      if (hostname === 'www.dictionaryapi.com') {
        return Response.json([
          {
            meta: { id: 'voluminous', section: 'alpha' },
            hwi: { hw: 'vo*lu*mi*nous' },
            fl: 'adjective',
            date: '1611{ds||3||}',
            et: [
              ['text', 'Late Latin {it}voluminosus{/it}, from Latin {it}volumin-, volumen{/it}'],
            ],
            shortdef: ['having great volume'],
          },
        ])
      }
      return new Response('', { status: 404 })
    }) as typeof fetch

    const context = await conductAgenticResearch('voluminous', {
      language: 'en',
      skipOptionalSources: true,
      merriamWebsterBudgetClient: allowMwQuota,
    })

    expect(context.entryContexts?.[0].source).toBe('merriamWebster')
    expect(
      context.parsedChains?.some(
        (chain) =>
          !chain.corroborationOnly &&
          chain.provider === 'merriamWebster' &&
          chain.links.some((link) => link.language === 'Late Latin' && link.form === 'voluminosus')
      )
    ).toBe(true)
  })

  test('corroborates unambiguous single-history primary stages to high confidence without rescuing ungrounded roots', async () => {
    process.env.MERRIAM_WEBSTER_API_KEY = 'test-mw-key'
    delete process.env.MERRIAM_WEBSTER_ENABLED

    globalThis.fetch = (async (input: string | URL | Request) => {
      const parsed = new URL(String(input))
      if (parsed.hostname === 'en.wiktionary.org' && parsed.search.includes('voluminous')) {
        return Response.json({
          parse: {
            title: 'voluminous',
            text: '<h2 id="English">English</h2><h3 id="Etymology">Etymology</h3><p>From Late Latin voluminosus.</p><h3 id="Adjective">Adjective</h3><p>Having great volume.</p>',
            tocdata: {
              sections: [
                { index: '1', line: 'English', anchor: 'English', hLevel: 2, number: '1' },
                { index: '2', line: 'Etymology', anchor: 'Etymology', hLevel: 3, number: '1.1' },
                { index: '3', line: 'Adjective', anchor: 'Adjective', hLevel: 3, number: '1.2' },
              ],
            },
          },
        })
      }
      if (parsed.hostname === 'www.dictionaryapi.com') {
        return Response.json([
          {
            meta: { id: 'voluminous', section: 'alpha' },
            hwi: { hw: 'vo*lu*mi*nous' },
            fl: 'adjective',
            date: '1611{ds||3||}',
            et: [
              ['text', 'Late Latin {it}voluminosus{/it}, from Proto-Indo-European {it}*wel-{/it}'],
            ],
            shortdef: ['having great volume'],
          },
        ])
      }
      return new Response('', { status: 404 })
    }) as typeof fetch

    const context = await conductAgenticResearch('voluminous', {
      language: 'en',
      skipOptionalSources: true,
      merriamWebsterBudgetClient: allowMwQuota,
    })

    const primaryEntry = context.entryContexts![0]
    expect(primaryEntry.source).toBe('wiktionary')
    expect(
      context.parsedChains?.some(
        (chain) => chain.corroborationOnly && chain.provider === 'merriamWebster'
      )
    ).toBe(true)

    const graphHistory = context.lexicalGraph!.histories[0]
    const rawResult = {
      word: 'voluminous',
      language: 'en' as const,
      pronunciation: '/vəˈluːmɪnəs/',
      definition: 'Having great volume.',
      primaryHistoryId: graphHistory.id,
      histories: [
        {
          id: graphHistory.id,
          label: 'Large in volume',
          entryKind: graphHistory.entryKind,
          queryNodeId: graphHistory.queryNodeId,
          lemmaNodeId: graphHistory.lemmaNodeId,
          evidenceScopeIds: graphHistory.evidenceScopeIds,
          pronunciation: '/vəˈluːmɪnəs/',
          definition: 'Having great volume.',
          roots: [
            {
              root: 'voluminosus',
              origin: 'Late Latin',
              meaning: 'full of coils',
              relatedWords: [],
            },
          ],
          ancestryGraph: {
            branches: [
              {
                root: 'voluminosus',
                stages: [
                  // Present ONLY in corroborationOnly MW chain -> must be pruned as ungrounded reconstructed!
                  { stage: 'Proto-Indo-European', form: '*wel-', note: 'to turn' },
                  // Present in BOTH primary Wiktionary and corroborating MW -> must reach HIGH confidence!
                  { stage: 'Late Latin', form: 'voluminosus', note: 'full of coils' },
                ],
              },
            ],
          },
          lore: 'Voluminous means having great volume and comes from Late Latin voluminosus.',
          examples: [
            { text: 'The voluminous report filled three binders on the desk.' },
            { text: 'She wore a voluminous coat against the winter wind.' },
          ],
          partsOfSpeech: [{ pos: 'adjective' as const, definition: 'Having great volume.' }],
        },
      ],
      roots: [
        { root: 'voluminosus', origin: 'Late Latin', meaning: 'full of coils', relatedWords: [] },
      ],
      ancestryGraph: { branches: [] },
      lore: 'Voluminous means having great volume.',
      sources: [],
    }

    const finalized = finalizeResult(rawResult, context, 'standard')
    const stages = finalized.histories![0].ancestryGraph.branches[0].stages
    // Reconstructed PIE stage from corroboration-only chain must NOT survive pruning.
    expect(stages.map((s) => s.form)).toEqual(['voluminosus'])
    // Primary-attested stage corroborated by Merriam-Webster reaches high confidence across 2 families.
    expect(stages[0].confidence).toBe('high')
    expect(stages[0].evidence?.map((e) => e.sourceFamily).sort()).toEqual([
      'merriamWebster',
      'wiktionary',
    ])
  })

  test('FreeDictionaryAPI fallback runs for Hindi and Japanese only when direct Wiktionary misses', async () => {
    for (const [language, word] of [
      ['hi', 'नमस्ते'],
      ['ja', '電話'],
    ] as const) {
      const hosts: string[] = []
      globalThis.fetch = (async (input: string | URL | Request) => {
        const { hostname } = new URL(String(input))
        hosts.push(hostname)
        if (hostname === 'freedictionaryapi.com') {
          return Response.json({
            word,
            entries: [
              { word, language: { code: language }, senses: [{ definition: 'Fallback sense.' }] },
            ],
            source: {
              url: `https://en.wiktionary.org/wiki/${encodeURIComponent(word)}`,
              license: {
                name: 'CC BY-SA 4.0',
                url: 'https://creativecommons.org/licenses/by-sa/4.0/',
              },
            },
          })
        }
        return new Response('', { status: 404 })
      }) as typeof fetch

      const context = await conductAgenticResearch(word, {
        language,
        skipOptionalSources: true,
      })
      expect(hosts.filter((host) => host === 'freedictionaryapi.com')).toHaveLength(1)
      expect(context.mainWord.multilingualDictionary?.license).toContain('FreeDictionaryAPI.com')
    }
  })

  test('preserves Merriam-Webster quota exhaustion and unavailability as incomplete research outcomes', async () => {
    process.env.MERRIAM_WEBSTER_API_KEY = 'test-mw-key'
    delete process.env.MERRIAM_WEBSTER_ENABLED

    globalThis.fetch = (async () => new Response('', { status: 404 })) as unknown as typeof fetch

    const exhaustedQuota: MerriamWebsterBudgetRedis = {
      async eval() {
        return 'exhausted'
      },
    }

    const exhaustedContext = await conductAgenticResearch('voluminous', {
      language: 'en',
      skipOptionalSources: true,
      merriamWebsterBudgetClient: exhaustedQuota,
    })
    expect(exhaustedContext.incompleteResearch).toBe(true)
    expect(
      exhaustedContext.sourceOutcomes?.find((item) => item.source === 'merriamWebster')?.outcome
        .status
    ).toBe('budget_skipped')

    const unavailableContext = await conductAgenticResearch('voluminous', {
      language: 'en',
      skipOptionalSources: true,
      merriamWebsterBudgetClient: null,
    })
    expect(unavailableContext.incompleteResearch).toBe(true)
    expect(
      unavailableContext.sourceOutcomes?.find((item) => item.source === 'merriamWebster')?.outcome
        .status
    ).toBe('unavailable')
  })
})
