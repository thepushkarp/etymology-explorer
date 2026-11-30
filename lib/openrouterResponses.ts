import { CONFIG } from '@/lib/config'
import { getEnv } from '@/lib/env'
import { fetchWithTimeout } from '@/lib/fetchUtils'
import { ETYMOLOGY_LLM_SCHEMA } from '@/lib/schemas/llm-schema'
import type { LlmUsage } from '@/lib/types'

const ROOTS_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['roots'],
  properties: {
    roots: {
      type: 'array',
      items: { type: 'string' },
    },
  },
} as const

type TextFormat = {
  type: 'text'
}

type JsonSchemaFormat = {
  type: 'json_schema'
  name: string
  strict: true
  schema: object
}

type ReasoningEffort = 'low' | 'medium' | 'high' | 'minimal' | 'none' | 'xhigh'
type ReasoningConfig =
  { effort: ReasoningEffort; exclude?: boolean } | { enabled: false; exclude?: boolean }

export type OpenRouterRequest = {
  model: string
  /** Ordered OpenRouter model fallbacks; `model` remains the primary. */
  models?: readonly string[]
  input: string
  reasoning?: ReasoningConfig
  max_output_tokens: number
  text: { format: JsonSchemaFormat | TextFormat }
  // Route only to providers that support every request parameter — without
  // this, OpenRouter may silently drop text.format on non-supporting hosts.
  // Synthesis-only: on the root-extraction call this measurably slow-routed
  // (~1s → 15s+), and a dropped format there is already caught downstream.
  provider?: { require_parameters: true }
  instructions?: string
}

type OpenRouterResponseContentItem = {
  type?: string
  text?: string
}

type OpenRouterResponseOutputItem = {
  type?: string
  content?: OpenRouterResponseContentItem[]
}

type OpenRouterUsage = {
  input_tokens?: number
  output_tokens?: number
  cost?: number | null // OpenRouter-reported USD cost (present on unary + streaming)
  output_tokens_details?: {
    reasoning_tokens?: number
  } | null
}

type OpenRouterIncompleteDetails = {
  reason?: string | null
}

export type OpenRouterResponseLike = {
  status?: string | null
  output_text?: string | null
  output?: OpenRouterResponseOutputItem[]
  usage?: OpenRouterUsage | null
  incomplete_details?: OpenRouterIncompleteDetails | null
  max_output_tokens?: number | null
  error?: {
    message?: string
  } | null
}

type OpenRouterStreamEvent = {
  type?: string
  delta?: string
  text?: string
  part?: {
    type?: string
    text?: string
  }
  response?: OpenRouterResponseLike
  error?: {
    message?: string
  }
}

const OPENROUTER_RESPONSES_URL = 'https://openrouter.ai/api/v1/responses'

export class OpenRouterHttpError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
    this.name = 'OpenRouterHttpError'
  }
}

const SYNTHESIS_REASONING_BY_MODEL: Record<string, ReasoningConfig | undefined> = {
  // GPT-6 Luna reasons at low effort. Exclusion suppresses the reasoning
  // trace from API responses without disabling the reasoning itself.
  'openai/gpt-6-luna': { effort: 'low', exclude: true },
  // Gemini 3.5 Flash requires reasoning and supports low effort. Matching the
  // production request shape lets it participate in OpenRouter failover.
  'google/gemini-3.5-flash': { effort: 'low', exclude: true },
  // These models otherwise spend hidden reasoning tokens on tiny strict-schema
  // probes; disabling reasoning produced schema-valid Responses output.
  'moonshotai/kimi-k2.6': { enabled: false, exclude: true },
  'xiaomi/mimo-v2.5-pro': { enabled: false, exclude: true },
  'z-ai/glm-5.2': { enabled: false, exclude: true },
  'minimax/minimax-m3': { enabled: false, exclude: true },
  // Mimo v2.5 still emits a few reasoning tokens, but effort:none was the
  // fastest valid shape in live probes and avoids enabling heavier reasoning.
  'xiaomi/mimo-v2.5': { effort: 'none', exclude: true },
  // HY3 advertises none/low/high reasoning on OpenRouter; live strict-schema
  // probes with none timed out, but this is still the least costly valid shape.
  'tencent/hy3': { effort: 'none', exclude: true },
}

