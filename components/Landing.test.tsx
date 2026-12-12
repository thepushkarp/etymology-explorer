import { describe, expect, mock, test } from 'bun:test'
import * as navigation from 'next/navigation'
import { renderToStaticMarkup } from 'react-dom/server'
import { CURATED_WORDS, PREFERRED_FEATURED_EXAMPLES } from '@/lib/landingExamples'
import { SUPPORTED_LANGUAGE_CODES } from '@/lib/languages'

// Static rendering has no mounted app router; the links themselves need none.
const router = { push() {}, replace() {}, prefetch() {}, back() {}, forward() {}, refresh() {} }
mock.module('next/navigation', () => ({ ...navigation, useRouter: () => router }))
const { DIE_FACES, Landing } = await import('./Landing')

describe('Dice3D geometry', () => {
  test('forms a standard counterclockwise Western six-sided die with 1 on top, 3 in front, and 5 on the right', () => {
    expect(DIE_FACES).toHaveLength(6)
    const count = (transform: string) => {
      const face = DIE_FACES.find((item) => item.transform === transform)
      expect(face).toBeDefined()
      return face!.pips.length
    }

    const front = count('translateZ(8px)')
    const back = count('rotateY(180deg) translateZ(8px)')
    const right = count('rotateY(90deg) translateZ(8px)')
    const left = count('rotateY(-90deg) translateZ(8px)')
    const top = count('rotateX(90deg) translateZ(8px)')
    const bottom = count('rotateX(-90deg) translateZ(8px)')

    // All six face values 1..6 present once
    expect([front, back, right, left, top, bottom].sort()).toEqual([1, 2, 3, 4, 5, 6])
    // Opposite faces sum to 7
    expect(front + back).toBe(7)
    expect(right + left).toBe(7)
    expect(top + bottom).toBe(7)
    // Top=1, Left=2, Front=3 runs counterclockwise; hover reveals Top=1, Front=3, Right=5
    expect(top).toBe(1)
    expect(left).toBe(2)
    expect(front).toBe(3)
    expect(right).toBe(5)
  })
})

function wordHrefs(html: string): string[] {
  return [...html.matchAll(/href="(\/word\/[^"]+)"/g)].map((match) => decodeURI(match[1]))
}

describe('Landing initial HTML', () => {
  test('renders published featured words as real word links, never a shimmer', () => {
    const html = renderToStaticMarkup(
      <Landing
        initialFeatured={[
          { word: 'serendipity', language: 'en', summary: 'coined by Horace Walpole in 1754' },
          { word: '電話', language: 'ja' },
          { word: 'کتاب', language: 'ur', summary: 'an Arabic word carried through Persian' },
          { word: 'untold', language: 'en' },
        ]}
      />
    )
    const hrefs = wordHrefs(html)
    expect(hrefs).toHaveLength(4)
    expect(hrefs.slice(0, 3)).toEqual(['/word/serendipity', '/word/電話', '/word/کتاب'])
    // A word with neither a saved summary nor a curated teaser is left out.
    expect(hrefs).not.toContain('/word/untold')
    expect(html).toContain('coined by Horace Walpole in 1754')
    // The curated teaser covers a published curated word without a summary.
    expect(html).toContain(CURATED_WORDS.ja[0].teaser)
    expect(html).toContain('Explore a word')
    expect(html).not.toContain('shimmer')
    expect(html).not.toContain('Loading words to explore')
  })

  test('falls back to curated compile-time examples when nothing is featured', () => {
    const html = renderToStaticMarkup(<Landing initialFeatured={[]} />)
    const hrefs = wordHrefs(html)
    expect(hrefs).toEqual(
      SUPPORTED_LANGUAGE_CODES.slice(0, 4).map((code) => `/word/${CURATED_WORDS[code][0].word}`)
    )
    expect(html).toContain('Start here')
    expect(html).not.toContain('shimmer')
  })

  test('isolates non-Latin words with lang, dir, and bdi inside English link labels', () => {
    const html = renderToStaticMarkup(
      <Landing
        initialFeatured={[
          { word: 'کتاب', language: 'ur', summary: 'an Arabic word carried through Persian' },
          { word: 'पानी', language: 'hi', summary: 'inherited through Indo-Aryan speech' },
        ]}
      />
    )
    expect(html).toContain('<bdi lang="ur" dir="rtl">کتاب</bdi>')
    expect(html).toContain('<bdi lang="hi" dir="ltr">पानी</bdi>')
    expect(html).toContain('lang="en" dir="auto"')
  })

  test('links to the word index for browsing', () => {
    const html = renderToStaticMarkup(<Landing />)
    expect(html).toContain('href="/words"')
    expect(html).toContain('Browse the word index')
  })

  test('qualifies secondary-language featured links in Auto mode while keeping primary links bare', () => {
    const html = renderToStaticMarkup(
      <Landing
        initialFeatured={[
          {
            word: 'serendipity',
            language: 'en',
            primaryLanguage: 'en',
            summary: 'coined by Horace Walpole in 1754',
          },
          {
            word: 'chat',
            language: 'fr',
            primaryLanguage: 'en',
            summary: 'French for cat, from Late Latin cattus',
          },
        ]}
      />
    )
    const hrefs = wordHrefs(html)
    expect(hrefs.slice(0, 2)).toEqual(['/word/serendipity', '/word/fr/chat'])
  })
})

describe('PREFERRED_FEATURED_EXAMPLES', () => {
  test('asks for every curated example, Auto picks first, each with its language', () => {
    expect(PREFERRED_FEATURED_EXAMPLES).toHaveLength(
      SUPPORTED_LANGUAGE_CODES.reduce((total, code) => total + CURATED_WORDS[code].length, 0)
    )
    expect(PREFERRED_FEATURED_EXAMPLES.slice(0, SUPPORTED_LANGUAGE_CODES.length)).toEqual(
      SUPPORTED_LANGUAGE_CODES.map((language) => ({
        word: CURATED_WORDS[language][0].word,
        language,
      }))
    )
  })
})
