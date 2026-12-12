import { memo } from 'react'
import Link from 'next/link'
import { REPO_URL } from '@/lib/changelog'

const LINKS = [
  { href: '/words', label: 'Index' },
  { href: '/learn/what-is-etymology', label: 'Learn' },
  { href: '/about/methodology', label: 'Methodology' },
  { href: '/faq', label: 'FAQ' },
]

export const SiteFooter = memo(function SiteFooter() {
  return (
    <footer className="mx-auto mt-auto flex w-full max-w-3xl flex-wrap items-center gap-x-6 gap-y-2 px-4 pb-8 pt-20 text-sm text-muted sm:px-6">
      <nav className="flex gap-5" aria-label="Footer">
        {LINKS.map((link) => (
          <Link key={link.href} href={link.href} className="transition-colors hover:text-ink">
            {link.label}
          </Link>
        ))}
      </nav>
      <p className="ml-auto flex items-center gap-2">
        <a href={REPO_URL} target="_blank" rel="noopener noreferrer" className="link">
          Source Code
        </a>
        <span aria-hidden="true" className="text-rule">
          |
        </span>
        <span>
          Made by{' '}
          <a
            href="https://www.thepushkarp.com/"
            target="_blank"
            rel="noopener noreferrer"
            className="link"
          >
            Pushkar
          </a>
        </span>
      </p>
    </footer>
  )
})