function synthesisReasoningForModel(model: string): ReasoningConfig | undefined {
  if (model.startsWith('deepseek/deepseek-v4-')) {
    // OpenRouter reports only high/xhigh efforts for these models. Omitting
    // reasoning is valid and avoids forcing a high-effort request.
    return undefined
  }

  return SYNTHESIS_REASONING_BY_MODEL[model] ?? { effort: 'low', exclude: true }
}

function buildRequest(
  input: string,
  maxOutputTokens: number,
  format: JsonSchemaFormat | TextFormat,
  reasoning: ReasoningConfig | undefined,
  model?: string,
  fallbackModels?: readonly string[]
): OpenRouterRequest {
  const request: OpenRouterRequest = {
    model: model ?? CONFIG.model,
    input,
    max_output_tokens: maxOutputTokens,
    text: { format },
  }
  if (fallbackModels && fallbackModels.length > 0) {
    request.models = fallbackModels
  }
  if (reasoning) {
    request.reasoning = reasoning
  }
  return request
}

export function buildSynthesisRequest(input: string, model?: string): OpenRouterRequest {
  const resolvedModel = model ?? CONFIG.model
  const request = buildRequest(
    input,
    CONFIG.synthesisMaxTokens,
    {
      type: 'json_schema',
      name: 'etymology_result',
      strict: true,
      schema: ETYMOLOGY_LLM_SCHEMA,
    },
    synthesisReasoningForModel(resolvedModel),
    resolvedModel,
    // A model override is an explicit benchmark/probe choice and must not be
    // contaminated by transparent production fallback routing.
    model === undefined ? CONFIG.modelFallbacks : undefined
  )
  request.provider = { require_parameters: true }
  return request
}

export function buildRootExtractionRequest(input: string): OpenRouterRequest {
  return buildRequest(
    input,
    // Low-effort reasoning is billed against max_output_tokens even when its
    // trace is excluded, so the old 100-token cap sometimes ran out before the
    // roots JSON was written (status=incomplete, max_output_tokens).
    CONFIG.rootExtractionMaxTokens,
    {
      type: 'json_schema',
      name: 'root_object',
      strict: true,
      schema: ROOTS_JSON_SCHEMA,
    },
    synthesisReasoningForModel(CONFIG.model),
    CONFIG.model,
    CONFIG.modelFallbacks
  )
}

type StreamAccumulator = {
  fullText: string
  finalResponse: OpenRouterResponseLike | null
}

type StreamReduction = StreamAccumulator & {
  emittedText: string
}

function finalizeStreamText(state: StreamAccumulator, text: string): StreamReduction {
  if (!text) {
    return {
      emittedText: '',
      fullText: state.fullText,
      finalResponse: state.finalResponse,
    }
  }

  if (!state.fullText) {
    return {
      emittedText: text,
      fullText: text,
      finalResponse: state.finalResponse,
    }
  }

  if (text.startsWith(state.fullText)) {
    const suffix = text.slice(state.fullText.length)
    return {
      emittedText: suffix,
      fullText: text,
      finalResponse: state.finalResponse,
    }
  }

  return {
    emittedText: '',
    fullText: state.fullText,
    finalResponse: state.finalResponse,
  }
}

