import { describe, expect, test } from 'bun:test'
import { deriveEntryContexts } from './lexemeEntries'
import type { SourceData } from './types'

const wiktionary: SourceData = {
  url: 'https://it.wiktionary.org/wiki/vite',
  text: 'Etimologia dal latino vītis. Sostantivo pianta. Forma flessa plurale di vita.',
  entryGroups: [
    {
      index: '1',
      number: '1',
      heading: 'Etimologia',
      anchor: 'Etimologia',
      level: 3,
      text: 'Etimologia dal latino vītis. Sostantivo pianta. Forma flessa plurale di vita.',
      sections: [
        {
          index: '2',
          number: '1.1',
          heading: 'Sostantivo',
          anchor: 'Sostantivo',
          level: 4,
          path: ['Sostantivo'],
          text: 'Sostantivo pianta.',
        },
        {
          index: '3',
          number: '1.2',
          heading: 'Forma flessa',
          anchor: 'Forma_flessa',
          level: 4,
          path: ['Forma flessa'],
          text: 'Forma flessa plurale di vita.',
        },
        {
          index: '4',
          number: '1.3',
          heading: 'Pronuncia',
          anchor: 'Pronuncia',
          level: 4,
          path: ['Pronuncia'],
          text: 'Pronuncia della forma plurale di vita e altri esempi.',
        },
      ],
    },
  ],
}

const wikidata: SourceData = {
  url: 'https://www.wikidata.org/wiki/L1189102',
  text: JSON.stringify({
    entities: {
      L1189102: {
        lemmas: { it: { language: 'it', value: 'vite' } },
      },
      L43224: {
        lemmas: { it: { language: 'it', value: 'vita' } },
        forms: [{ representations: { it: { language: 'it', value: 'vite' } } }],
      },
    },
  }),
}

