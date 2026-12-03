import type { NextConfig } from 'next'
import { version } from './package.json'

const nextConfig: NextConfig = {
  trailingSlash: false,
  outputFileTracingIncludes: {
    '/api/etymology': [
      './data/jmdict/*.json.gz',
      './data/japanese-historical.json.gz',
      './data/oncoj-index.json',
    ],
  },
  // Only public build metadata belongs here: these values are inlined into client bundles.
  env: {
    NEXT_PUBLIC_APP_VERSION: version,
    NEXT_PUBLIC_APP_CHANNEL: process.env.APP_CHANNEL === 'beta' ? 'beta' : 'production',
  },
  async headers() {
    return [
      {
        // Word pages render on a function (they read searchParams). Vercel's CDN
        // keeps each one for a day; the page tags its response with the word's
        // cache tag, and entry writes purge that tag, so new traces show at once.
        // This header is read only by Vercel's CDN; browsers still revalidate.
        source: '/word/:path*',
        headers: [{ key: 'Vercel-CDN-Cache-Control', value: 'public, max-age=86400' }],
      },
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
        ],
      },
    ]
  },
}

export default nextConfig
