// 离线媒体分类及本地别名/API ID 契约。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { outputKindOf, outputKindsOf } from './capabilities.mjs'
import { buildModels, toModel, NPM } from './models.mjs'
import { _internal, PROVIDER_ID } from './index.mjs'

const rowOf = (fields) => ({ id: 'vendor-arbitrary', ...fields })

test('new-api 实际媒体 endpoint 与明确 type/输出模态分类', () => {
  for (const [endpoint, kind, outputs] of [
    ['image-generation', 'image', ['image']],
    ['openai-video', 'video', ['video']],
    ['embeddings', 'embedding', []],
    ['jina-rerank', 'rerank', []],
    ['/audio/speech', 'audio', ['audio']],
    ['/audio/transcriptions', 'transcription', []]
  ]) {
    for (const field of ['endpoints', 'supported_endpoint_types']) {
      const row = rowOf({ [field]: [endpoint] })
      assert.equal(outputKindOf(row), kind, endpoint)
      assert.deepEqual(outputKindsOf(row), outputs, endpoint)
    }
  }
  for (const [type, kind] of [
    ['speech', 'audio'], ['tts', 'audio'], ['transcription', 'transcription'],
    ['asr', 'transcription'], ['embedding', 'embedding'], ['rerank', 'rerank'],
    ['image', 'image'], ['video', 'video']
  ]) assert.equal(outputKindOf(rowOf({ type })), kind, type)
  for (const kind of ['audio', 'image', 'video']) {
    assert.equal(outputKindOf(rowOf({ output_modalities: [kind] })), kind)
  }
  assert.equal(outputKindOf(rowOf({ endpoints: ['/v1/audio/transcriptions'] })), 'transcription')
  assert.equal(outputKindOf(rowOf({ endpoints: ['openai'], supported_endpoint_types: ['embeddings'] })), 'embedding')
})

test('TTS audio-only；ASR 空输出/audio 输入，不能误判 TTS 或聊天', () => {
  const tts = toModel(rowOf({ type: 'tts', output: ['text', 'audio'] }))
  assert.deepEqual(tts.modalities.output, ['audio'])
  assert.equal(tts.kind, 'speech')
  assert.equal(tts.provider.npm, NPM)
  assert.match(tts.tag, /TTS/)
  for (const fields of [{ type: 'asr' }, { endpoints: ['/audio/transcriptions'] }]) {
    const asr = toModel(rowOf({ ...fields, output: ['text', 'audio'] }))
    assert.deepEqual(asr.modalities.output, [])
    assert.deepEqual(asr.modalities.input, ['audio'])
    assert.equal(asr.capabilities.output.audio, false)
    assert.equal(asr.capabilities.output.text, false)
    assert.equal(asr.capabilities.input.audio, true)
    assert.equal(asr.kind, 'transcription')
    assert.equal(asr.tool_call, false)
    assert.match(asr.id, /transcribe/)
    assert.match(asr.tag, /ASR/)
  }
})

test('embedding/rerank 不在聊天输出且不用生成文本工具能力', () => {
  for (const [endpoint, kind] of [['embeddings', 'embedding'], ['jina-rerank', 'rerank']]) {
    const model = toModel(rowOf({ endpoints: [endpoint], output: ['text'] }))
    assert.deepEqual(model.modalities.output, [])
    assert.equal(model.kind, kind)
    assert.equal(model.tool_call, false)
    assert.equal(model.reasoning, false)
    assert.equal(model.capabilities.temperature, false)
    assert.ok(model.id.includes(kind))
    assert.equal(model.api.id, 'vendor-arbitrary')
  }
})

test('常规 text+audio 保留聊天；普通 LLM 名称不推测图片输入或媒体用途', () => {
  const chat = toModel(rowOf({ type: 'text', output_modalities: ['text', 'audio'] }))
  assert.deepEqual(chat.modalities.output, ['text', 'audio'])
  assert.equal(chat.kind, undefined)
  assert.equal(chat.tool_call, true)
  for (const id of ['gemini-vision', 'claude-vl', 'gpt-omni', 'whisper', 'tts-name', 'embedding-name']) {
    const model = toModel({ id })
    assert.equal(model.id, id)
    assert.deepEqual(model.modalities.input, ['text'])
    assert.deepEqual(model.modalities.output, ['text'])
    assert.equal(model.capabilities.input.image, false)
  }
})

