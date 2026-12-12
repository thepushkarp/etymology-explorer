import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ImageResponse } from 'next/og'
import { SITE_HOST, SITE_SHORT_NAME } from '@/lib/site'
import { canonicalizeWord, isValidWord } from '@/lib/validation'
import { LANGUAGES, parseLanguageCode, type LanguageCode } from '@/lib/languages'
import { getCachedEntry } from '@/lib/cache'
import { resolvePrimaryPublishedLanguage } from '@/lib/corpusIndex'
import { historyEntry } from '@/lib/resultHistories'
import type { EtymologyResult } from '@/lib/types'

const fontDirectory = join(process.cwd(), 'public/fonts')

// Satori (next/og) cannot read woff2, so these Latin Extended TTFs exist solely
// for this route; the app itself loads the woff2 subsets via next/font/local.
// Lazy + memoized so a failed read rejects inside the request handler
// (500 for that request) instead of as an unhandled rejection at module load
let brandFontData: Promise<[Buffer, Buffer]> | null = null

function loadBrandFonts(): Promise<[Buffer, Buffer]> {
  brandFontData ??= Promise.all([
    readFile(join(fontDirectory, 'LibreBaskerville-Regular.ttf')),
    readFile(join(fontDirectory, 'LibreBaskerville-Italic.ttf')),
  ]).catch((error) => {
    brandFontData = null // allow retry on transient failures
    throw error
  })
  return brandFontData
}

const IMAGE_OPTIONS = { width: 1200, height: 630 }
const LONG_CACHE_CONTROL = 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=2592000'
const SHORT_CACHE_CONTROL = 'public, max-age=60, s-maxage=300, stale-while-revalidate=3600'

const NON_LATIN_PATTERN = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u
// Spacing modifier letters (e.g. ʰ, ʷ in PIE reconstructions) are absent from
// Libre Baskerville TTF and would trigger Satori's remote Google Fonts fetch.
const UNSUPPORTED_MODIFIER_PATTERN = /[\u02B0-\u02FF]/u

const MAX_HEADWORD_GRAPHEMES = 52
const MAX_LINEAGE_CHARS = 60
const MAX_SNIPPET_CHARS = 64

// Single right-pointing angle quotation mark (U+203A) is natively present in
// LibreBaskerville-Regular.ttf, unlike U+2192 (→) which forces a remote fetch.
const LINEAGE_SEPARATOR = ' › '

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function toGraphemes(text: string): string[] {
  return Array.from(graphemeSegmenter.segment(text), (segment) => segment.segment)
}

function isLatinRenderable(text: string): boolean {
  const trimmed = text.trim()
  return (
    trimmed.length > 0 &&
    !NON_LATIN_PATTERN.test(trimmed) &&
    !UNSUPPORTED_MODIFIER_PATTERN.test(trimmed)
  )
}

function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  const graphemes = toGraphemes(clean)
  if (graphemes.length <= maxChars) return clean
  const slice = graphemes.slice(0, maxChars).join('')
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace >= Math.floor(maxChars * 0.5) ? slice.slice(0, lastSpace) : slice
  return `${cut.replace(/[\s,;:.–—-]+$/, '')}…`
}

/** Split off the first grapheme (accent-colored) without breaking surrogate
 *  pairs or detaching combining diacritics from their base letter. */
function splitLeadingGrapheme(word: string): [string, string] {
  const graphemes = toGraphemes(word)
  return [graphemes[0] ?? '', graphemes.slice(1).join('')]
}

function wordFontSize(word: string): number {
  const length = toGraphemes(word).length
  if (length <= 10) return 148
  if (length <= 16) return 112
  if (length <= 22) return 84
  if (length <= 32) return 62
  if (length <= 44) return 48
  return 40
}