export function reduceStreamEvent(
  state: StreamAccumulator,
  event: OpenRouterStreamEvent
): StreamReduction {
  if (
    (event.type === 'response.output_text.delta' || event.type === 'response.content_part.delta') &&
    typeof event.delta === 'string'
  ) {
    return {
      emittedText: event.delta,
      fullText: state.fullText + event.delta,
      finalResponse: state.finalResponse,
    }
  }

  if (event.type === 'response.output_text.done' && typeof event.text === 'string') {
    return finalizeStreamText(state, event.text)
  }

  if (
    event.type === 'response.content_part.done' &&
    event.part?.type === 'output_text' &&
    typeof event.part.text === 'string'
  ) {
    return finalizeStreamText(state, event.part.text)
  }

  if (
    (event.type === 'response.completed' ||
      event.type === 'response.done' ||
      event.type === 'response.incomplete') &&
    event.response
  ) {
    return {
      emittedText: '',
      fullText: state.fullText,
      finalResponse: event.response,
    }
  }

  if (
    (event.type === 'response.failed' || event.type === 'error') &&
    (event.response?.error?.message || event.error?.message)
  ) {
    throw Object.assign(new Error(event.response?.error?.message ?? event.error?.message), {
      ...(event.response ? { usage: extractUsage(event.response) } : {}),
    })
  }

  if (event.error?.message) {
    throw new Error(event.error.message)
  }

  return {
    emittedText: '',
    fullText: state.fullText,
    finalResponse: state.finalResponse,
  }
}

export function assertCompleteResponse(response: OpenRouterResponseLike): void {
  if (response.status === 'incomplete' || response.status === 'failed') {
    throw Object.assign(
      new Error(
        response.error?.message ??
          `OpenRouter response ${response.status}: ${response.incomplete_details?.reason ?? 'unknown reason'}`
      ),
      { usage: extractUsage(response) }
    )
  }
}

export function extractOutputText(response: OpenRouterResponseLike): string {
  assertCompleteResponse(response)
  if (response.output_text && response.output_text.trim().length > 0) {
    return response.output_text
  }

  const fallbackText = (response.output ?? [])
    .flatMap((item) => item.content ?? [])
    .filter((item) => item.type === 'output_text' && typeof item.text === 'string')
    .map((item) => item.text?.trim() ?? '')
    .filter((item) => item.length > 0)
    .join('')

  if (fallbackText.length > 0) {
    return fallbackText
  }

  const outputTypes = (response.output ?? [])
    .map((item) => {
      const contentTypes = (item.content ?? [])
        .map((content) => content.type ?? 'unknown')
        .join(',')
      return `${item.type ?? 'unknown'}[${contentTypes}]`
    })
    .join(';')

  const incompleteReason = response.incomplete_details?.reason ?? 'none'
  const reasoningTokens = response.usage?.output_tokens_details?.reasoning_tokens ?? 0
  const maxOutputTokens = response.max_output_tokens ?? 'unknown'

  throw Object.assign(
    new Error(
      `No text response from OpenRouter Responses API ` +
        `(status=${response.status ?? 'unknown'}, ` +
        `incomplete=${incompleteReason}, ` +
        `reasoningTokens=${reasoningTokens}, ` +
        `maxOutputTokens=${maxOutputTokens}, ` +
        `output=${outputTypes || 'none'})`
    ),
    { usage: extractUsage(response) }
  )
}

export function extractUsage(response: OpenRouterResponseLike): LlmUsage {
  const cost = response.usage?.cost
  return {
    inputTokens: response.usage?.input_tokens ?? 0,
    outputTokens: response.usage?.output_tokens ?? 0,
    ...(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? { costUSD: cost } : {}),
  }
}

/**
 * Rough token count for spend accounting when the provider reports none.
 * UTF-8 bytes / 3 deliberately over-counts (English prose averages about four
 * bytes per token) so the monthly budget guard errs toward stopping early.
 */
function estimateTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / 3)
}

function hasReportedUsage(usage: OpenRouterUsage | null | undefined): boolean {
  if (!usage) return false
  return (
    (typeof usage.cost === 'number' && Number.isFinite(usage.cost)) ||
    (usage.input_tokens ?? 0) > 0 ||
    (usage.output_tokens ?? 0) > 0
  )
}

function estimatedUsage(request: OpenRouterRequest, outputText: string): OpenRouterUsage {
  return {
    input_tokens: estimateTokens(JSON.stringify(request)),
    output_tokens: estimateTokens(outputText),
  }
}

