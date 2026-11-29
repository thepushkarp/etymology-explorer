import { cacheAudio, getCachedAudio } from './cache'
import { CONFIG } from './config'
import { getCostMode, type CostGuardRedis } from './costGuard'
import { generatePronunciation, isElevenLabsConfigured } from './elevenlabs'
import { safeError } from './errorUtils'
import { LANGUAGES, languageFromName, type LanguageCode } from './languages'
import { pronunciationKey, pronunciationSegments } from './pronunciation'
import { getRedis } from './redis'
import { releaseLock, tryAcquireLock, type SingleflightRedis } from './singleflight'
import { canonicalizeWord, isValidWord } from './validation'

/**
 * Matches EntryHeader's primary pronunciation button target so pre-warmed audio
 * lands under the exact Redis key that clicking Play (or pressing `p`) requests.
 */
export function primarySpeechIpa(
  language: LanguageCode,
  pronunciation?: string
): string | undefined {
  if (!pronunciation) return undefined
  const speechLanguage = LANGUAGES[language].ttsLanguageCode
  if (!speechLanguage) return undefined
  if (languageFromName(speechLanguage) !== language) return undefined
  return pronunciationSegments(pronunciation).find((segment) => Boolean(segment.ipa))?.ipa
}

/**
 * Pre-generates and caches the primary pronunciation clip in Redis while
 * etymology synthesis is still streaming. Uses the exact same cache key and
 * singleflight lock as /api/pronunciation so concurrent Play clicks share the
 * same ElevenLabs call and never duplicate spend.
 */
export async function prewarmPronunciation(
  word: string,
  language: LanguageCode,
  pronunciation?: string,
  options?: { redis?: (SingleflightRedis & CostGuardRedis) | null }
): Promise<'cached' | 'generated' | 'skipped'> {
  if (!CONFIG.features.pronunciationEnabled || !isElevenLabsConfigured()) return 'skipped'
  if (!LANGUAGES[language].ttsLanguageCode) return 'skipped'
  const normalized = canonicalizeWord(word)
  if (!normalized || !isValidWord(normalized)) return 'skipped'

  const redis = options && 'redis' in options ? options.redis : getRedis()
  if (!redis) return 'skipped'

  const ipa = primarySpeechIpa(language, pronunciation)

  try {
    const cached = await getCachedAudio(normalized, language, ipa)
    if (cached) return 'cached'
  } catch (error) {
    console.error('[PronunciationPrewarm] Cache read error:', safeError(error))
  }

  const lockKey = `lock:${pronunciationKey(normalized, language, ipa)}`
  const [acquisition, costMode] = await Promise.all([
    tryAcquireLock(lockKey, redis),
    CONFIG.features.forceCacheOnly ? Promise.resolve('cache_only' as const) : getCostMode(redis),
  ])
  // Skip when Redis is unavailable (cannot persist) or another request is already generating it.
  if (acquisition.status !== 'acquired') return 'skipped'

  try {
    if (costMode === 'cache_only') return 'skipped'
    const late = await getCachedAudio(normalized, language, ipa)
    if (late) return 'cached'
    const audioBuffer = await generatePronunciation(normalized, language, ipa)
    const base64 = Buffer.from(audioBuffer).toString('base64')
    await cacheAudio(normalized, base64, language, ipa)
    return 'generated'
  } catch (error) {
    console.error('[PronunciationPrewarm] Generation failed:', safeError(error))
    return 'skipped'
  } finally {
    await releaseLock(lockKey, acquisition.token, redis)
  }
}
