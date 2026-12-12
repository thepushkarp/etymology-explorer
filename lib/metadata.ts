import type { Metadata } from 'next'
import { SITE_SHORT_NAME } from '@/lib/site'

/** The root brand Open Graph card rendered by app/og/route.tsx. */
export const DEFAULT_OG_IMAGE = {
  url: '/og',
  width: 1200,
  height: 630,
  alt: `${SITE_SHORT_NAME} - Discover Word Origins`,
} as const

export interface OgImage {
  url: string
  width?: number
  height?: number
  alt?: string
}

export interface PageMetadataInput {
  title: string
  description: string
  /** Path relative to metadataBase (e.g. /words) or an absolute URL. */
  canonical: string
  ogType?: 'website' | 'article'
  ogImage?: OgImage
  /** Open Graph / Twitter title; defaults to `${title} - EtymEx`. */
  socialTitle?: string
  twitterTitle?: string
  twitterDescription?: string
}

/**
 * Page metadata with complete openGraph and twitter objects. Next.js merges
 * these keys shallowly with the root layout, so a page that sets only part of
 * openGraph silently loses the inherited siteName, type and image; always
 * emitting every field prevents that.
 */
export function buildPageMetadata({
  title,
  description,
  canonical,
  ogType = 'website',
  ogImage = DEFAULT_OG_IMAGE,
  socialTitle,
  twitterTitle,
  twitterDescription,
}: PageMetadataInput): Metadata {
  const shareTitle = socialTitle ?? `${title} - ${SITE_SHORT_NAME}`
  const image = { ...DEFAULT_OG_IMAGE, ...ogImage }
  return {
    title,
    description,
    alternates: { canonical },
    openGraph: {
      title: shareTitle,
      description,
      url: canonical,
      siteName: SITE_SHORT_NAME,
      type: ogType,
      locale: 'en_US',
      images: [image],
    },
    twitter: {
      card: 'summary_large_image',
      title: twitterTitle ?? shareTitle,
      description: twitterDescription ?? description,
      images: [image.url],
    },
  }
}

/** JSON-LD script body; escapes `<` so the payload cannot close its script element. */
export function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}
