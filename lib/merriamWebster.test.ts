import { afterEach, describe, expect, test } from 'bun:test'
import { safeError } from './errorUtils'
import {
  cleanMwTokens,
  fetchMerriamWebster,
  isMerriamWebsterEnabled,
  MERRIAM_WEBSTER_LICENSE,
} from './merriamWebster'
import type { MerriamWebsterBudgetRedis } from './merriamWebsterBudget'

const originalFetch = globalThis.fetch
const originalKey = process.env.MERRIAM_WEBSTER_API_KEY
const originalEnabled = process.env.MERRIAM_WEBSTER_ENABLED

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalKey === undefined) delete process.env.MERRIAM_WEBSTER_API_KEY
  else process.env.MERRIAM_WEBSTER_API_KEY = originalKey
  if (originalEnabled === undefined) delete process.env.MERRIAM_WEBSTER_ENABLED
  else process.env.MERRIAM_WEBSTER_ENABLED = originalEnabled
})

const allowQuota: MerriamWebsterBudgetRedis = {
  async eval() {
    return 'reserved'
  },
}

const denyQuota: MerriamWebsterBudgetRedis = {
  async eval() {
    return 'exhausted'
  },
}

describe('cleanMwTokens', () => {
  test('strips MW formatting, cross-references, and date-sense tokens cleanly', () => {
    expect(
      cleanMwTokens(
        'Middle French {it}trafique{/it}, from Old Italian {it}traffico{/it} {ma}{mat|trade|}{/ma}'
      )
    ).toBe('Middle French trafique, from Old Italian traffico — more at trade')

    expect(cleanMwTokens('1611{ds||3||}')).toBe('1611 (in sense 3)')
    expect(cleanMwTokens('before 12th century{ds|t|1|a|1}')).toBe(
      'before 12th century (in transitive sense 1a(1))'
    )
    expect(cleanMwTokens('1947{ds||||}')).toBe('1947')
    expect(
      cleanMwTokens('{bc}having great {a_link|volume} {dx_def}see {dxt|bulk||2}{/dx_def}')
    ).toBe(': having great volume (see bulk 2)')
  })
})

