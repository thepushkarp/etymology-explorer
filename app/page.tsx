import type { Metadata } from 'next'
import { JsonLd } from '@/components/JsonLd'
import { Landing } from '@/components/Landing'
import { getFeaturedPublishedWords, type FeaturedWord } from '@/lib/corpusIndex'
import { PREFERRED_FEATURED_EXAMPLES } from '@/lib/landingExamples'

export const metadata: Metadata = {
  alternates: { canonical: '/' },
}

// Cache-only: featured words come from the write-time corpus index, never the
// research/LLM pipeline, so crawler visits cost nothing. Legacy /?q=word deep
// links are redirected in proxy.ts.
export const revalidate = 3600

/** Published featured words; any corpus failure yields the curated fallback. */
async function loadInitialFeatured(): Promise<FeaturedWord[]> {
  try {
    return await getFeaturedPublishedWords(PREFERRED_FEATURED_EXAMPLES)
  } catch {
    return []
  }
}

export default async function Home() {
  const initialFeatured = await loadInitialFeatured()
  return (
    <>
      <JsonLd />
      <Landing initialFeatured={initialFeatured} />
    </>
  )
}
