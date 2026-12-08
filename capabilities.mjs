// 模型能力：只读取供应商自己返回的模态标记。
//
// 重要原则：模型官方支持读图，不等于这个供应商的这条线路支持读图。供应商
// 明确返回纯文本、image:false、attachment:false 等标记时，就必须保持纯文本；
// 供应商没给模态信息时也保守按纯文本处理。这里不内置模型清单，也不按
// Gemini / Claude / -vl / omni 等模型名猜能力。
//
// 输入模态优先读取这些供应商字段：
//   input / input_types / input_modalities / inputs
//   modalities.input
//   capabilities.input（数组或 { text:true, image:true, ... }）
//   image_input / supports_image / supportsImage / vision / attachment（显式布尔值）
//
// 输出模态仍以供应商返回的 type 或 supported_endpoint_types 为准：
// image-generation → 生图，openai-video → 生视频。

export const INPUT_KINDS = ['text', 'image', 'pdf', 'audio', 'video']

// 把供应商可能给出的数组、逗号/空格分隔字符串、或布尔映射统一成模态数组。
// null = 供应商没给这个字段；[] = 供应商给了，但没列出任何输入模态。
function kindsFrom(value) {
  if (Array.isArray(value)) {
    const kinds = value.map((x) => String(x).toLowerCase())
    return INPUT_KINDS.filter((kind) => kinds.includes(kind))
  }
  if (typeof value === 'string') {
    const parts = value.toLowerCase().split(/[\s,|]+/).filter(Boolean)
    return INPUT_KINDS.filter((kind) => parts.includes(kind))
  }
  if (value && typeof value === 'object') {
    return INPUT_KINDS.filter((kind) => value[kind] === true || value[kind] === 1 || value[kind] === 'true')
  }
  return null
}

function firstKinds(...values) {
  for (const value of values) {
    const kinds = kindsFrom(value)
    if (kinds !== null) return kinds
  }
  return null
}

function boolOf(value) {
  if (value === true || value === 1 || value === 'true') return true
  if (value === false || value === 0 || value === 'false') return false
  return null
}

// 供应商直接在记录里给的输入模态；没有就返回 null。
export function explicitInputs(row) {
  if (!row || typeof row !== 'object') return null
  const direct = firstKinds(
    row.input,
    row.input_types,
    row.input_modalities,
    row.inputModalities,
    row.inputs,
    row.modalities?.input,
    row.capabilities?.input
  )
  if (direct !== null) return direct

  // 有些供应商只给一个图片输入开关。显式 false 也必须尊重。
  const imageFlag = firstBool(
    row.image_input,
    row.imageInput,
    row.supports_image,
    row.supportsImage,
    row.vision,
    row.capabilities?.input?.image,
    row.capabilities?.image,
    row.capabilities?.vision,
    row.attachment
  )
  return imageFlag === null ? null : imageFlag ? ['text', 'image'] : ['text']
}

function firstBool(...values) {
  for (const value of values) {
    const flag = boolOf(value)
    if (flag !== null) return flag
  }
  return null
}

// 聊天输入保守默认 text；明确 ASR 必须能接收音频，而不是声明音频输出。
export function inputKindsOf(row) {
  const explicit = explicitInputs(row)
  if (outputKindOf(row) === 'transcription') return [...new Set([...(explicit ?? []), 'audio'])]
  if (!explicit || explicit.length === 0) return ['text']
  return explicit.includes('text') ? explicit : ['text', ...explicit]
}

// 输出也只读供应商声明；混合 text+audio 仍是聊天，不当成 TTS。
export function explicitOutputs(row) {
  return firstKinds(row?.output, row?.output_types, row?.output_modalities,
    row?.outputModalities, row?.outputs, row?.modalities?.output, row?.capabilities?.output)
}

// kind 是用途，不等于输出模态：ASR 的真实结果是文本，但不能在聊天列表声明 text。
export function outputKindOf(row) {
  const type = String(row?.type || '').trim().toLowerCase()
  const eps = endpointsOf(row)
  if (['transcription', 'asr'].includes(type) || eps.includes('/audio/transcriptions')) return 'transcription'
  if (['embedding', 'embeddings'].includes(type) || eps.includes('embeddings')) return 'embedding'
  if (['rerank', 'jina-rerank'].includes(type) || eps.includes('jina-rerank')) return 'rerank'
  if (['speech', 'tts'].includes(type) || eps.includes('/audio/speech')) return 'audio'
  if (type === 'image' || type === 'image-generation' || eps.includes('image-generation')) return 'image'
  if (type === 'video' || type === 'openai-video' || eps.includes('openai-video')) return 'video'
  if (type === 'audio') return 'audio'
  const outputs = explicitOutputs(row)
  if (outputs?.length === 1 && ['image', 'video', 'audio'].includes(outputs[0])) return outputs[0]
  return 'text'
}

export function outputKindsOf(row) {
  const kind = outputKindOf(row)
  // PluginServing 把 audio-only 当 TTS；pluginTalks 接受 text/image/video。
  if (['transcription', 'embedding', 'rerank'].includes(kind)) return []
  if (kind !== 'text') return [kind]
  return explicitOutputs(row) ?? ['text']
}

export function endpointsOf(row) {
  if (!row || typeof row !== 'object') return []
  return [...new Set([row.endpoints, row.supported_endpoint_types]
    .flatMap((value) => Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
    .map((x) => String(x).trim().toLowerCase().replace(/^\/v1(?=\/audio\/)/, '')))]
}

export function isEmbedding(row) {
  return outputKindOf(row) === 'embedding'
}