test('buildModels 本地别名建键，API ID/URL 原样保留且不覆盖同名真实模型', () => {
  const rows = [
    { id: 'opaque-asr', type: 'asr' },
    { id: 'opaque-vector', endpoints: ['embeddings'] },
    { id: 'opaque-ranking', endpoints: ['jina-rerank'] },
    { id: 'vendor-transcribe', type: 'asr' },
    { id: 'transcribe-opaque-asr', type: 'text' }
  ]
  const models = buildModels(rows, { base: 'https://vendor.invalid/v1' })
  assert.equal(Object.keys(models).length, rows.length)
  for (const row of rows) {
    const model = Object.values(models).find((m) => m.api.id === row.id)
    assert.ok(model, row.id)
    assert.equal(models[model.id], model)
    assert.equal(model.api.url, 'https://vendor.invalid/v1')
    assert.equal(model.name, row.id)
  }
  assert.equal(models['vendor-transcribe'].api.id, 'vendor-transcribe')
  assert.equal(models['transcribe-opaque-asr'].api.id, 'transcribe-opaque-asr')
  assert.equal(models['transcribe-transcribe-opaque-asr'].api.id, 'opaque-asr')
})

// 与宿主 catalog.ServesOf 的截名/优先级契约一致，不据此猜供应商用途。
function catalogServing(id) {
  const name = id.slice(id.lastIndexOf('/') + 1).toLowerCase()
  return name.includes('rerank') ? 'rerank' : name.includes('embed') || name.startsWith('bge-') || name.startsWith('voyage-') ? 'embedding' : name.includes('transcribe') || name.includes('whisper') ? 'transcription' : null
}

test('命名空间与冲突关键字不能改变 catalog 的实际用途分类', () => {
  for (const [id, type, expected] of [
    ['vendor/model', 'asr', 'transcription'],
    ['transcribe-vendor/model', 'asr', 'transcription'],
    ['vendor/rerank-embed-transcribe', 'asr', 'transcription'],
    ['vendor/rerank-vector', 'embedding', 'embedding'],
    ['vendor/embed-transcribe', 'rerank', 'rerank'],
    ['vendor/embed-model', 'tts', null],
    ['vendor/rerank-model', 'image', null],
    ['vendor/transcribe-model', 'video', null],
    ['vendor/bge-model', 'asr', 'transcription'],
    ['vendor/voyage-model', 'tts', null],
    ['vendor/whisper-model', 'image', null]
  ]) {
    const model = toModel({ id, type })
    assert.equal(catalogServing(model.id), expected, id)
    assert.equal(model.api.id, id)
    assert.ok(model.id.startsWith(id.slice(0, id.lastIndexOf('/') + 1)))
  }
  const rows = [
    { id: 'vendor/model', type: 'asr' },
    { id: 'vendor/transcribe-model', type: 'text' },
    { id: 'vendor/transcribe-transcribe-model', type: 'text' },
    { id: 'vendor/rerank-embed', type: 'asr' }
  ]
  const encoded = toModel(rows[3]).id
  rows.push({ id: encoded, type: 'text' })
  const models = buildModels(rows)
  assert.equal(Object.keys(models).length, rows.length)
  for (const row of rows) {
    const model = Object.values(models).find((entry) => entry.api.id === row.id)
    assert.ok(model, row.id)
    if (row.type === 'asr') assert.equal(catalogServing(model.id), 'transcription')
  }
  assert.equal(models['vendor/transcribe-transcribe-transcribe-model'].api.id, 'vendor/model')
})

test('config 路径保留别名 key，同时把原供应商 ID 交给宿主的 API 解析', () => {
  const models = buildModels([
    { id: 'opaque-asr', type: 'asr' },
    { id: 'opaque-vector', type: 'embedding' },
    { id: 'opaque-ranking', type: 'rerank' }
  ])
  const cfg = {}
  _internal.configHook(cfg, { baked: () => models })
  const configured = cfg.provider[PROVIDER_ID].models
  assert.deepEqual(Object.keys(configured), Object.keys(models))
  for (const [key, model] of Object.entries(models)) {
    assert.equal(configured[key].id, model.api.id)
    assert.equal(configured[key].api.id, model.api.id)
    assert.equal(models[key].id, key, 'config 不得修改动态列表中的本地 ID')
  }
})
