import { describe, expect, test } from 'bun:test'
import {
  buildRootExtractionRequest,
  buildSynthesisRequest,
  extractOutputText,
  reduceStreamEvent,
  extractUsage,
} from '@/lib/openrouterResponses'

describe('openrouterResponses', () => {
  test('buildSynthesisRequest uses strict json_schema mode with low reasoning', () => {
    const request = buildSynthesisRequest('Analyze this word')

    expect(request.model).toBe('openai/gpt-6-luna')
    expect(request.reasoning).toEqual({ effort: 'low', exclude: true })
    expect(request.models).toEqual(['openai/gpt-5.4-mini', 'google/gemini-3.5-flash'])
    expect(request.max_output_tokens).toBe(10_000)
    expect(request.text.format).toMatchObject({
      type: 'json_schema',
      name: 'etymology_result',
      strict: true,
      schema: { type: 'object', additionalProperties: false },
    })
    expect(request.provider).toEqual({ require_parameters: true })
    expect('temperature' in request).toBe(false)
  })

  test('sends one language-tagged schema with plain English prose', () => {
    const format = buildSynthesisRequest('Analizza casa').text.format
    if (format.type !== 'json_schema') throw new Error('expected json schema')
    const schema = format.schema as {
      properties: { language: { enum: string[] }; definition: { type: string } }
    }
    expect(schema.properties.language.enum).toEqual([
      'en',
      'it',
      'es',
      'fr',
      'pt',
      'hi',
      'ur',
      'sa',
      'ja',
    ])
    expect(schema.properties.definition.type).toBe('string')
  })

  test('buildSynthesisRequest adapts reasoning to model capabilities', () => {
    expect(buildSynthesisRequest('Analyze', 'openai/gpt-6-luna').reasoning).toEqual({
      effort: 'low',
      exclude: true,
    })
    expect(buildSynthesisRequest('Analyze', 'google/gemini-3.5-flash').reasoning).toEqual({
      effort: 'low',
      exclude: true,
    })
    expect(buildSynthesisRequest('Analyze', 'moonshotai/kimi-k2.6').reasoning).toEqual({
      enabled: false,
      exclude: true,
    })
    expect(buildSynthesisRequest('Analyze', 'z-ai/glm-5.2').reasoning).toEqual({
      enabled: false,
      exclude: true,
    })
    expect(buildSynthesisRequest('Analyze', 'minimax/minimax-m3').reasoning).toEqual({
      enabled: false,
      exclude: true,
    })
    expect(buildSynthesisRequest('Analyze', 'xiaomi/mimo-v2.5').reasoning).toEqual({
      effort: 'none',
      exclude: true,
    })
    expect(buildSynthesisRequest('Analyze', 'tencent/hy3').reasoning).toEqual({
      effort: 'none',
      exclude: true,
    })
    expect('reasoning' in buildSynthesisRequest('Analyze', 'deepseek/deepseek-v4-flash')).toBe(
      false
    )
  })

  test('buildRootExtractionRequest keeps Luna reasoning low and private', () => {
    const request = buildRootExtractionRequest('Analyze roots')

    expect(request.model).toBe('openai/gpt-6-luna')
    expect(request.reasoning).toEqual({ effort: 'low', exclude: true })
    expect(request.models).toEqual(['openai/gpt-5.4-mini', 'google/gemini-3.5-flash'])
    // require_parameters is synthesis-only: adding it here slow-routed the
    // small extraction call from ~1s to 15s+ in live tests.
    expect('provider' in request).toBe(false)
    // Hidden reasoning shares max_output_tokens with the answer, so the cap
    // must leave room well beyond the tiny roots JSON.
    expect(request.max_output_tokens).toBe(10_000)
    expect(request.text.format).toMatchObject({
      type: 'json_schema',
      name: 'root_object',
      strict: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['roots'],
        properties: {
          roots: {
            type: 'array',
            items: { type: 'string' },
          },
        },
      },
    })
    expect('temperature' in request).toBe(false)
  })

  test('an explicit model override does not inherit production fallbacks', () => {
    const request = buildSynthesisRequest('Analyze', 'openai/gpt-6-luna')

    expect(request.model).toBe('openai/gpt-6-luna')
    expect('models' in request).toBe(false)
    expect(request.reasoning).toEqual({ effort: 'low', exclude: true })
  })

  test('extractOutputText prefers output_text and falls back to output content text', () => {
    expect(extractOutputText({ output_text: '{"ok":true}' })).toBe('{"ok":true}')

    expect(
      extractOutputText({
        output: [
          {
            type: 'message',
            content: [
              { type: 'output_text', text: '{"fallback":true}' },
              { type: 'other_ignored' },
            ],
          },
        ],
      })
    ).toBe('{"fallback":true}')
  })

  test('extractOutputText includes payload shape details when no text is present', () => {
    expect(() =>
      extractOutputText({
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        max_output_tokens: 4096,
        usage: {
          output_tokens_details: {
            reasoning_tokens: 4096,
          },
        },
        output: [
          {
            type: 'message',
            content: [{ type: 'refusal' }],
          },
        ],
      })
    ).toThrow('OpenRouter response incomplete: max_output_tokens')
  })

  test('extractUsage normalizes token counts from the responses payload', () => {
    expect(
      extractUsage({
        usage: {
          input_tokens: 12,
          output_tokens: 34,
        },
      })
    ).toEqual({ inputTokens: 12, outputTokens: 34 })
  })

  test('reduceStreamEvent handles both output_text and content_part streaming variants', () => {
    expect(
      reduceStreamEvent(
        {
          fullText: '',
          finalResponse: null,
        },
        {
          type: 'response.output_text.delta',
          delta: 'Hello',
        }
      )
    ).toEqual({
      emittedText: 'Hello',
      fullText: 'Hello',
      finalResponse: null,
    })

    expect(
      reduceStreamEvent(
        {
          fullText: 'Hello',
          finalResponse: null,
        },
        {
          type: 'response.content_part.delta',
          delta: ' world',
        }
      )
    ).toEqual({
      emittedText: ' world',
      fullText: 'Hello world',
      finalResponse: null,
    })
  })

  test('reduceStreamEvent captures finalized text when OpenRouter sends done events', () => {
    expect(
      reduceStreamEvent(
        {
          fullText: '',
          finalResponse: null,
        },
        {
          type: 'response.output_text.done',
          text: 'Hello world',
        }
      )
    ).toEqual({
      emittedText: 'Hello world',
      fullText: 'Hello world',
      finalResponse: null,
    })

    expect(
      reduceStreamEvent(
        {
          fullText: 'Hello',
          finalResponse: null,
        },
        {
          type: 'response.content_part.done',
          part: {
            type: 'output_text',
            text: 'Hello world',
          },
        }
      )
    ).toEqual({
      emittedText: ' world',
      fullText: 'Hello world',
      finalResponse: null,
    })
  })

  test('reduceStreamEvent accepts both response completion event shapes', () => {
    const response = { output_text: '{"ok":true}' }

    expect(
      reduceStreamEvent(
        {
          fullText: '',
          finalResponse: null,
        },
        {
          type: 'response.completed',
          response,
        }
      )
    ).toEqual({
      emittedText: '',
      fullText: '',
      finalResponse: response,
    })

    expect(
      reduceStreamEvent(
        {
          fullText: '',
          finalResponse: null,
        },
        {
          type: 'response.done',
          response,
        }
      )
    ).toEqual({
      emittedText: '',
      fullText: '',
      finalResponse: response,
    })
  })

  test('reduceStreamEvent throws OpenRouter top-level stream errors', () => {
    expect(() =>
      reduceStreamEvent(
        {
          fullText: 'partial',
          finalResponse: null,
        },
        {
          error: {
            message: 'Provider disconnected unexpectedly',
          },
        }
      )
    ).toThrow('Provider disconnected unexpectedly')
  })

  test('reduceStreamEvent never forwards reasoning deltas as user-visible text', () => {
    expect(
      reduceStreamEvent(
        {
          fullText: 'visible',
          finalResponse: null,
        },
        {
          type: 'response.reasoning_summary_text.delta',
          delta: 'private reasoning',
        }
      )
    ).toEqual({
      emittedText: '',
      fullText: 'visible',
      finalResponse: null,
    })
  })
})

