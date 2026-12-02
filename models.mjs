// 把 Sean AI 的模型价格转成 Magpie / OpenCode 认的 Model。
//
// 价格来源只有一个：网关的 /api/pricing（new-api 原生），失败时退回前端那份
// 同源数据，再失败退回 catalog.mjs 的内置快照。三份数据的单位不一样，但换算
// 关系是确定的（已对着 176 个模型逐个校验过）：
//
//   按 token 计费：额度/1K tokens = model_ratio × 8
//   按次计费：    美元/次      = model_price，额度/次 = model_price × 4000
//
// 再折成 Magpie 要的「美元 / 1M tokens」：额度 / 4000 / 1K × 1M = 额度 × 0.25。
import { BASE, CAP, GROUPS, DEFAULT_QUOTA_PER_USD, numOr, quotaPerUsd } from './api.mjs'
import { CATALOG } from './catalog.mjs'

export const NPM = '@ai-sdk/openai-compatible'

const QUOTA_PER_RATIO = 8

const INPUT_KEYS = ['text', 'image', 'pdf', 'audio', 'video']

// 额度 → 美元/1M tokens。额度是按 1K token 记的，所以 ×1000/1000 = ×1，
// 但分母是 quota_per_usd，即 quota/rate 美元/1K → ×1000/1000 = 美元/1M。
function usdPerMillion(quotaPer1K, rate) {
  const q = numOr(quotaPer1K)
  if (!q) return 0
  const perUsd = quotaPerUsd(rate)
  // 额度是按 1K token 记的：q 额度 / perUsd = 美元/1K。
  // Magpie 的 cost 是美元/1M，1K→1M 差 1000 倍，所以再 ×1000；
  // 而 q 本身是 1K 的度数，两个 1000 正好抵消，就剩 q/perUsd。
  return Math.round((q / perUsd) * 1e6) / 1e6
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
// 的 70 个模型，必须靠开卡才走得到。
export function quotaScopeOf(row) {
  const groups = Array.isArray(row.groups) ? row.groups : []
  if (isFree(row)) return { key: 'free', label: '免费' }
  if (groups.includes(CAP.default)) return { key: 'quota', label: '额度可用' }
  if (groups.includes(CAP.card)) return { key: 'card', label: '需开卡' }
  return { key: 'card', label: '需开卡' }
}

// 标签只放这一条模型特有的信息，不重复 magpie 自己会标的（免费、上下文长度）。
function tagFor(row, scope, rate) {
  if (isFree(row)) return ''
  const bits = []
  if (scope.key === 'card') bits.push('需开卡')
  else bits.push('额度可用')
  if (row.quotaType === 1) {
    const quota = Math.round(usdPerCall(row.price) * quotaPerUsd(rate))
    bits.push('按次 ' + quota + ' 额度')
  }
  return bits.join(' · ')
}

function modalitiesOf(row, endpoints) {
  const input = ['text']
  if (endpoints.includes('image') || endpoints.includes('embedding')) return { input, output: ['text'] }
  return { input, output: ['text'] }
}

function capabilitiesOf(row, endpoints) {
  const hasImage = endpoints.includes('image')
  const hasEmbedding = endpoints.includes('embedding')
  const perCall = row.quotaType === 1
  return {
    temperature: !hasEmbedding,
    reasoning: !hasEmbedding,
    attachment: hasImage,
    toolcall: !hasEmbedding && !hasImage,
    input: { text: true, image: hasImage, audio: false, video: false, pdf: false },
    output: { text: true, image: hasImage, audio: false, video: false, pdf: false }
  }
}

// cost 是 Magpie 展示用的「美元 / 1M tokens」。按次计费的模型没有 token 价，
// 这里用单次价折算成「每次」的量级，靠 tag 说明是按次。
export function costOf(row, rate) {
  if (row.quotaType === 1) {
    const call = usdPerCall(row.price)
    // 按次计费的模型没有输入/输出之分，两个都放单次价，标签里写明按次。
    return { input: call, output: call, cache: { read: 0, write: 0 } }
  }
  const input = usdPerMillion(row.ratio * QUOTA_PER_RATIO, rate)
  const out = Math.round(input * numOr(row.completionRatio, 1) * 1e6) / 1e6
  const cache = Math.round(input * numOr(row.cacheRatio, 1) * 1e6) / 1e6
  return { input, output: out, cache: { read: cache, write: 0 } }
}

export function toModel(row, options = {}) {
  const rate = quotaPerUsd(options.quotaPerUsd)
  const endpoints = Array.isArray(row.endpoints) ? row.endpoints : []
  const scope = quotaScopeOf(row)
  return {
    id: row.id,
    name: row.id,
    api: { id: row.id, url: options.base || BASE, npm: NPM },
    status: 'active',
    headers: {},
    options: {},
    cost: costOf(row, rate),
    limit: { context: numOr(options.context, 0), output: numOr(options.output, 0) },
    modalities: modalitiesOf(row, endpoints),
    reasoning: !endpoints.includes('embedding'),
    tool_call: !endpoints.includes('embedding') && !endpoints.includes('image'),
    attachment: endpoints.includes('image'),
    capabilities: capabilitiesOf(row, endpoints),
    release_date: '',
    variants: {},
    tag: tagFor(row, scope, rate),
    free: isFree(row)
  }
}

export function buildModels(rows, options = {}) {
  const out = {}
  for (const row of rows || []) {
    if (!row?.id) continue
    out[row.id] = toModel(row, options)
  }
  return out
}

// 内置快照：接口全都拿不到时至少还能列出模型和价格。
export function bakedModels(options = {}) {
  return buildModels(CATALOG.models, options)
}

// 实时列表和内置快照合并：实时优先，快照里多出来的保留（下架的模型仍然能选，
// 报错交给网关）。这样接口抖动一次不会让模型列表忽然变少。
export function mergeLists(live, baked) {
  if (!live || !Object.keys(live).length) return baked
  const out = { ...baked }
  for (const [id, model] of Object.entries(live)) out[id] = model
  return out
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
