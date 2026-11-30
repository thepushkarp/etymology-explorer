/**
 * Centralized configuration for all tunable thresholds.
 * Every other module imports from here — single source of truth.
 */

import { MAX_WORD_LENGTH, WORD_PATTERN } from './orthography'

export const CONFIG = {
  // LLM
  model: 'openai/gpt-6-luna',
  // OpenRouter tries these in order only when the production primary fails.
  // Explicit benchmark model overrides remain single-model runs.
  modelFallbacks: ['openai/gpt-5.4-mini', 'google/gemini-3.5-flash'] as const,
  // Per-request output ceilings. Hidden low-effort reasoning counts against
  // max_output_tokens, so each needs room beyond its visible JSON.
  synthesisMaxTokens: 10_000,
  rootExtractionMaxTokens: 10_000,
  lookupFallbackMaxTokens: 10_000,

  // Input validation
  maxWordLength: MAX_WORD_LENGTH,
  wordPattern: WORD_PATTERN,

  // Rate limits (per IP)
  rateLimit: {
    etymology: { requests: 20, window: '1 m' },
    etymologyDaily: { requests: 200, window: '24 h' },
    pronunciation: { requests: 20, window: '1 m' },
    general: { requests: 60, window: '1 m' },
  },

  // Research pipeline
  maxRootsToExplore: 4,
  maxRelatedWordsPerRoot: 4,
  maxTotalFetches: 32,
  maxAutoFetches: 64,
  maxFetchesPerExtraLanguage: 16,
  maxEntryFetches: 96,
  pipelineRevision: 17,
  entryFreshDays: 90,

  // Exa's full-text search and recovery share their own paid-request allowance.
  exa: {
    monthlyLimitUSD: 10,
    searchCostMicros: 7_000,
    contentPageCostMicros: 1_000,
    maxRequests: 5,
    maxSearches: 2,
    maxContentPages: 8,
    searchResults: 5,
    timeoutMs: 15_000,
  },

  // Merriam-Webster Collegiate Dictionary API free tier caps at 1,000 queries/day.
  merriamWebster: {
    dailyQueryLimit: 950,
  },

  // Cache TTLs (seconds)
  etymologyCacheTTL: 365 * 24 * 60 * 60, // durable corpus: 1 year
  wordPageCacheTTL: 24 * 60 * 60, // Next.js Data Cache for validated hits (invalidated on write via revalidateTag)
  incompleteEtymologyCacheTTL: 5 * 60,
  transientFailureCooldownSeconds: 60, // shorter retry cooldown for transient network/LLM blips; word lock prevents stampedes
  audioCacheTTL: 365 * 24 * 60 * 60, // 1 year
  negativeCacheTTL: 30 * 60, // 30m — limits repeat misses without cementing transient source failures
  sourceCacheTTL: 7 * 24 * 60 * 60, // 7 days — raw etymonline/wiktionary page data

  // Timeouts (milliseconds)
  timeouts: {
    source: 5_000,
    llm: 90_000, // synthesis call — benchmark p95 is ~22s, 90s leaves retry room in maxDuration
    // Small JSON answers, but low-effort reasoning can run long under a 10k cap.
    // 30s keeps root extraction + two synthesis attempts well inside maxDuration (300s).
    rootExtraction: 30_000,
    lookupFallback: 30_000,
    tts: 15_000, // ElevenLabs eleven_v4 is higher-latency than turbo; route maxDuration is 60s so 15s is safe, and audio is cached ~1yr so the slower call is one-time per word
  },

  // Singleflight deduplication (owner-token locks, see lib/singleflight.ts)
  singleflight: {
    lockTTLSeconds: 90, // auto-expires if holder crashes; holder heartbeats to extend
    heartbeatIntervalMs: 30_000, // holder re-EXPIREs the lock while the pipeline runs
    waiterPollIntervalMs: 2_000, // waiters re-check the cache at this cadence
    audioWaiterPollIntervalMs: 250, // clips often finish before the etymology poll interval
    streamWaiterMaxWaitMs: 150_000, // streaming waiters keep the SSE open this long
    unaryWaiterMaxWaitMs: 10_000, // non-streaming waiters give up (429) after this
    failureMarkerTTLSeconds: 60, // holder-failure marker; blocks waiter promotion, not retries
  },

  // USD-based cost tracking
  costTracking: {
    // Conservative ceiling across the production fallback chain when
    // OpenRouter omits its authoritative provider-reported cost.
    pricingPerMillionTokens: { input: 1.5, output: 9 },
    monthlyLimitUSD: 10.0,
    cacheOnlyAtPercent: 0.9, // serve only cached results at 90% of budget
  },

  // Feature flags
  features: {
    // Opt-in on any channel, production included.
    lookupFallback: process.env.LOOKUP_FALLBACK_ENABLED === 'true',
    publicSearchEnabled: process.env.PUBLIC_SEARCH_ENABLED !== 'false',
    pronunciationEnabled: process.env.PRONUNCIATION_ENABLED !== 'false',
    forceCacheOnly: process.env.FORCE_CACHE_ONLY === 'true',
    rateLimitEnabled: process.env.RATE_LIMIT_ENABLED !== 'false',
  },

  // Cache hardening
  cache: {
    ttlJitterPercent: 0.1, // ±10% jitter on TTLs
    negativeCacheAdmitOnly: ['no_sources', 'invalid_word'] as readonly string[],
  },

  // Redis prefixes
  rateLimitPrefix: 'rl',
  budgetPrefix: 'budget',
} as const