test('HTTP failures preserve actual provider usage on both transports', async () => {
  const { createOpenRouterResponse, streamOpenRouterResponse } =
    await import('./openrouterResponses')
  const savedFetch = globalThis.fetch
  const savedKey = process.env.OPENROUTER_API_KEY
  process.env.OPENROUTER_API_KEY = savedKey ?? 'test-key'
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        error: { message: 'context_length_exceeded' },
        usage: { input_tokens: 123, output_tokens: 4, cost: 0.003 },
      }),
      { status: 400 }
    )) as unknown as typeof fetch
  try {
    const request = buildSynthesisRequest('complete evidence')
    for (const call of [
      () => createOpenRouterResponse(request),
      () => streamOpenRouterResponse(request, () => {}),
    ]) {
      try {
        await call()
        throw new Error('Expected HTTP rejection')
      } catch (error) {
        expect((error as Error).message).toContain('400 context_length_exceeded')
        expect((error as Error & { usage: unknown }).usage).toEqual({
          inputTokens: 123,
          outputTokens: 4,
          costUSD: 0.003,
        })
      }
    }
  } finally {
    globalThis.fetch = savedFetch
    if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = savedKey
  }
})

test('streamOpenRouterResponse completes immediately on response.completed even if the socket stays open', async () => {
  const { streamOpenRouterResponse } = await import('./openrouterResponses')
  const savedFetch = globalThis.fetch
  const savedKey = process.env.OPENROUTER_API_KEY
  process.env.OPENROUTER_API_KEY = savedKey ?? 'test-key'
  let cancelled = false
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder()
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                type: 'response.completed',
                response: {
                  output_text: '{"ok":true}',
                  usage: { input_tokens: 10, output_tokens: 5, cost: 0.001 },
                },
              })}\n\n`
            )
          )
          // Intentionally keep stream open without calling controller.close()
        },
        cancel() {
          cancelled = true
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    )) as unknown as typeof fetch
  try {
    const result = await streamOpenRouterResponse(
      buildSynthesisRequest('complete evidence'),
      () => {},
      50
    )
    expect(result.output_text).toBe('{"ok":true}')
    expect(result.usage).toEqual({ input_tokens: 10, output_tokens: 5, cost: 0.001 })
    expect(cancelled).toBe(true)
  } finally {
    globalThis.fetch = savedFetch
    if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = savedKey
  }
})

test('streamOpenRouterResponse bounds stalled HTTP error bodies by the deadline', async () => {
  const { streamOpenRouterResponse } = await import('./openrouterResponses')
  const savedFetch = globalThis.fetch
  const savedKey = process.env.OPENROUTER_API_KEY
  process.env.OPENROUTER_API_KEY = savedKey ?? 'test-key'
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream({
        start() {
          // Never resolves or closes
        },
      }),
      { status: 503 }
    )) as unknown as typeof fetch
  try {
    const started = Date.now()
    await expect(
      streamOpenRouterResponse(buildSynthesisRequest('complete evidence'), () => {}, 30)
    ).rejects.toThrow(/503/)
    expect(Date.now() - started).toBeLessThan(500)
  } finally {
    globalThis.fetch = savedFetch
    if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = savedKey
  }
})

async function withStreamingFetch(body: ReadableStream | string, run: () => Promise<void>) {
  const savedFetch = globalThis.fetch
  const savedKey = process.env.OPENROUTER_API_KEY
  process.env.OPENROUTER_API_KEY = savedKey ?? 'test-key'
  globalThis.fetch = (async () =>
    new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })) as unknown as typeof fetch
  try {
    await run()
  } finally {
    globalThis.fetch = savedFetch
    if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY
    else process.env.OPENROUTER_API_KEY = savedKey
  }
}

test('streamed responses without a usage block report an estimate instead of $0', async () => {
  const { streamOpenRouterResponse } = await import('./openrouterResponses')
  const completedWithoutUsage =
    `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '{"ok":true}' })}\n\n` +
    `data: ${JSON.stringify({ type: 'response.completed', response: { output_text: '{"ok":true}' } })}\n\n`
  const closedWithoutCompletion = `data: ${JSON.stringify({
    type: 'response.output_text.delta',
    delta: '{"ok":true}',
  })}\n\n`

  for (const body of [completedWithoutUsage, closedWithoutCompletion]) {
    await withStreamingFetch(body, async () => {
      const result = await streamOpenRouterResponse(
        buildSynthesisRequest('complete evidence'),
        () => {}
      )
      const usage = extractUsage(result)
      expect(usage.inputTokens).toBeGreaterThan(0)
      expect(usage.outputTokens).toBeGreaterThan(0)
      expect(usage.costUSD).toBeUndefined()
    })
  }
})

test('a stream that stalls after partial output carries estimated usage on the error', async () => {
  const { streamOpenRouterResponse, getLlmUsageFromError } = await import('./openrouterResponses')
  const stalled = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '{"word":"chat"' })}\n\n`
        )
      )
      // Never closes: the transport deadline has to end the read.
    },
  })

  await withStreamingFetch(stalled, async () => {
    let caught: unknown
    try {
      await streamOpenRouterResponse(buildSynthesisRequest('complete evidence'), () => {}, 50)
    } catch (error) {
      caught = error
    }
    const usage = getLlmUsageFromError(caught)
    expect(usage?.inputTokens).toBeGreaterThan(0)
    expect(usage?.outputTokens).toBeGreaterThan(0)
  })
})