describe('deriveEntryContexts', () => {
  test('specialist homographs retain independent scopes and entry URLs', () => {
    const source: SourceData = {
      text: 'Two independent entries.',
      url: 'https://example.test/word/manga',
      entryGroups: ['fruit', 'sleeve'].map((meaning, index) => ({
        index: String(index),
        number: String(index),
        heading: `manga ${index + 1}`,
        anchor: `manga-${index + 1}`,
        level: 2,
        text: meaning,
        sections: [],
        sourceUrl: `https://example.test/word/manga-${index + 1}`,
      })),
    }
    const entries = deriveEntryContexts('manga', 'pt', 'michaelis', source, null)
    expect(entries).toHaveLength(2)
    expect(new Set(entries.map((entry) => entry.evidenceScopeId)).size).toBe(2)
    expect(entries.map((entry) => entry.sourceUrl)).toEqual(
      source.entryGroups!.map((group) => group.sourceUrl!)
    )
    expect(entries.map((entry) => entry.text)).toEqual(['fruit', 'sleeve'])
  })
  test('keeps accented lemma and unaccented inflection identity separate', () => {
    const source = structuredClone(wiktionary)
    source.entryGroups![0].sections[1].text = 'Forma flessa plurale di víté.'
    const identity: SourceData = {
      url: 'https://www.wikidata.org/wiki/L1',
      text: JSON.stringify({
        entities: {
          L1: {
            lemmas: { it: { language: 'it', value: 'víté' } },
            forms: [{ representations: { it: { language: 'it', value: 'vite' } } }],
          },
        },
      }),
    }
    const contexts = deriveEntryContexts('vite', 'it', 'wiktionaryNative', source, identity)
    expect(contexts.some((entry) => entry.entryKind === 'lemma')).toBe(false)
    expect(contexts.find((entry) => entry.entryKind === 'form')?.formOf?.word).toBe('víté')
  })

  test('uses structured lemma/form identity to split a same-spelling form history', () => {
    const contexts = deriveEntryContexts('vite', 'it', 'wiktionaryNative', wiktionary, wikidata)

    expect(contexts).toHaveLength(2)
    expect(contexts.map((context) => context.entryKind)).toEqual(['lemma', 'form'])
    expect(contexts[1].formOf).toEqual({ word: 'vita', language: 'it' })
    expect(contexts[0].text).not.toContain('plurale di vita')
    expect(contexts[0].evidenceScopeId).not.toBe(contexts[1].evidenceScopeId)
  })

  test('keeps each group reading attached to its own context identities', () => {
    const source = structuredClone(wiktionary)
    source.entryGroups![0].transliteration = 'first reading'
    source.entryGroups!.push({
      ...source.entryGroups![0],
      anchor: 'other',
      transliteration: 'other reading',
    })
    const contexts = deriveEntryContexts('vite', 'it', 'wiktionaryNative', source, wikidata)
    expect(contexts.map((context) => context.transliteration)).toEqual([
      'first reading',
      'first reading',
      'other reading',
      'other reading',
    ])
  })

  test('a target mention cannot bind group counterparts to split histories', () => {
    const source = structuredClone(wiktionary)
    source.entryGroups![0].counterparts = [{ word: 'کتاب', language: 'ur' }]
    source.entryGroups![0].sections[1].text += ' Unrelated donor کتاب.'
    source.entryGroups![0].text += '\nUnrelated donor کتاب.'
    source.entryGroups!.push({
      ...source.entryGroups![0],
      anchor: 'other',
      counterparts: undefined,
    })
    const contexts = deriveEntryContexts('vite', 'it', 'wiktionaryNative', source, wikidata)
    expect(contexts).toHaveLength(4)
    expect(contexts.every((context) => !context.counterparts)).toBe(true)
    const singletons = deriveEntryContexts('vite', 'it', 'wiktionaryNative', source, null)
    expect(singletons[0].counterparts).toEqual([{ word: 'کتاب', language: 'ur' }])
    expect(singletons[1].counterparts).toBeUndefined()
  })

  test('does not classify a form from localized heading text alone', () => {
    const contexts = deriveEntryContexts('vite', 'it', 'wiktionaryNative', wiktionary, null)
    expect(contexts).toHaveLength(1)
    expect(contexts[0].entryKind).toBe('unresolved')
  })

  test('splits source-explicit POS etymologies without interpreting their localized names', () => {
    const source: SourceData = {
      url: 'https://fr.wiktionary.org/wiki/fils',
      text: '(Nom commun 1) Du latin filius.\n(Nom commun 2) De fals.\nNom commun 1 fils.\nNom commun 2 monnaie.',
      entryGroups: [
        {
          index: '1',
          number: '1',
          heading: 'Étymologie',
          anchor: 'Etymologie',
          level: 3,
          text: '(Nom commun 1) Du latin filius.\n(Nom commun 2) De fals.\nNom commun 1 fils.\nNom commun 2 monnaie.',
          sections: [
            {
              index: '2',
              number: '1.1',
              heading: 'Nom commun 1',
              anchor: 'Nom_1',
              level: 4,
              path: ['Nom commun 1'],
              text: 'Nom commun 1 fils.',
            },
            {
              index: '3',
              number: '1.2',
              heading: 'Nom commun 2',
              anchor: 'Nom_2',
              level: 4,
              path: ['Nom commun 2'],
              text: 'Nom commun 2 monnaie.',
            },
          ],
        },
      ],
    }
    const identity: SourceData = {
      url: 'https://www.wikidata.org/wiki/L1',
      text: JSON.stringify({
        entities: { L1: { lemmas: { fr: { language: 'fr', value: 'fils' } } } },
      }),
    }

    const contexts = deriveEntryContexts('fils', 'fr', 'wiktionaryNative', source, identity)
    expect(contexts).toHaveLength(2)
    expect(contexts.map((context) => context.heading)).toEqual(['Nom commun 1', 'Nom commun 2'])
    expect(contexts[0].text).not.toContain('fals')
    expect(contexts[1].text).not.toContain('filius')
  })

  test('splits numbered etymology blocks inside an otherwise shared source group', () => {
    const source: SourceData = {
      url: 'https://pt.wiktionary.org/wiki/sede',
      text: '- Substantivo (1-2):\nDo latim sedes.\n- Substantivo (3-4):\nDo latim sitis.\nPronúncia',
      entryGroups: [
        {
          index: '1',
          number: '1',
          heading: 'Etimologia',
          anchor: 'Etimologia',
          level: 3,
          text: '- Substantivo (1-2):\nDo latim sedes.\n- Substantivo (3-4):\nDo latim sitis.\nPronúncia',
          sections: [
            {
              index: '2',
              number: '1.1',
              heading: 'Pronúncia',
              anchor: 'Pronuncia',
              level: 4,
              path: ['Pronúncia'],
              text: 'Pronúncia',
            },
          ],
        },
      ],
    }

    const contexts = deriveEntryContexts('sede', 'pt', 'wiktionaryNative', source, null)
    expect(contexts).toHaveLength(2)
    expect(contexts[0].text).toContain('sedes')
    expect(contexts[0].text).not.toContain('sitis')
    expect(contexts[1].text).toContain('sitis')

    source.url = 'https://pt.wiktionary.org/wiki/manga'
    source.text =
      'Etimologia\n[editar]\nDe 1 (fruta): do malaiala മാങ്ങ (māṅṅa)\nDe 2 (vestuário): do latim manica\nPronúncia'
    source.entryGroups![0].text = source.text
    const inline = deriveEntryContexts('manga', 'pt', 'wiktionaryNative', source, null)
    expect(inline.map((entry) => entry.heading)).toEqual(['De 1 (fruta)', 'De 2 (vestuário)'])
    expect(inline[0].text).toContain('മാങ്ങ (māṅṅa)')
    expect(inline[0].text).not.toContain('manica')
    expect(inline[1].text).toBe('De 2 (vestuário): do latim manica')
    expect(inline[0].evidenceScopeId).not.toBe(inline[1].evidenceScopeId)
  })
})

