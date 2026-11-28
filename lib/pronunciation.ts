import { canonicalizeWord } from './orthography'
import type { LanguageCode } from './languages'

export const PRONUNCIATION_REVISION = 4

/** A single IPA transcription, without dictionary delimiters or explanatory labels. */
export function normalizePronunciation(value: string): string | undefined {
  const trimmed = value.trim().normalize('NFC')
  const body = /^(?:\/([^/]+)\/|\[([^\[\]]+)\])$/.exec(trimmed)
  const ipa = (body?.[1] ?? body?.[2] ?? trimmed).trim()
  return ipa.length > 0 && ipa.length <= 160 && /^[\p{L}\p{M} .ˈˌːˑ‿͜͡|‖↗↘]+$/u.test(ipa)
    ? ipa
    : undefined
}

export interface PronunciationSegment {
  text: string
  ipa?: string
}

const DELIMITED_IPA = /\/([^/]+)\/|\[([^\[\]]+)\]/g

export function pronunciationSegments(value: string): PronunciationSegment[] {
  if (!value) return []
  const segments: PronunciationSegment[] = []
  let lastIndex = 0
  for (const match of value.matchAll(DELIMITED_IPA)) {
    const ipa = normalizePronunciation(match[1] ?? match[2] ?? '')
    if (!ipa || match.index === undefined) continue
    if (match.index > lastIndex) {
      segments.push({ text: value.slice(lastIndex, match.index) })
    }
    segments.push({ text: match[0], ipa })
    lastIndex = match.index + match[0].length
  }
  if (segments.length > 0) {
    if (lastIndex < value.length) {
      segments.push({ text: value.slice(lastIndex) })
    }
    return segments
  }
  const single = normalizePronunciation(value)
  return [{ text: value, ...(single ? { ipa: single } : {}) }]
}

export function pronunciationReadings(value: string): string[] {
  const readings = pronunciationSegments(value)
    .map((segment) => segment.ipa)
    .filter((ipa): ipa is string => Boolean(ipa))
  return [...new Set(readings)]
}

/** Language and spelling remain part of speech identity even when IPA is shared. */
export function pronunciationKey(word: string, language: LanguageCode, ipa?: string): string {
  return `audio:v${PRONUNCIATION_REVISION}:${language}:${encodeURIComponent(canonicalizeWord(word))}:${encodeURIComponent(ipa ?? 'word')}`
}
