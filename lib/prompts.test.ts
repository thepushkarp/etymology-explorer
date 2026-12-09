import { describe, expect, test } from 'bun:test'
import { buildSystemPrompt, buildUserPrompt } from './prompts'

describe('synthesis prompts', () => {
  test('pins a non-English lexeme to its language and keeps the prose English', () => {
    const french = buildSystemPrompt('fr')
    expect(french.startsWith(buildSystemPrompt('en'))).toBe(true)
    expect(french).toContain('explicitly French; never reinterpret it as an English word')
    expect(french).toContain('Write the definitions and origin stories in English')
    expect(french).toContain('write text in French')
    expect(buildSystemPrompt('en')).not.toContain('LEXEME LANGUAGE')
    expect(buildUserPrompt('fenêtre', 'fr', 'data')).toContain('French (fr) lexeme: "fenêtre"')
  })

  test('appends a language’s own notes only to that language', () => {
    expect(buildSystemPrompt('pt')).toContain('neutral Portuguese')
    expect(buildSystemPrompt('es')).not.toContain('PORTUGUESE')
  })

  test('instructs covering everyday contemporary senses alongside specialist senses', () => {
    const prompt = buildSystemPrompt('en')
    expect(prompt).toContain('Dictionary sense order is not modern frequency')
    expect(prompt).toContain('everyday or colloquial contemporary sense')
  })
})
