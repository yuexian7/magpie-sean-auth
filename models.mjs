// 把 Sean AI 的模型价格转成 Magpie / OpenCode 认的 Model。
//
// 价格来源只有一个：网关的 /api/pricing（new-api 原生），失败时退回前端那份
// 同源数据，再失败退回 catalog.mjs 的内置快照。三份数据的单位不一样，但换算
// 关系是确定的（已对着 163 个模型逐个校验过）：
//
//   按 token 计费：额度/1K tokens = model_ratio × 8
//   按次计费：    美元/次      = model_price，额度/次 = model_price × 4000
//
// 再折成 Magpie 要的「美元 / 1M tokens」：额度 / 4000 / 1K × 1M = 额度 × 0.25。
import { BASE, CAP, GROUPS, DEFAULT_QUOTA_PER_USD, numOr } from './api.mjs'
import { CATALOG } from './catalog.mjs'
import { inputKindsOf, outputKindsOf, outputKindOf } from './capabilities.mjs'

export const NPM = '@ai-sdk/openai-compatible'

const QUOTA_PER_RATIO = 8

// 生成类模型（生图 / 生视频 / 语音）的模型名后小字。
const OUTPUT_TAGS = { image: '图像', video: '视频', audio: 'TTS', transcription: 'ASR', embedding: 'Embedding', rerank: 'Rerank' }

// 额度 → 美元/1M tokens。汇率固定用站点的 4000 额度 = 1 美元。
// 额度是按 1K token 记的：q 额度 / 4000 = 美元/1K；magpie 的 cost 是美元/1M，
// 1K→1M 差 1000 倍要 ×1000，而 q 本身是 1K 的度数，两个 1000 正好抵消，
// 所以最终就是 q / 4000。
function usdPerMillion(quotaPer1K) {
  const q = numOr(quotaPer1K)
  if (!q) return 0
  return Math.round((q / DEFAULT_QUOTA_PER_USD) * 1e6) / 1e6
}

// 按次计费的模型，单次价格（美元）。new-api 的 model_price 本来就是美元，
// 网页上显示的「额度/次」是它 ×4000，所以这里直接用，不能再除一次。
export function usdPerCall(price) {
  const p = numOr(price)
  if (!p) return 0
  return Math.round(p * 1e6) / 1e6
}

function isFree(row) {
  if (row.free === true) return true
  if (row.quotaType === 1) return numOr(row.price) === 0
  return numOr(row.ratio) === 0
}

// 一个模型能拿到哪些套餐。这是这次要讲清楚的事，所以标签直接写出来：
//   · default 分组 = 固定额度/签到额度就能用
//   · 只在 B 不在 default = 必须开对应的卡（全模型无限卡或单模型卡）
//   · 两组都有 = 两种额度都能用
export function groupsOf(row) {
  const groups = Array.isArray(row.groups) ? row.groups : []
  return GROUPS.filter((g) => groups.includes(g.key))
}

// 判定顺序很重要：免费 → 固定额度 → 需开卡。
// 已经验证过 default 是 B 的子集（106 个模型全部同时属于 B），所以
// 「在 default 里」就等于「签到/固定额度能直接调用」；只在 B 不在 default
// 的 57 个模型，必须靠开卡才走得到。
export function quotaScopeOf(row) {
  const groups = Array.isArray(row.groups) ? row.groups : []
  if (isFree(row)) return { key: 'free', label: '免费' }
  if (groups.includes(CAP.default)) return { key: 'quota', label: '额度可用' }
  if (groups.includes(CAP.card)) return { key: 'card', label: '需开卡' }
  return { key: 'card', label: '需开卡' }
}

// 标签只放这一条模型特有的信息：生成类模型说明它是图像/视频/TTS，按次计费
// 的说明一次扣多少额度。「额度可用 / 需开卡」和倍率都不标——额度范围是套餐
// 的事，价格 magpie 自己会显示。
//
// 按次计费的单位是「额度/次」，不是价格倍率：一次调用固定扣这么多额度，
// 跟按 token 计费那种「每 1K token 多少额度」是两套账，别混在一起看。
const QUOTA_PER_USD_SITE = 4000

function tagFor(row, output) {
  const parts = []
  const media = OUTPUT_TAGS[output]
  if (media) parts.push(media)
  if (!isFree(row) && row.quotaType === 1) {
    const quota = Math.round(usdPerCall(row.price) * QUOTA_PER_USD_SITE)
    if (quota > 0) parts.push('按次 ' + quota + ' 额度')
  }
  return parts.join(' · ')
}

// 输入模态来自 capabilities.mjs：只认供应商自己返回的模态标记；供应商明确
// 标纯文本就保持纯文本，没给标记也按纯文本处理。绝不按模型官方能力或模型名猜。
// 输出模态看供应商给的 type / supported_endpoint_types（image-generation /
// openai-video）。
function modalitiesOf(row) {
  const input = inputKindsOf(row)
  const output = outputKindsOf(row)
  return { input, output }
}

function capabilitiesOf(row, modalities) {
  const has = (k) => modalities.input.includes(k)
  const out = (k) => modalities.output.includes(k)
  const generates = outputKindOf(row) !== 'text'
  return {
    temperature: !generates,
    reasoning: !generates,
    attachment: has('image') || has('pdf') || has('audio') || has('video'),
    toolcall: !generates,
    input: { text: has('text'), image: has('image'), audio: has('audio'), video: has('video'), pdf: has('pdf') },
    output: { text: out('text'), image: out('image'), audio: out('audio'), video: out('video'), pdf: false },
    interleaved: false
  }
}

