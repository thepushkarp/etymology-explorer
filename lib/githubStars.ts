import { fetchWithTimeout } from '@/lib/fetchUtils'
import { SOURCE_USER_AGENT } from '@/lib/sourceUserAgent'

const GITHUB_REPO_API_URL = 'https://api.github.com/repos/thepushkarp/etymology-explorer'
const GITHUB_TIMEOUT_MS = 5_000

export async function fetchGitHubStars(): Promise<number | null> {
  try {
    const response = await fetchWithTimeout(
      GITHUB_REPO_API_URL,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': SOURCE_USER_AGENT,
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
      GITHUB_TIMEOUT_MS
    )
    if (!response.ok) return null

    const body = (await response.json()) as { stargazers_count?: unknown }
    const count = body.stargazers_count
    return typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : null
  } catch {
    return null
  }
}
