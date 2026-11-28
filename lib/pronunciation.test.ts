import { expect, test } from 'bun:test'
import {
  normalizePronunciation,
  pronunciationKey,
  pronunciationReadings,
  pronunciationSegments,
} from './pronunciation'

test('separates languages and readings while sharing equivalent IPA encodings', () => {
  expect(pronunciationKey('pain', 'en', 'peɪn')).not.toBe(pronunciationKey('pain', 'fr', 'pɛ̃'))
  expect(pronunciationKey('pan', 'fr', 'pan')).not.toBe(pronunciationKey('pan', 'fr', 'pɑ̃'))
  expect(normalizePronunciation('/pɛ̃/')).toBe(normalizePronunciation('[pɛ̃]'))
  expect(pronunciationReadings('(UK) /ɹɛd/, (US) /ɹɛd/')).toEqual(['ɹɛd'])
  expect(pronunciationReadings('/ɹiːd/, /ɹɛd/')).toEqual(['ɹiːd', 'ɹɛd'])
  for (const invalid of ['', '<break/>', '[laughs] /test/', '/a/ /b/', 'a\nb', 'x'.repeat(161)]) {
    expect(normalizePronunciation(invalid)).toBeUndefined()
  }
})

test('segments pronunciation text so each valid IPA reading keeps its surrounding labels', () => {
  expect(pronunciationSegments('/kwaɪˈɛsənt/, /kwiˈɛsənt/')).toEqual([
    { text: '/kwaɪˈɛsənt/', ipa: 'kwaɪˈɛsənt' },
    { text: ', ' },
    { text: '/kwiˈɛsənt/', ipa: 'kwiˈɛsənt' },
  ])
  expect(pronunciationSegments('(UK) /ˈʃɛdjuːl/, (US) /ˈskɛdʒuːl/')).toEqual([
    { text: '(UK) ' },
    { text: '/ˈʃɛdjuːl/', ipa: 'ˈʃɛdjuːl' },
    { text: ', (US) ' },
    { text: '/ˈskɛdʒuːl/', ipa: 'ˈskɛdʒuːl' },
  ])
  expect(pronunciationSegments('/a/ [1] /b/')).toEqual([
    { text: '/a/', ipa: 'a' },
    { text: ' [1] ' },
    { text: '/b/', ipa: 'b' },
  ])
  expect(pronunciationSegments('ˈfe.de')).toEqual([{ text: 'ˈfe.de', ipa: 'ˈfe.de' }])
  expect(pronunciationSegments('approx. 123')).toEqual([{ text: 'approx. 123' }])
  expect(pronunciationSegments('')).toEqual([])
})