// cost 是 Magpie 展示用的「美元 / 1M tokens」。按次计费的模型没有 token 价，
// 这里用单次价折算成「每次」的量级，靠 tag 说明是按次。
export function costOf(row) {
  if (row.quotaType === 1) {
    const call = usdPerCall(row.price)
    // 按次计费的模型没有输入/输出之分，两个都放单次价，标签里写明按次。
    return { input: call, output: call, cache: { read: 0, write: 0 } }
  }
  const input = usdPerMillion(row.ratio * QUOTA_PER_RATIO)
  const out = Math.round(input * numOr(row.completionRatio, 1) * 1e6) / 1e6
  const cache = Math.round(input * numOr(row.cacheRatio, 1) * 1e6) / 1e6
  return { input, output: out, cache: { read: cache, write: 0 } }
}

// Magpie 从本地 ID 的 catalog.ServesOf 找 ASR/embedding/rerank；别名不能发给供应商。
function prefixLocalID(id, marker) {
  const split = id.lastIndexOf('/') + 1
  return `${id.slice(0, split)}${marker}-${id.slice(split)}`
}

function localIDOf(row, kind) {
  const marker = { transcription: 'transcribe', embedding: 'embedding', rerank: 'rerank' }[kind]
  const id = String(row.id)
  if (kind === 'text') return id
  const split = id.lastIndexOf('/') + 1
  const suffix = id.slice(split).toLowerCase()
  // catalog 只看最后一个 / 后的名字，并按 rerank → embed → transcribe 判定。
  const serving = suffix.includes('rerank') ? 'rerank'
    : suffix.includes('embed') || suffix.startsWith('bge-') || suffix.startsWith('voyage-') ? 'embedding'
    : suffix.includes('transcribe') || suffix.includes('whisper') ? 'transcription' : null
  if (serving && serving !== kind) {
    // 冲突名字编码成纯十六进制，不能把原名里更高优先级的用途关键字带回别名。
    const encoded = Array.from(id.slice(split), (char) => char.codePointAt(0).toString(16).padStart(6, '0')).join('')
    return `${id.slice(0, split)}${marker || kind}-${encoded}`
  }
  return marker && serving !== kind ? prefixLocalID(id, marker) : id
}

export function toModel(row, options = {}) {
  const modalities = modalitiesOf(row)
  const output = outputKindOf(row)
  const generates = output !== 'text'
  const capabilities = capabilitiesOf(row, modalities)
  const base = {
    id: localIDOf(row, output),
    name: row.id,
    api: { id: row.id, url: options.base || BASE, npm: NPM },
    status: 'active',
    headers: {},
    options: {},
    cost: costOf(row),
    // 生成类模型（生图/生视频）的 limit 不是 token 数，别硬塞上下文窗口。
    limit: generates ? { context: 0, output: 0 } : { context: numOr(options.context, 0), output: numOr(options.output, 0) },
    modalities,
    reasoning: capabilities.reasoning,
    tool_call: capabilities.toolcall,
    attachment: capabilities.attachment,
    capabilities,
    release_date: '',
    variants: {},
    tag: tagFor(row, output),
    free: isFree(row)
  }
  // 生成类模型要带 provider.npm，magpie 才会把 /v1/images/* 和 /v1/videos/*
  // 路由到这个插件；视频模型再用 kind 标明是视频。
  if (generates) {
    base.provider = { npm: NPM }
    base.kind = output === 'audio' ? 'speech' : output
  }
  return base
}

export function buildModels(rows, options = {}) {
  const out = {}
  for (const row of rows || []) {
    if (!row?.id) continue
    const model = toModel(row, options)
    // 若供应商恰好有同名原始模型，继续加用途前缀，避免别名覆盖真实模型。
    while ((out[model.id] && out[model.id].api.id !== row.id) || (model.id !== row.id && rows.some((other) => other?.id === model.id))) {
      model.id = prefixLocalID(model.id, outputKindOf(row) === 'transcription' ? 'transcribe' : outputKindOf(row))
    }
    out[model.id] = model
  }
  return out
}

// 内置快照：接口全都拿不到时至少还能列出模型和价格。
export function bakedModels(options = {}) {
  return buildModels(CATALOG.models, options)
}

// 实时列表和内置快照的关系：**实时列表是唯一权威**。
//   · 取到了模型：就只列这些。接口这次没返回的（下架的、改名 / 换 id 的）
//     一律不再显示；免费标记、价格、倍率、模态等标注也全部按这次返回的数据
//     重算，绝不把内置快照里过时的模型和价格混进来。
//   · 实时接口整个取不到（断网 / 关掉 live_pricing）：才退回内置快照兜底。
export function mergeLists(live, baked) {
  if (live && Object.keys(live).length) return { ...live }
  return baked
}

// 按「额度能不能用」分组，给 README 和用量卡复用。
export function quotaMatrix(rows) {
  const out = { free: [], quota: [], card: [] }
  for (const row of rows || []) {
    const scope = quotaScopeOf(row)
    out[scope.key].push(row.id)
  }
  return out
}
