import { NextRequest, NextResponse } from 'next/server'
import { getRandomWord } from '@/lib/wordlist'
import { ApiResponse } from '@/lib/types'
import { parseLanguageCode, type LanguageCode } from '@/lib/languages'
import { safeError } from '@/lib/errorUtils'
import { getTracedWords, tracedWordsInLanguage } from '@/lib/tracedWords'

export const dynamic = 'force-dynamic'
export const revalidate = 0

function randomIndex(length: number): number {
  const array = new Uint32Array(1)
  crypto.getRandomValues(array)
  return array[0] % length
}

/**
 * Published words in the selected language, so "Surprise me" lands on an
 * instant cached entry with no research or synthesis spend. A corpus read
 * failure falls back to the static discovery pools.
 */
async function randomPublishedWord(language: LanguageCode): Promise<string | null> {
  try {
    const published = tracedWordsInLanguage(await getTracedWords(), language)
    return published.length ? published[randomIndex(published.length)].word : null
  } catch (error) {
    console.error('[RandomWord] Published corpus read failed:', safeError(error))
    return null
  }
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams
  const language = parseLanguageCode(params.get('language') ?? params.get('lang'))

  if (!language) {
    return NextResponse.json<ApiResponse<null>>(
      { success: false, error: 'Unsupported language' },
      { status: 400 }
    )
  }

  const published = await randomPublishedWord(language)
  const word = published ?? getRandomWord(language)

  return NextResponse.json<ApiResponse<{ word: string; cached: boolean }>>(
    {
      success: true,
      data: { word, cached: published !== null },
    },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        Pragma: 'no-cache',
        Expires: '0',
      },
    }
  )
}
