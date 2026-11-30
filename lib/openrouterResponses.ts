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
  /** Omitted on root extraction: hidden reasoning shares this cap with the tiny JSON answer. */
  max_output_tokens?: number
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
  maxOutputTokens: number | undefined,
  format: JsonSchemaFormat | TextFormat,
  reasoning: ReasoningConfig | undefined,
  model?: string,
  fallbackModels?: readonly string[]
): OpenRouterRequest {
  const request: OpenRouterRequest = {
    model: model ?? CONFIG.model,
    input,
    text: { format },
  }
  if (maxOutputTokens !== undefined) {
    request.max_output_tokens = maxOutputTokens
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
    // No output cap. Low-effort reasoning is billed against max_output_tokens
    // even when its trace is excluded, so the old 100-token cap sometimes ran out
    // before the roots JSON was written (status=incomplete, max_output_tokens).
    // The root-extraction timeout still bounds a runaway response.
    undefined,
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

export async function createOpenRouterResponse(
  request: OpenRouterRequest,
  timeoutMs: number = CONFIG.timeouts.llm,
  signal?: AbortSignal
): Promise<OpenRouterResponseLike> {
  const startedAt = Date.now()
  const requestController = new AbortController()
  const composedSignal = signal
    ? AbortSignal.any([requestController.signal, signal])
    : requestController.signal
  const response = await fetchWithTimeout(
    OPENROUTER_RESPONSES_URL,
    {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify(request),
    },
    timeoutMs,
    composedSignal
  )

  let payload: OpenRouterResponseLike
  try {
    const remaining = timeoutMs - (Date.now() - startedAt)
    payload = (await withTimeout(response.json(), remaining, timeoutMs, signal, () => {
      requestController.abort()
      void response.body?.cancel().catch(() => {})
    })) as OpenRouterResponseLike
  } catch (error) {
    if (response.ok) throw error
    throw new OpenRouterHttpError(extractErrorMessage(null, response.status), response.status)
  }
  if (!response.ok) {
    throw Object.assign(
      new OpenRouterHttpError(extractErrorMessage(payload, response.status), response.status),
      {
        ...(payload && typeof payload === 'object' && 'usage' in payload
          ? { usage: extractUsage(payload as OpenRouterResponseLike) }
          : {}),
      }
    )
  }

  if (payload.error?.message) {
    throw Object.assign(new Error(payload.error.message), { usage: extractUsage(payload) })
  }

  return payload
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
  const startedAt = Date.now()
  const requestController = new AbortController()
  const composedSignal = signal
    ? AbortSignal.any([requestController.signal, signal])
    : requestController.signal
  const response = await fetchWithTimeout(
    OPENROUTER_RESPONSES_URL,
    {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify({ ...request, stream: true }),
    },
    timeoutMs,
    composedSignal
  )

  if (!response.ok) {
    let payload: unknown = null
    try {
      const remaining = timeoutMs - (Date.now() - startedAt)
      payload = await withTimeout(response.json(), remaining, timeoutMs, signal, () => {
        requestController.abort()
        void response.body?.cancel().catch(() => {})
      })
    } catch {
      payload = null
    }
    throw Object.assign(
      new OpenRouterHttpError(extractErrorMessage(payload, response.status), response.status),
      {
        ...(payload && typeof payload === 'object' && 'usage' in payload
          ? { usage: extractUsage(payload as OpenRouterResponseLike) }
          : {}),
      }
    )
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

  while (true) {
    const remaining = timeoutMs - (Date.now() - startedAt)
    const { done, value } = await withTimeout(
      reader.read(),
      Math.min(remaining, idleLimitMs),
      timeoutMs,
      signal,
      () => {
        requestController.abort()
        void reader.cancel().catch(() => {})
      }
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

  if (finalResponse) {
    return finalResponse
  }

  if (fullText.length > 0) {
    return { output_text: fullText, usage: null }
  }

  throw new Error('OpenRouter streaming completed without output text')
}
