import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { GitHubStarButton } from './GitHubStarButton'
import { SiteFooter } from './SiteFooter'
import { SiteHeader } from './SiteHeader'
import { REPO_URL, STARGAZERS_URL } from '@/lib/changelog'

describe('SiteFooter', () => {
  test('links to the repository with the Source Code label', () => {
    const html = renderToStaticMarkup(<SiteFooter />)
    expect(html).toContain(`href="${REPO_URL}"`)
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).toContain('>Source Code</a>')
    expect(html).not.toContain('>Source</a>')
  })

  test('includes Methodology alongside Index, Learn, and FAQ links', () => {
    const html = renderToStaticMarkup(<SiteFooter />)
    expect(html).toContain('href="/words"')
    expect(html).toContain('href="/learn/what-is-etymology"')
    expect(html).toContain('href="/about/methodology"')
    expect(html).toContain('>Methodology</a>')
    expect(html).toContain('href="/faq"')
  })
})

describe('GitHubStarButton', () => {
  test('renders the Star button without a count segment when stars are unavailable', () => {
    const html = renderToStaticMarkup(<GitHubStarButton initialStars={null} />)
    expect(html).toContain(`href="${REPO_URL}"`)
    expect(html).toContain('Star<span class="sr-only"> on GitHub</span>')
    expect(html).not.toContain(STARGAZERS_URL)
  })

  test('renders the formatted stargazers badge when a count is available', () => {
    const html = renderToStaticMarkup(<GitHubStarButton initialStars={1234} />)
    expect(html).toContain(`href="${REPO_URL}"`)
    expect(html).toContain(`href="${STARGAZERS_URL}"`)
    expect(html).toContain('aria-label="1,234 stargazers on GitHub"')
    expect(html).toContain('>1,234</a>')
  })
})

describe('SiteHeader', () => {
  test('places the GitHub Star button between VersionInfo and ThemeToggle', () => {
    const html = renderToStaticMarkup(<SiteHeader />)
    const versionIndex = html.indexOf('open changelog')
    const starIndex = html.indexOf(`href="${REPO_URL}"`)
    const themeIndex = html.indexOf('Toggle dark mode')

    expect(versionIndex).toBeGreaterThan(-1)
    expect(starIndex).toBeGreaterThan(versionIndex)
    expect(themeIndex).toBeGreaterThan(starIndex)
  })
})
