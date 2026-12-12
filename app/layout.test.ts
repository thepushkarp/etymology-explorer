import { afterAll, describe, expect, mock, test } from 'bun:test'

// next/font/local is compiled away by Next; the bare runtime needs a stand-in.
mock.module('next/font/local', () => ({ default: () => ({ variable: 'font' }) }))

// Metadata is evaluated at import, so each channel needs a fresh module instance.
const loadLayout = (channel: string): Promise<typeof import('./layout')> =>
  import(`./layout?${channel}`)

const originalChannel = process.env.NEXT_PUBLIC_APP_CHANNEL

afterAll(() => {
  if (originalChannel === undefined) delete process.env.NEXT_PUBLIC_APP_CHANNEL
  else process.env.NEXT_PUBLIC_APP_CHANNEL = originalChannel
})

describe('root layout metadata', () => {
  test('production builds stay indexable with production canonicals', async () => {
    process.env.NEXT_PUBLIC_APP_CHANNEL = 'production'
    const { metadata } = await loadLayout('production')
    expect(metadata.robots).toEqual({ index: true, follow: true })
    expect(String(metadata.metadataBase)).toBe('https://etymex.com/')
  })

  test('beta builds emit noindex, nofollow but keep production canonicals', async () => {
    process.env.NEXT_PUBLIC_APP_CHANNEL = 'beta'
    const { metadata } = await loadLayout('beta')
    expect(metadata.robots).toEqual({ index: false, follow: false })
    expect(String(metadata.metadataBase)).toBe('https://etymex.com/')
    expect(metadata.alternates?.canonical).toBe('/')
  })

  test('the layout no longer carries site-wide JSON-LD', async () => {
    const source = await Bun.file(new URL('./layout.tsx', import.meta.url)).text()
    expect(source).not.toContain('JsonLd')
    expect(source).not.toContain('application/ld+json')
  })
})