test('multiword form targets match whole phrase rather than individual tokens', () => {
  const source = structuredClone(wiktionary)
  source.entryGroups![0].sections[1].text = 'Forma flessa plurale di ferro da stiro.'
  const identity: SourceData = {
    url: 'https://www.wikidata.org/wiki/L1',
    text: JSON.stringify({
      entities: {
        L1: {
          lemmas: { it: { language: 'it', value: 'ferro da stiro' } },
          forms: [{ representations: { it: { language: 'it', value: 'ferri da stiro' } } }],
        },
      },
    }),
  }
  const contexts = deriveEntryContexts('ferri da stiro', 'it', 'wiktionaryNative', source, identity)
  expect(contexts.find((context) => context.entryKind === 'form')?.formOf?.word).toBe(
    'ferro da stiro'
  )
})

test('all source-explicit histories survive beyond four entries', () => {
  const source = structuredClone(wiktionary)
  source.entryGroups = Array.from({ length: 7 }, (_, index) => ({
    ...wiktionary.entryGroups![0],
    anchor: `Etimologia_${index}`,
    sections: [],
    text: `History ${index}`,
  }))
  expect(deriveEntryContexts('vite', 'it', 'wiktionaryNative', source, null)).toHaveLength(7)
})

describe('English form-of identity', () => {
  const page = (definitions: string[], hasIndependentEntry: boolean): SourceData => {
    const sections = [
      { heading: 'Pronunciation', text: 'IPA: /ˈplʌmɪtɪd/' },
      ...definitions.map((text, index) => ({ heading: index ? 'Adjective' : 'Verb', text })),
    ].map((section, index) => ({
      index: String(index + 2),
      number: `1.${index + 1}`,
      heading: section.heading,
      anchor: section.heading,
      level: 3,
      path: [section.heading],
      text: section.text,
    }))
    return {
      url: 'https://en.wiktionary.org/wiki/plummeted',
      text: sections.map((section) => section.text).join('\n'),
      entryGroups: [
        {
          index: '1',
          number: '1',
          heading: 'English',
          anchor: 'English',
          level: 2,
          text: sections.map((section) => section.text).join('\n'),
          sections,
        },
      ],
      lookup: {
        readings: [],
        forms: [],
        hasIndependentEntry,
        targets: [{ word: 'plummet', language: 'en', relationship: 'form' }],
      },
    }
  }

  test('a past-tense page becomes one form history of its lemma', () => {
    const contexts = deriveEntryContexts(
      'plummeted',
      'en',
      'wiktionary',
      page(['plummeted simple past and past participle of plummet'], false),
      null
    )
    expect(contexts).toHaveLength(1)
    expect(contexts[0].entryKind).toBe('form')
    expect(contexts[0].formOf).toEqual({ word: 'plummet', language: 'en' })
    expect(contexts[0].heading).toBe('Verb')
  })

  test('a section mixing an independent sense with a form-of sense stays one lemma history', () => {
    const source = page(
      ['plummeted simple past and past participle of plummet\nfallen steeply, as prices'],
      true
    )
    const contexts = deriveEntryContexts('plummeted', 'en', 'wiktionary', source, null)
    expect(contexts).toHaveLength(1)
    expect(contexts[0].entryKind).toBe('lemma')
    expect(contexts[0].text).toContain('fallen steeply')
  })

  test('without form-of markup an English page stays a lemma', () => {
    const source = page(['plummeted simple past and past participle of plummet'], false)
    delete source.lookup
    const contexts = deriveEntryContexts('plummeted', 'en', 'wiktionary', source, null)
    expect(contexts).toHaveLength(1)
    expect(contexts[0].entryKind).toBe('lemma')
    expect(contexts[0].formOf).toBeUndefined()
  })
})