/**
 * Providers occasionally omit the usage block. Without a fallback the call is
 * recorded as $0 and never counts toward the budget, so substitute an estimate.
 */
function withUsageFallback(
  response: OpenRouterResponseLike,
  request: OpenRouterRequest,
  outputText: string
): OpenRouterResponseLike {
  if (hasReportedUsage(response.usage)) return response
  return { ...response, usage: { ...response.usage, ...estimatedUsage(request, outputText) } }
}

/**
 * A stream that fails after the request was accepted (timeout, abort, bad
 * event JSON, provider error event) was still billed. Attach an estimate when
 * the error carries no reported usage so callers can record the spend.
 */
function withEstimatedErrorUsage(
  error: unknown,
  request: OpenRouterRequest,
  outputText: string
): unknown {
  if (!error || typeof error !== 'object') return error
  const existing = (error as { usage?: unknown }).usage
  const reported =
    existing &&
    typeof existing === 'object' &&
    hasReportedUsage({
      input_tokens: (existing as LlmUsage).inputTokens,
      output_tokens: (existing as LlmUsage).outputTokens,
      cost: (existing as LlmUsage).costUSD,
    })
  if (reported) return error
  return Object.assign(error, {
    usage: extractUsage({ usage: estimatedUsage(request, outputText) }),
  })
}

function extractErrorMessage(payload: unknown, status: number): string {
  const prefix = `${status}`

  if (payload && typeof payload === 'object') {
    const maybe = payload as {
      error?: { message?: string }
      message?: string
    }

    if (typeof maybe.error?.message === 'string' && maybe.error.message.length > 0) {
      return `${prefix} ${maybe.error.message}`
    }

    if (typeof maybe.message === 'string' && maybe.message.length > 0) {
      return `${prefix} ${maybe.message}`
    }
  }

  return `OpenRouter request failed with status ${status}`
}

function buildHeaders(): HeadersInit {
  return {
    Authorization: `Bearer ${getEnv().OPENROUTER_API_KEY}`,
    'Content-Type': 'application/json',
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  labelMs: number,
  signal?: AbortSignal,
  onTimeout?: () => void
): Promise<T> {
  signal?.throwIfAborted()
  if (timeoutMs <= 0) {
    onTimeout?.()
    throw new Error(`Request timeout after ${labelMs}ms`)
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      onTimeout?.()
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      onTimeout?.()
      reject(new Error(`Request timeout after ${labelMs}ms`))
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
    )
  })
}

/** One POST to the Responses API with a shared deadline for headers and body reads. */
async function postResponses(body: object, timeoutMs: number, signal?: AbortSignal) {
  const startedAt = Date.now()
  const requestController = new AbortController()
  const composedSignal = signal
    ? AbortSignal.any([requestController.signal, signal])
    : requestController.signal
  const response = await fetchWithTimeout(
    OPENROUTER_RESPONSES_URL,
    { method: 'POST', headers: buildHeaders(), body: JSON.stringify(body) },
    timeoutMs,
    composedSignal
  )
  const remainingMs = () => timeoutMs - (Date.now() - startedAt)
  /** Reading within the deadline; a timeout aborts the request and cancels `cancel`'s stream. */
  const read = <T>(promise: Promise<T>, limitMs: number, cancel: () => Promise<void> | undefined) =>
    withTimeout(promise, limitMs, timeoutMs, signal, () => {
      requestController.abort()
      void cancel()?.catch(() => {})
    })
  const readJson = () =>
    read(response.json() as Promise<unknown>, remainingMs(), () => response.body?.cancel())
  return { response, remainingMs, read, readJson }
}

/**
 * Extract the LLM usage attached to an LLM call error, if any. Errors thrown
 * AFTER the model ran (malformed output, post-processing schema failures)
 * carry the billed usage so callers can still record the spend. A stream that
 * fails mid-response carries an estimate; errors before the provider accepted
 * the request carry none.
 */
