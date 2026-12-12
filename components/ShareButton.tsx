'use client'

import { useEffect, useRef, useState } from 'react'
import { parseEntrySelection } from '@/lib/entrySelection'

/**
 * Build a clean shareable URL from the current location, keeping only validated
 * `case` and `history` selection parameters while stripping incidental lookup
 * hints, tracking parameters, and hash fragments.
 */
export function canonicalShareUrl(href: string): string {
  const current = new URL(href)
  const selection = parseEntrySelection(current.searchParams)
  const clean = new URL(current.pathname, current.origin)
  if (selection.capitalized) clean.searchParams.set('case', 'initial')
  if (selection.historyId) clean.searchParams.set('history', selection.historyId)
  return clean.toString()
}

/** Native share sheet on touch devices; copies the canonical URL elsewhere. */
export function ShareButton() {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => clearTimeout(timerRef.current), [])

  const share = async () => {
    const url = canonicalShareUrl(window.location.href)
    if (navigator.share && matchMedia('(pointer: coarse)').matches) {
      await navigator.share({ url, title: document.title }).catch(() => undefined)
      return
    }
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard permission denied: nothing useful to show.
    }
  }

  return (
    <button
      type="button"
      onClick={share}
      className="text-sm text-muted transition-colors hover:text-ink"
      aria-live="polite"
    >
      {copied ? 'Link copied' : 'Share'}
    </button>
  )
}
