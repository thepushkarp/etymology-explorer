import { describe, expect, test } from 'bun:test'
import { collectLinkCandidates, gateWordLink, parseSuggestion } from './wordLinks'
import { etymologyResult } from './testSupport/etymologyResult'

describe('wordLinks', () => {
  test('parseSuggestion extracts headwords from annotated strings', () => {
    expect(parseSuggestion('endure (to tolerate)')).toEqual({
      word: 'endure',
      annotation: 'to tolerate',
    })
    expect(parseSuggestion('habituate, meaning to accustom')).toEqual({ word: 'habituate' })
    expect(parseSuggestion('ad hoc')).toEqual({ word: 'ad hoc' })
  })

  test('collectLinkCandidates gathers suggestions, derived kin, and attested supported-language stages', () => {
    const result = etymologyResult({
      word: 'jungle',
      suggestions: { synonyms: ['forest (woodland)'], seeAlso: ['wilderness'] },
      roots: [
        {
          root: 'jaṅgala',
          origin: 'Sanskrit',
          meaning: 'dry ground',
          relatedWords: ['jungly', '*ghengh', 'Dschungel (German)'],
        },
      ],
      ancestryGraph: {
        branches: [
          {
            root: 'jaṅgala',
            stages: [
              { stage: 'Hindi', form: 'जंगल', note: 'forest', confidence: 'high' },
              { stage: 'Latin', form: 'silva', note: 'wood', confidence: 'high' },
              { stage: 'Sanskrit', form: '*जङ्गल', note: 'reconstructed', isReconstructed: true },
            ],
          },
        ],
      },
    })

    expect(collectLinkCandidates(result)).toEqual(['forest', 'wilderness', 'jungly', 'जंगल'])
  })

  test('gateWordLink uses canonical URLs for published targets and nofollow for untraced ones', () => {
    const targets = {
      fidelity: ['en' as const],
      chat: ['fr' as const, 'en' as const],
      sole: ['it' as const],
    }
    expect(gateWordLink(targets, 'fidelity', 'en')).toEqual({})
    expect(gateWordLink(targets, 'chat', 'en')).toEqual({ language: 'en' })
    expect(gateWordLink(targets, 'chat', 'fr')).toEqual({})
    expect(gateWordLink(targets, 'missing', 'en')).toEqual({ rel: 'nofollow' })
    expect(gateWordLink(targets, 'sole', 'en')).toEqual({ language: 'en', rel: 'nofollow' })
    expect(gateWordLink(targets, 'missing', 'it', { requirePublished: true })).toBeNull()
    expect(gateWordLink(targets, 'sole', 'it', { requirePublished: true })).toEqual({})
    expect(gateWordLink(undefined, 'sole', 'it', { requirePublished: true })).toBeNull()
  })

  test('gateWordLink guards prototype-chain keys such as constructor and toString', () => {
    for (const key of ['constructor', 'toString', '__proto__', 'valueOf']) {
      expect(gateWordLink({}, key, 'en')).toEqual({ rel: 'nofollow' })
      expect(gateWordLink({}, key, 'en', { requirePublished: true })).toBeNull()
    }
    expect(gateWordLink({ constructor: ['en' as const] }, 'constructor', 'en')).toEqual({})
    expect(
      gateWordLink({ constructor: ['fr' as const, 'en' as const] }, 'constructor', 'en')
    ).toEqual({
      language: 'en',
    })
  })
})
