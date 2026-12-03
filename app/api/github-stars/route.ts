import { NextResponse } from 'next/server'
import { fetchGitHubStars } from '@/lib/githubStars'
import type { ApiResponse } from '@/lib/types'

export const dynamic = 'force-dynamic'

export async function GET() {
  const stars = await fetchGitHubStars()
  if (stars === null) {
    return NextResponse.json<ApiResponse<null>>(
      { success: false, error: 'GitHub stars unavailable' },
      {
        status: 503,
        headers: {
          'Cache-Control': 'public, max-age=60, s-maxage=60',
          'Vercel-CDN-Cache-Control': 'public, s-maxage=60',
        },
      }
    )
  }

  return NextResponse.json<ApiResponse<{ stars: number }>>(
    { success: true, data: { stars } },
    {
      headers: {
        'Cache-Control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
        'Vercel-CDN-Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
      },
    }
  )
}