export function getLlmUsageFromError(error: unknown): LlmUsage | undefined {
  if (!error || typeof error !== 'object' || !('usage' in error)) {
    return undefined
  }

  const usage = (error as { usage?: unknown }).usage
  if (!usage || typeof usage !== 'object') {
    return undefined
  }

  const maybe = usage as { inputTokens?: unknown; outputTokens?: unknown }
  if (typeof maybe.inputTokens !== 'number' || typeof maybe.outputTokens !== 'number') {
    return undefined
  }

  return usage as LlmUsage
}

/** Provider-reported usage on an error payload is still billable spend. */
function openRouterHttpError(payload: unknown, status: number): OpenRouterHttpError {
  return Object.assign(new OpenRouterHttpError(extractErrorMessage(payload, status), status), {
    ...(payload && typeof payload === 'object' && 'usage' in payload
      ? { usage: extractUsage(payload as OpenRouterResponseLike) }
      : {}),
  })
}

export async function createOpenRouterResponse(
  request: OpenRouterRequest,
  timeoutMs: number = CONFIG.timeouts.llm,
  signal?: AbortSignal
): Promise<OpenRouterResponseLike> {
  const { response, readJson } = await postResponses(request, timeoutMs, signal)

  let payload: OpenRouterResponseLike
  try {
    payload = (await readJson()) as OpenRouterResponseLike
  } catch (error) {
    if (response.ok) throw error
    throw openRouterHttpError(null, response.status)
  }
  if (!response.ok) throw openRouterHttpError(payload, response.status)

  if (payload.error?.message) {
    throw Object.assign(new Error(payload.error.message), { usage: extractUsage(payload) })
  }

  return withUsageFallback(
    payload,
    request,
    payload.output_text ?? JSON.stringify(payload.output ?? '')
  )
}

function parseSseDataBlocks(chunk: string): string[] {
  return chunk
    .split('\n\n')
    .map((block) =>
      block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n')
    )
    .filter((block) => block.length > 0)
}

export async function streamOpenRouterResponse(
  request: OpenRouterRequest,
  onText: (delta: string) => void,
  timeoutMs: number = CONFIG.timeouts.llm,
  signal?: AbortSignal
): Promise<OpenRouterResponseLike> {
  const { response, remainingMs, read, readJson } = await postResponses(
    { ...request, stream: true },
    timeoutMs,
    signal
  )

  if (!response.ok) {
    const payload = await readJson().catch(() => null)
    throw openRouterHttpError(payload, response.status)
  }

  if (!response.body) {
    throw new Error('OpenRouter streaming response body was empty')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let fullText = ''
  let finalResponse: OpenRouterResponseLike | null = null
  const idleLimitMs = Math.min(timeoutMs, 60_000)

  try {
    while (true) {
      const { done, value } = await read(reader.read(), Math.min(remainingMs(), idleLimitMs), () =>
        reader.cancel()
      )
      buffer += decoder.decode(value, { stream: !done })

      const boundary = buffer.lastIndexOf('\n\n')
      if (boundary !== -1) {
        const complete = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)

        for (const data of parseSseDataBlocks(complete)) {
          if (data === '[DONE]') {
            continue
          }

          const event = JSON.parse(data) as OpenRouterStreamEvent
          const reduced = reduceStreamEvent(
            {
              fullText,
              finalResponse,
            },
            event
          )

          fullText = reduced.fullText
          finalResponse = reduced.finalResponse

          if (reduced.emittedText.length > 0) {
            onText(reduced.emittedText)
          }
        }
      }

      if (done || finalResponse) {
        if (!done) void reader.cancel().catch(() => {})
        break
      }
    }
  } catch (error) {
    throw withEstimatedErrorUsage(error, request, fullText)
  }

  if (finalResponse) {
    return withUsageFallback(finalResponse, request, finalResponse.output_text ?? fullText)
  }

  if (fullText.length > 0) {
    return withUsageFallback({ output_text: fullText }, request, fullText)
  }

  throw new Error('OpenRouter streaming completed without output text')
}
