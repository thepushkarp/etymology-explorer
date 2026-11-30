import { afterEach, expect, spyOn, test } from 'bun:test'
import { failureReason, logSourceFailure } from './logEvents'
import { SourceFetchBudget, SourceFetchBudgetExceeded } from './sourceFetchBudget'

const warn = spyOn(console, 'warn').mockImplementation(() => {})
afterEach(() => warn.mockClear())

test('failure reasons group upstream errors into countable labels', () => {
  expect(failureReason(new Error('Wiktionary en:see: HTTP 429 (Retry-After)'))).toBe('rate_limited')
  expect(failureReason(new Error('Request timeout after 5000ms'))).toBe('timeout')
  expect(failureReason(new Error('Wikipedia en:x: HTTP 503'))).toBe('http_503')
  expect(failureReason(new Error('invalid parse response'))).toBe('error')
})

test('source failures log one warning line, and budget refusals stay silent', () => {
  logSourceFailure('wikipedia', new Error('Wikipedia en:appeal: HTTP 429'), {
    word: 'appeal',
    language: 'en',
  })
  expect(warn).toHaveBeenCalledTimes(1)
  const line = String(warn.mock.calls[0][0])
  expect(line.startsWith('[Source] Fetch failed ')).toBe(true)
  expect(JSON.parse(line.slice('[Source] Fetch failed '.length))).toMatchObject({
    source: 'wikipedia',
    word: 'appeal',
    reason: 'rate_limited',
  })

  warn.mockClear()
  logSourceFailure('wiktionary', new SourceFetchBudgetExceeded(), { word: 'x' })
  const aborted = new Error('aborted')
  aborted.name = 'AbortError'
  logSourceFailure('wiktionary', aborted, { word: 'x' })
  expect(warn).not.toHaveBeenCalled()
})

test('the budget counts the fetches it refuses', () => {
  const budget = new SourceFetchBudget(1)
  budget.reserve()
  expect(() => budget.reserve()).toThrow('budget exhausted')
  expect(() => budget.reserve()).toThrow('budget exhausted')
  expect(budget.attempts).toBe(1)
  expect(budget.refused).toBe(2)
})
