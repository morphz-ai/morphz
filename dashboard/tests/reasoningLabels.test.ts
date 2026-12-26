import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { resolveReasoningEffort } from '../src/app/reasoning.ts'

test('reasoning effort labels omit ambiguous default and use exact English Runtime values', () => {
  for (const locale of ['zh', 'en']) {
    const { reasoning } = JSON.parse(readFileSync(new URL(`../src/i18n/locales/${locale}.json`, import.meta.url), 'utf8'))
    assert.equal('defaultUnknown' in reasoning, false)
    assert.equal(typeof reasoning.unavailable, 'string')
    assert.ok(reasoning.unavailable.length > 0)
    assert.deepEqual(Object.fromEntries(['off', 'low', 'medium', 'high', 'xhigh', 'max'].map(key => [key, reasoning[key]])), {
      off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
    })
  }
})

test('resolveReasoningEffort always picks a concrete supported level or undefined when unavailable', () => {
  const astraLevels = ['low', 'medium', 'high', 'xhigh', 'max'] as const
  assert.equal(resolveReasoningEffort(astraLevels), 'medium')
  assert.equal(resolveReasoningEffort(astraLevels, 'xhigh'), 'xhigh')
  assert.equal(resolveReasoningEffort(astraLevels, 'none'), 'low')
  assert.equal(resolveReasoningEffort(['none', 'low', 'high', 'max'], 'xhigh'), 'high')
  assert.equal(resolveReasoningEffort([], 'high'), undefined)
})
