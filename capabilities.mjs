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

// 一个模型的输入模态。供应商没标记就只给 text；永远至少有 text。
export function inputKindsOf(row) {
  const explicit = explicitInputs(row)
  if (!explicit || explicit.length === 0) return ['text']
  return explicit.includes('text') ? explicit : ['text', ...explicit]
}

// 输出模态：'text'（对话）/ 'image'（生图）/ 'video'（生视频）/ 'audio'（语音）。
export function outputKindOf(row) {
  const type = String(row?.type || '').toLowerCase()
  if (type === 'image' || type === 'video' || type === 'audio') return type
  const eps = endpointsOf(row)
  if (eps.includes('image-generation')) return 'image'
  if (eps.includes('openai-video')) return 'video'
  return 'text'
}

export function endpointsOf(row) {
  if (!row || typeof row !== 'object') return []
  if (Array.isArray(row.endpoints)) return row.endpoints.map((x) => String(x))
  if (Array.isArray(row.supported_endpoint_types)) return row.supported_endpoint_types.map((x) => String(x))
  return []
}

export function isEmbedding(row) {
  return endpointsOf(row).includes('embeddings')
}
