'use client'

import { useEffect, useState } from 'react'
import { GitHubIcon } from '@/components/Icons'
import { REPO_URL, STARGAZERS_URL } from '@/lib/changelog'
import type { ApiResponse } from '@/lib/types'

let cachedStars: number | null | undefined
let pendingRequest: Promise<number | null> | null = null

function loadStars(): Promise<number | null> {
  if (cachedStars !== undefined) return Promise.resolve(cachedStars)
  if (!pendingRequest) {
    pendingRequest = fetch('/api/github-stars')
      .then(async (response) => {
        if (!response.ok) return null
        const body = (await response.json()) as ApiResponse<{ stars: number }>
        return typeof body.data?.stars === 'number' ? body.data.stars : null
      })
      .catch(() => null)
      .then((stars) => {
        cachedStars = stars
        pendingRequest = null
        return stars
      })
  }
  return pendingRequest
}

const numberFormat = new Intl.NumberFormat('en')

export function GitHubStarButton({ initialStars }: { initialStars?: number | null }) {
  const [stars, setStars] = useState<number | null>(initialStars ?? cachedStars ?? null)

  useEffect(() => {
    if (initialStars !== undefined) return
    let active = true
    void loadStars().then((count) => {
      if (active && count !== null) setStars(count)
    })
    return () => {
      active = false
    }
  }, [initialStars])

  return (
    <span className="inline-flex shrink-0 items-stretch text-sm leading-none">
      <a
        href={REPO_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="group inline-flex items-center gap-1.5 whitespace-nowrap border border-rule bg-wash/70 px-2 py-1 text-muted transition-colors hover:border-muted hover:bg-wash hover:text-ink focus-visible:z-10"
      >
        <GitHubIcon className="shrink-0 text-[1em] transition-colors group-hover:text-accent" />
        <span>
          Star<span className="sr-only"> on GitHub</span>
        </span>
      </a>
      {stars !== null && (
        <a
          href={STARGAZERS_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`${numberFormat.format(stars)} stargazers on GitHub`}
          className="inline-flex items-center border border-l-0 border-rule bg-paper px-2 py-1 tabular-nums text-muted transition-colors hover:border-muted hover:text-ink focus-visible:z-10"
        >
          {numberFormat.format(stars)}
        </a>
      )}
    </span>
  )
}