describe('form-only pages in native editions', () => {
  // Mirrors pt.wiktionary's cantaram page: one language heading, one "Forma verbal"
  // section, no etymology heading, and Wikidata naming the query as a form of cantar.
  const definition =
    'Forma verbal\ncan.ta.ram\nterceira pessoa do plural do pretérito perfeito do modo indicativo do verbo cantar\nterceira pessoa do plural do pretérito mais-que-perfeito do modo indicativo do verbo cantar'
  const source = (extraSections: { heading: string; text: string }[] = []): SourceData => {
    const sections = [{ heading: 'Forma verbal', text: definition }, ...extraSections].map(
      (section, index) => ({
        index: String(index + 2),
        number: `1.${index + 1}`,
        heading: section.heading,
        anchor: section.heading.replace(/ /g, '_'),
        level: 2,
        path: [section.heading],
        text: section.text,
      })
    )
    const text = ['Português', ...sections.map((section) => section.text)].join('\n')
    return {
      url: 'https://pt.wiktionary.org/wiki/cantaram',
      text,
      entryGroups: [
        {
          index: '1',
          number: '1',
          heading: 'Português',
          anchor: 'Português',
          level: 1,
          text,
          sections,
        },
      ],
    }
  }
  const identity: SourceData = {
    url: 'https://www.wikidata.org/wiki/L1',
    text: JSON.stringify({
      entities: {
        L1: {
          lemmas: { pt: { language: 'pt', value: 'cantar' } },
          forms: [{ representations: { pt: { language: 'pt', value: 'cantaram' } } }],
        },
      },
    }),
  }

  test('the language heading left after the form section is not a history of its own', () => {
    const contexts = deriveEntryContexts('cantaram', 'pt', 'wiktionaryNative', source(), identity)
    expect(contexts).toHaveLength(1)
    expect(contexts[0].entryKind).toBe('form')
    expect(contexts[0].formOf).toEqual({ word: 'cantar', language: 'pt' })
  })

  test('a section left beside the form section still keeps its own history', () => {
    const contexts = deriveEntryContexts(
      'cantaram',
      'pt',
      'wiktionaryNative',
      source([{ heading: 'Substantivo', text: 'Substantivo\nindependent sense' }]),
      identity
    )
    expect(contexts.map((context) => context.entryKind)).toEqual(['unresolved', 'form'])
    expect(contexts[0].text).toContain('independent sense')
  })
})
