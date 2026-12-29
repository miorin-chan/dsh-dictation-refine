import assert from 'node:assert/strict'
import test from 'node:test'
import { MESSAGES_EN, resolveMessages } from '@miorin/text-morphisms/react'
import { LABELS } from '../src/client/labels.ts'
import { pipelineMessages } from '../src/client/pipeline-messages.ts'

const languages = ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru'] as const
const placeholders = (text: string) => text.match(/\{\w+\}/g)?.sort() ?? []

test('pipeline controls and form validation use the active language, including regional locales', () => {
  const controls = Object.keys(pipelineMessages('ja')) as (keyof typeof MESSAGES_EN)[]
  for (const language of languages) {
    const messages = pipelineMessages(language)
    const resolved = resolveMessages('en', messages)
    for (const key of controls) {
      assert.ok(messages[key]?.trim(), `${language}.${key}`)
      assert.deepEqual(placeholders(resolved[key]), placeholders(MESSAGES_EN[key]), `${language}.${key}`)
    }
  }
  assert.equal(new Set(languages.map(language => pipelineMessages(language).addMorphism)).size, languages.length)
  assert.equal(pipelineMessages('zh-Hans').moveUp, '上移')
  assert.equal(pipelineMessages('PT_BR').moveUp, 'Mover para cima')
  assert.equal(pipelineMessages('fr-CA').moveUp, 'Monter')
  assert.equal(pipelineMessages('it'), pipelineMessages('en'))
  assert.equal(pipelineMessages(), pipelineMessages('en'))
})

test('both consent modes disclose selection, destination and order separately from the reference options', () => {
  const selection = { en: /selected text/i, zh: /选中的文字/, ja: /選択したテキスト/, de: /markierte/i,
    es: /texto seleccionado/i, fr: /texte sélectionné/i, pt: /texto selecionado/i, ru: /выделенный текст/iu }
  for (const language of languages) {
    const labels = LABELS[language]
    for (const text of [labels.manualConsent, labels.consent]) {
      assert.deepEqual(placeholders(text), ['{model}', '{provider}'])
      assert.match(text, selection[language])
    }
    assert.ok(labels.beforeModel && labels.modelFirst && labels.termsHint)
    assert.ok(labels.numerals && labels.numeralsDesc)
    assert.ok(labels.examples && labels.examplesHint)
    assert.ok(labels.postProcessTitle && labels.smartOmit && labels.smartOmitDesc && labels.smartOmitHelp && labels.smartOmitHelpLabel)
    assert.ok(labels.separator && labels.separatorDesc && labels.sepInline && labels.sepNewline && labels.chunkModel && labels.chunkModelDesc)
    assert.notEqual(labels.examplesHint, labels.termsHint)
    assert.notEqual(labels.beforeModel, labels.modelFirst)
  }
  assert.equal(new Set(languages.map(language => LABELS[language].examplesHint)).size, languages.length)
  assert.equal(new Set(languages.map(language => LABELS[language].numerals)).size, languages.length)
  assert.equal(new Set(languages.map(language => LABELS[language].smartOmit)).size, languages.length)
  assert.equal(new Set(languages.map(language => LABELS[language].smartOmitHelp)).size, languages.length)
})