function extractLineageSummary(result: EtymologyResult, language: LanguageCode): string | null {
  const display = result.histories?.length ? historyEntry(result) : result
  const graph = display.ancestryGraph
  if (!graph) return null

  const rawStages = [...(graph.branches?.[0]?.stages ?? []), ...(graph.postMerge ?? [])]
  const validStages = rawStages.filter((stage) => isLatinRenderable(stage.stage))
  if (validStages.length === 0) return null

  const targetLanguage = LANGUAGES[language].englishName
  const targetWordLower = result.word.toLowerCase()

  const first = validStages[0]
  const candidateForm = isLatinRenderable(first.form)
    ? first.form.trim()
    : first.transliteration && isLatinRenderable(first.transliteration)
      ? first.transliteration.trim()
      : null
  const firstForm =
    candidateForm && candidateForm.toLowerCase() !== targetWordLower ? candidateForm : null

  const stageNames: string[] = [first.stage.trim()]
  for (let i = 1; i < validStages.length; i += 1) {
    const name = validStages[i].stage.trim()
    if (name.toLowerCase() !== stageNames.at(-1)?.toLowerCase()) {
      stageNames.push(name)
    }
  }
  if (stageNames.at(-1)?.toLowerCase() !== targetLanguage.toLowerCase()) {
    stageNames.push(targetLanguage)
  }

  // Avoid a trivial one-element summary that only repeats the target language.
  if (
    stageNames.length === 1 &&
    !firstForm &&
    stageNames[0].toLowerCase() === targetLanguage.toLowerCase()
  ) {
    return null
  }

  const buildParts = (abbreviatePie: boolean, includeForm: boolean): string[] => {
    const names = abbreviatePie
      ? stageNames.map((name) => name.replace(/^Proto-Indo-European$/i, 'PIE'))
      : [...stageNames]
    if (includeForm && firstForm) {
      names[0] = `${names[0]} ${firstForm}`
    }
    return names
  }

  const joinWithinBudget = (parts: string[]): string | null => {
    const joined = parts.join(LINEAGE_SEPARATOR)
    return joined.length <= MAX_LINEAGE_CHARS ? joined : null
  }

  const attempts = [
    () => joinWithinBudget(buildParts(false, true)),
    () => joinWithinBudget(buildParts(true, true)),
    () => {
      const parts = buildParts(true, true)
      if (parts.length <= 3) return null
      return joinWithinBudget([parts[0], parts.at(-2)!, parts.at(-1)!])
    },
    () => {
      const parts = buildParts(true, true)
      if (parts.length <= 2) return null
      return joinWithinBudget([parts[0], parts.at(-1)!])
    },
    () => joinWithinBudget(buildParts(true, false)),
    () => {
      const parts = buildParts(true, false)
      return parts.length > 2 ? joinWithinBudget([parts[0], parts.at(-1)!]) : null
    },
  ]

  for (const attempt of attempts) {
    const candidate = attempt()
    if (candidate) return candidate
  }

  return truncateText(buildParts(true, false).join(LINEAGE_SEPARATOR), MAX_LINEAGE_CHARS)
}

function extractDefinitionSnippet(result: EtymologyResult): string | null {
  const display = result.histories?.length ? historyEntry(result) : result
  const definition = display.definition?.replace(/\s+/g, ' ').trim()
  if (!definition || !isLatinRenderable(definition)) return null
  return truncateText(definition, MAX_SNIPPET_CHARS)
}

function BrandCard() {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: '#F6F1E6',
        fontFamily: 'Libre Baskerville',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'flex-start',
          lineHeight: 1,
          marginBottom: 34,
        }}
      >
        <div
          style={{
            display: 'flex',
            fontSize: 96,
            fontStyle: 'italic',
            fontWeight: 400,
            color: '#1B1A17',
            letterSpacing: '-0.06em',
            lineHeight: 1,
          }}
        >
          <span style={{ color: '#7E2A1F' }}>Etym</span>ology
        </div>
        <div
          style={{
            display: 'flex',
            fontSize: 96,
            fontStyle: 'italic',
            fontWeight: 400,
            color: '#1B1A17',
            letterSpacing: '-0.06em',
            lineHeight: 1,
            marginTop: -18,
          }}
        >
          <span style={{ color: '#7E2A1F' }}>Ex</span>plorer
        </div>
      </div>
      <div
        style={{
          fontSize: 28,
          color: '#1B1A17',
          opacity: 0.68,
          fontStyle: 'italic',
          marginBottom: 20,
        }}
      >
        Discover the roots and origins of words
      </div>
      <div
        style={{
          position: 'absolute',
          bottom: 48,
          fontSize: 18,
          color: '#1B1A17',
          opacity: 0.48,
        }}
      >
        {`${SITE_SHORT_NAME} · ${SITE_HOST}`}
      </div>
    </div>
  )
}

function Headword({ text }: { text: string }) {
  const display = truncateText(text, MAX_HEADWORD_GRAPHEMES)
  const fontSize = wordFontSize(display)
  const words = display.split(' ')

  if (words.length === 1) {
    const [initial, rest] = splitLeadingGrapheme(display)
    return (
      <div
        style={{
          display: 'flex',
          justifyContent: 'center',
          fontSize,
          fontStyle: 'italic',
          color: '#1B1A17',
          letterSpacing: '-0.04em',
          lineHeight: 1.08,
          maxWidth: 1040,
        }}
      >
        <span style={{ color: '#7E2A1F' }}>{initial}</span>
        <span>{rest}</span>
      </div>
    )
  }

  const [initial, firstRest] = splitLeadingGrapheme(words[0])
  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        justifyContent: 'center',
        columnGap: Math.round(fontSize * 0.28),
        rowGap: 6,
        fontSize,
        fontStyle: 'italic',
        color: '#1B1A17',
        letterSpacing: '-0.03em',
        lineHeight: 1.12,
        maxWidth: 1040,
        textAlign: 'center',
      }}
    >
      <span style={{ display: 'flex' }}>
        <span style={{ color: '#7E2A1F' }}>{initial}</span>
        <span>{firstRest}</span>
      </span>
      {words.slice(1).map((token, index) => (
        <span key={`${token}-${index}`}>{token}</span>
      ))}
    </div>
  )
}

