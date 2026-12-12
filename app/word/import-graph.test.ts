import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * Budget invariant: crawler traffic to public pages and discovery routes must
 * NEVER trigger LLM spend. This test statically walks the transitive import
 * graph of every crawler-facing route and asserts the research/LLM pipeline
 * modules are absent.
 */

const REPO_ROOT = resolve(import.meta.dir, '..', '..')
const FORBIDDEN_MODULES = ['lib/research.ts', 'lib/llm.ts', 'lib/openrouterResponses.ts']

const CRAWLER_ROUTES = [
  'app/word/[...segments]/page.tsx',
  'app/page.tsx',
  'app/layout.tsx',
  'app/sitemap.ts',
  'app/words/page.tsx',
  'app/words/[lang]/page.tsx',
  'app/og/route.tsx',
  'app/about/methodology/page.tsx',
  'app/faq/page.tsx',
  'app/learn/what-is-etymology/page.tsx',
  'app/api/lookup-group/route.ts',
  'app/api/random-word/route.ts',
]

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mts']

// Matches static imports/re-exports, dynamic import(), and side-effect imports
const IMPORT_SPECIFIER_PATTERN =
  /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g

function resolveSpecifier(specifier: string, fromFile: string): string | null {
  let base: string
  if (specifier.startsWith('@/')) {
    base = join(REPO_ROOT, specifier.slice(2))
  } else if (specifier.startsWith('./') || specifier.startsWith('../')) {
    base = resolve(dirname(fromFile), specifier)
  } else {
    return null // bare specifier (node_modules / builtins) — out of scope
  }

  const candidates = [
    base,
    ...SOURCE_EXTENSIONS.map((ext) => `${base}${ext}`),
    ...SOURCE_EXTENSIONS.map((ext) => join(base, `index${ext}`)),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate
    }
  }
  return null // non-source assets (css, json) — nothing to walk
}

function collectModuleGraph(entry: string): Set<string> {
  const visited = new Set<string>()
  const queue: string[] = [entry]

  while (queue.length > 0) {
    const file = queue.pop()
    if (!file || visited.has(file)) continue
    visited.add(file)
    if (!SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext))) continue

    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(IMPORT_SPECIFIER_PATTERN)) {
      const specifier = match[1] ?? match[2] ?? match[3]
      if (!specifier) continue
      const resolved = resolveSpecifier(specifier, file)
      if (resolved) queue.push(resolved)
    }
  }

  return visited
}

describe('crawler-facing module graphs (zero LLM spend invariant)', () => {
  test('every forbidden pipeline module exists at its guarded path', () => {
    for (const relativePath of FORBIDDEN_MODULES) {
      // Guard: if a module was renamed, this test must be updated, not skipped.
      expect(existsSync(join(REPO_ROOT, relativePath))).toBe(true)
    }
  })

  for (const route of CRAWLER_ROUTES) {
    test(`${route} never imports the research or LLM pipeline`, () => {
      const entry = join(REPO_ROOT, route)
      expect(existsSync(entry)).toBe(true)
      const graph = collectModuleGraph(entry)
      for (const relativePath of FORBIDDEN_MODULES) {
        expect(graph.has(join(REPO_ROOT, relativePath))).toBe(false)
      }
    })
  }

  test('word pages and corpus hubs stay grounded in cache and corpus modules', () => {
    const wordGraph = collectModuleGraph(join(REPO_ROOT, 'app/word/[...segments]/page.tsx'))
    expect(wordGraph.has(join(REPO_ROOT, 'lib/cache.ts'))).toBe(true)
    expect(wordGraph.has(join(REPO_ROOT, 'lib/corpusIndex.ts'))).toBe(true)

    const wordsGraph = collectModuleGraph(join(REPO_ROOT, 'app/words/page.tsx'))
    expect(wordsGraph.has(join(REPO_ROOT, 'lib/tracedWords.ts'))).toBe(true)
  })
})
