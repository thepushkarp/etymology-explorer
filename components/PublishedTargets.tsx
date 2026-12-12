'use client'

import { createContext, useContext, type ReactNode } from 'react'
import type { PublishedTargets } from '@/lib/wordLinks'

const PublishedTargetsContext = createContext<PublishedTargets | undefined>(undefined)

/**
 * Supplies the server's one-batch published-corpus lookup to every word link
 * in a saved entry. Absent (live traces), links keep their ungated form.
 */
export function PublishedTargetsProvider({
  targets,
  children,
}: {
  targets?: PublishedTargets
  children: ReactNode
}) {
  return (
    <PublishedTargetsContext.Provider value={targets}>{children}</PublishedTargetsContext.Provider>
  )
}

export function usePublishedTargets(): PublishedTargets | undefined {
  return useContext(PublishedTargetsContext)
}