function WordCard({
  word,
  language,
  subtitle,
  lineage,
}: {
  word: string
  language?: LanguageCode
  subtitle?: string
  lineage?: string
}) {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: '#F6F1E6',
        fontFamily: 'Libre Baskerville',
        padding: '64px 80px',
      }}
    >
      <div
        style={{
          display: 'flex',
          fontSize: 24,
          textTransform: 'uppercase',
          letterSpacing: '0.24em',
          color: '#1B1A17',
          opacity: 0.6,
          marginBottom: 26,
        }}
      >
        {language ? `the ${LANGUAGES[language].englishName} etymology of` : 'the etymology of'}
      </div>
      <Headword text={word} />
      {subtitle && (
        <div
          style={{
            display: 'flex',
            marginTop: 20,
            fontSize: 26,
            color: '#1B1A17',
            opacity: 0.65,
            maxWidth: 1000,
            textAlign: 'center',
          }}
        >
          {subtitle}
        </div>
      )}
      {lineage && (
        <div
          style={{
            display: 'flex',
            marginTop: subtitle ? 12 : 22,
            fontSize: 24,
            fontStyle: 'italic',
            color: '#1B1A17',
            opacity: 0.62,
            maxWidth: 1000,
            textAlign: 'center',
          }}
        >
          {lineage}
        </div>
      )}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 14,
          marginTop: 34,
          color: '#1B1A17',
          opacity: 0.35,
        }}
      >
        <div style={{ width: 48, height: 1, backgroundColor: '#1B1A17' }} />
        <div style={{ fontSize: 22, fontStyle: 'italic' }}>§</div>
        <div style={{ width: 48, height: 1, backgroundColor: '#1B1A17' }} />
      </div>
      <div
        style={{
          position: 'absolute',
          bottom: 44,
          fontSize: 18,
          color: '#1B1A17',
          opacity: 0.48,
        }}
      >
        {`${SITE_SHORT_NAME} · ${SITE_HOST}`}
      </div>
    </div>
  )
}

export async function GET(request: Request) {
  const url = new URL(request.url)
  const rawWord = url.searchParams.get('word')
  const languageHint = url.searchParams.get('language')
  const parsedLanguage = languageHint ? parseLanguageCode(languageHint) : undefined
  const word = rawWord ? canonicalizeWord(rawWord) : ''
  const isValidRequest = Boolean(word && isValidWord(word)) && parsedLanguage !== null

  const [[regularFont, italicFont], cached] = await Promise.all([
    loadBrandFonts(),
    isValidRequest ? getCachedEntry(word) : Promise.resolve(null),
  ])

  const fonts = [
    {
      name: 'Libre Baskerville',
      data: regularFont,
      weight: 400 as const,
      style: 'normal' as const,
    },
    {
      name: 'Libre Baskerville',
      data: italicFont,
      weight: 400 as const,
      style: 'italic' as const,
    },
  ]

  if (!rawWord || !isValidRequest) {
    return new ImageResponse(<BrandCard />, {
      ...IMAGE_OPTIONS,
      fonts,
      headers: { 'Cache-Control': LONG_CACHE_CONTROL },
    })
  }

  const language = parsedLanguage ?? undefined
  const selected = language ?? resolvePrimaryPublishedLanguage(cached?.entry)
  const result = selected ? cached?.entry.entries[selected] : undefined

  // Only render branded word cards for durable cached entries so arbitrary
  // user-supplied strings cannot mint EtymEx-branded social cards.
  if (!cached || !selected || !result) {
    return new ImageResponse(<BrandCard />, {
      ...IMAGE_OPTIONS,
      fonts,
      headers: { 'Cache-Control': SHORT_CACHE_CONTROL },
    })
  }

  const display = result.histories?.length ? historyEntry(result) : result
  const lineage = extractLineageSummary(result, selected) ?? undefined
  const isNonLatinWord = NON_LATIN_PATTERN.test(word)

  // Satori cannot shape Indic, Arabic, or CJK with our Latin-only font.
  if (isNonLatinWord) {
    const languageName = LANGUAGES[selected].englishName
    const rawRomanization = display.transliteration ?? result.transliteration
    const romanization =
      rawRomanization && isLatinRenderable(rawRomanization) ? rawRomanization.trim() : null

    if (romanization) {
      return new ImageResponse(
        <WordCard
          word={romanization}
          language={language}
          subtitle={`${languageName} word origin`}
          lineage={lineage}
        />,
        {
          ...IMAGE_OPTIONS,
          fonts,
          headers: { 'Cache-Control': LONG_CACHE_CONTROL },
        }
      )
    }

    const contextSnippet = lineage ?? extractDefinitionSnippet(result) ?? undefined
    return new ImageResponse(
      <WordCard
        word={`${languageName} word origin`}
        language={language}
        lineage={contextSnippet}
      />,
      {
        ...IMAGE_OPTIONS,
        fonts,
        headers: { 'Cache-Control': LONG_CACHE_CONTROL },
      }
    )
  }

  return new ImageResponse(<WordCard word={word} language={language} lineage={lineage} />, {
    ...IMAGE_OPTIONS,
    fonts,
    headers: { 'Cache-Control': LONG_CACHE_CONTROL },
  })
}
