import { describe, expect, test } from 'bun:test'
import { canonicalShareUrl } from './ShareButton'

describe('canonicalShareUrl', () => {
  test('strips lookup hints, tracking params, and hash fragments', () => {
    expect(
      canonicalShareUrl(
        'https://etymex.com/word/nice?lookup=nice&utm_source=twitter&fbclid=123#etymology'
      )
    ).toBe('https://etymex.com/word/nice')
  })

  test('preserves validated history and case selection parameters', () => {
    expect(
      canonicalShareUrl(
        'https://etymex.com/word/polish?lookup=Polish&case=initial&history=history%3Aen%3Apolish%3A2&ref=share'
      )
    ).toBe('https://etymex.com/word/polish?case=initial&history=history%3Aen%3Apolish%3A2')
  })

  test('drops invalid or duplicate history and case values', () => {
    expect(canonicalShareUrl('https://etymex.com/word/chat?case=upper&history=a&history=b')).toBe(
      'https://etymex.com/word/chat'
    )

    expect(canonicalShareUrl('https://etymex.com/word/chat?history=bad%00value')).toBe(
      'https://etymex.com/word/chat'
    )
  })

  test('preserves language-qualified non-Latin pathnames on any origin', () => {
    expect(
      canonicalShareUrl(
        'http://localhost:3000/word/ja/%E6%B4%A5%E6%B3%A2?lookup=%E3%81%A4%E3%81%AA%E3%81%BF&history=h1'
      )
    ).toBe('http://localhost:3000/word/ja/%E6%B4%A5%E6%B3%A2?history=h1')
  })
})