describe('fetchMerriamWebster', () => {
  test('returns empty without network calls when unconfigured or disabled', async () => {
    const requests: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      requests.push(String(input))
      return new Response('[]')
    }) as typeof fetch

    delete process.env.MERRIAM_WEBSTER_API_KEY
    expect(isMerriamWebsterEnabled()).toBe(false)
    expect(
      await fetchMerriamWebster('voluminous', undefined, { budgetClient: allowQuota })
    ).toEqual([])

    process.env.MERRIAM_WEBSTER_API_KEY = 'secret-mw-test-key'
    process.env.MERRIAM_WEBSTER_ENABLED = 'false'
    expect(isMerriamWebsterEnabled()).toBe(false)
    expect(
      await fetchMerriamWebster('voluminous', undefined, { budgetClient: allowQuota })
    ).toEqual([])
    expect(requests).toHaveLength(0)
  })

  test('parses exact headword homographs, rejects compounds/stems, and hides API key from output', async () => {
    process.env.MERRIAM_WEBSTER_API_KEY = 'mw-super-secret-key-999'
    delete process.env.MERRIAM_WEBSTER_ENABLED

    globalThis.fetch = (async () =>
      Response.json([
        {
          meta: { id: 'bank:1', section: 'alpha' },
          hom: 1,
          hwi: { hw: 'bank', prs: [{ mw: 'ˈbaŋk' }] },
          fl: 'noun',
          date: '13th century{ds||1||}',
          et: [['text', 'Middle English, from Scandinavian; akin to Old Norse {it}bakki{/it}']],
          def: [
            {
              sseq: [
                [
                  [
                    'sense',
                    {
                      sn: '1',
                      dt: [
                        ['text', '{bc}a mound, pile, or ridge raised above the surrounding level'],
                      ],
                    },
                  ],
                ],
              ],
            },
          ],
        },
        {
          meta: { id: 'bank:3', section: 'alpha' },
          hom: 3,
          hwi: { hw: 'bank' },
          fl: 'noun',
          date: '15th century{ds||1|a|}',
          et: [['text', 'Middle French {it}banque{/it}, from Old Italian {it}banca{/it}']],
          shortdef: ['an establishment for the custody of money'],
        },
        {
          meta: { id: 'bank holiday', section: 'alpha' },
          hwi: { hw: 'bank holiday' },
          fl: 'noun',
          date: '1778{ds||1||}',
          shortdef: ['a day on which banks are legally closed'],
        },
      ])) as unknown as typeof fetch

    const [result] = await fetchMerriamWebster('bank', undefined, { budgetClient: allowQuota })
    expect(result.provider).toBe('merriamWebster')
    expect(result.sourceFamily).toBe('merriamWebster')
    expect(result.evidenceRole).toBe('etymology')
    expect(result.data.url).toBe('https://www.merriam-webster.com/dictionary/bank')
    expect(result.data.license).toBe(MERRIAM_WEBSTER_LICENSE)
    expect(result.data.entryGroups).toHaveLength(2)
    expect(result.data.entryGroups?.map((g) => g.index)).toEqual(['bank:1', 'bank:3'])
    expect(result.data.entryGroups?.[1].etymologyText).toBe(
      'Middle French banque, from Old Italian banca'
    )
    expect(result.data.text).not.toContain('bank holiday')
    expect(result.data.text).not.toContain('mw-super-secret-key-999')
    expect(JSON.stringify(result)).not.toContain('mw-super-secret-key-999')
  })

  test('matches syllable-dotted headwords and defined run-on phrases, and ignores spelling suggestions', async () => {
    process.env.MERRIAM_WEBSTER_API_KEY = 'mw-super-secret-key-999'
    delete process.env.MERRIAM_WEBSTER_ENABLED

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/voluminous')) {
        return Response.json([
          {
            meta: { id: 'voluminous', section: 'alpha' },
            hwi: { hw: 'vo*lu*mi*nous' },
            fl: 'adjective',
            date: '1611{ds||3||}',
            et: [
              ['text', 'Late Latin {it}voluminosus{/it}, from Latin {it}volumin-, volumen{/it}'],
            ],
            shortdef: ['having or marked by great volume or bulk'],
          },
        ])
      }
      if (url.includes('/bank%20on')) {
        return Response.json([
          {
            meta: { id: 'bank:4', section: 'alpha' },
            hwi: { hw: 'bank' },
            fl: 'verb',
            dros: [
              {
                drp: 'bank on',
                date: '1884',
                def: [[{ sseq: [[['sense', { dt: [['text', '{bc}to rely on']] }]]] }]][0],
              },
            ],
          },
        ])
      }
      return Response.json(['voluminous', 'voluminously'])
    }) as typeof fetch

    const [voluminous] = await fetchMerriamWebster('voluminous', undefined, {
      budgetClient: allowQuota,
    })
    expect(voluminous.data.entryGroups?.[0].heading).toBe('voluminous (adjective)')
    expect(voluminous.data.entryGroups?.[0].etymologyText).toBe(
      'Late Latin voluminosus, from Latin volumin-, volumen'
    )

    const [phrase] = await fetchMerriamWebster('bank on', undefined, { budgetClient: allowQuota })
    expect(phrase.evidenceRole).toBe('lexical')
    expect(phrase.data.entryGroups?.[0].heading).toBe('bank on')

    // Miss returning spelling suggestions string[] yields [] rather than throwing.
    expect(
      await fetchMerriamWebster('voluminouz', undefined, { budgetClient: allowQuota })
    ).toEqual([])
  })

  test('propagates quota exhaustion and unavailability without live HTTP and redacts secret on HTTP errors', async () => {
    process.env.MERRIAM_WEBSTER_API_KEY = 'mw-secret-token-xyz'
    delete process.env.MERRIAM_WEBSTER_ENABLED

    const requests: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      requests.push(String(input))
      return new Response('Forbidden', { status: 403 })
    }) as typeof fetch

    await expect(
      fetchMerriamWebster('voluminous', undefined, { budgetClient: denyQuota })
    ).rejects.toThrow('Merriam-Webster daily query limit exhausted')
    await expect(
      fetchMerriamWebster('voluminous', undefined, { budgetClient: null })
    ).rejects.toThrow('Merriam-Webster daily quota accounting is unavailable')
    expect(requests).toHaveLength(0)

    try {
      await fetchMerriamWebster('voluminous', undefined, { budgetClient: allowQuota })
      throw new Error('expected rejection')
    } catch (error) {
      expect(safeError(error)).not.toContain('mw-secret-token-xyz')
      expect(safeError(error)).toContain('HTTP 403')
    }
  })
})
