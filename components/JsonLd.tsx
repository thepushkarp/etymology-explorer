/**
 * Homepage JSON-LD (Schema.org WebSite + WebApplication).
 *
 * Rendered only by app/page.tsx: word pages and hubs describe themselves.
 * The payload is static, and serializeJsonLd escapes `<` so it cannot close
 * its script element. The retired `/?q=` SearchAction is intentionally absent:
 * legacy query links now redirect to /word/{word}.
 */
import { serializeJsonLd } from '@/lib/metadata'
import { SITE_ORIGIN, SITE_SHORT_NAME } from '@/lib/site'

const DESCRIPTION =
  'Interactive tool for exploring word origins, etymological trees, and linguistic connections'

const AUTHOR = {
  '@type': 'Person',
  name: 'Pushkar Patel',
  url: 'https://thepushkarp.com',
} as const

export function homeStructuredData() {
  const websiteId = `${SITE_ORIGIN}/#website`
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': websiteId,
        name: SITE_SHORT_NAME,
        alternateName: 'Etymology Explorer',
        url: SITE_ORIGIN,
        description: DESCRIPTION,
        inLanguage: 'en',
        author: AUTHOR,
      },
      {
        '@type': 'WebApplication',
        '@id': `${SITE_ORIGIN}/#app`,
        name: SITE_SHORT_NAME,
        alternateName: 'Etymology Explorer',
        description: DESCRIPTION,
        url: SITE_ORIGIN,
        applicationCategory: 'ReferenceApplication',
        operatingSystem: 'Any',
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
        },
        author: AUTHOR,
        inLanguage: 'en',
        isPartOf: { '@id': websiteId },
      },
    ],
  }
}

export function JsonLd() {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: serializeJsonLd(homeStructuredData()) }}
    />
  )
}
