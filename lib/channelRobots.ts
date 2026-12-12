/** Beta builds (APP_CHANNEL=beta) must never be indexed; canonicals still name production. */
export const BETA_ROBOTS = { index: false, follow: false } as const

export function isBetaChannel(): boolean {
  return process.env.NEXT_PUBLIC_APP_CHANNEL === 'beta'
}
