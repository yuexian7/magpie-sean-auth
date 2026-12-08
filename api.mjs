// Sean AI（肖恩AI，go.toter.me）的接口层。
//
// 站点是两层：
//   · go.toter.me        —— 前端 + 同源 /api/* 代理，管账号、额度、签到、套餐
//   · speed.toter.me     —— 真正的 new-api 网关，/v1 走 sk-… 密钥对话
//
// 所以「账号登录」拿到的是两样东西：一个会话 Cookie（读额度、签到用）和一把
// sk-… 密钥（对话用）。「API Key 登录」只有后一半。

export const ORIGIN = 'https://go.toter.me'
export const API = ORIGIN + '/api'
export const BASE = 'https://speed.toter.me/v1'
export const BACKUP_BASE = 'https://api-119.supxh.xin/v1'
export const SITE = ORIGIN
export const SHOP = 'https://vip.toter.me/'
export const DASHBOARD = ORIGIN + '/dashboard'
export const SIGN_IN_PAGE = ORIGIN + '/login'
export const REGISTER_PAGE = ORIGIN + '/register'
export const INVITE_CODE = 'KWRCW6'
export const DOCS = 'https://docs.newapi.pro'

// 站点自己写的换算：0.1 美元 = 400 额度，也就是 4000 额度 = 1 美元。
export const DEFAULT_QUOTA_PER_USD = 4000

// new-api 的 quota_per_unit 也是 500000，但站点按「额度」而不是美元展示，
// 这里统一换算成额度再折美元，跟网页上的数字对得上。
export const DEFAULT_QUOTA_PER_UNIT = 500000

// 站点用的分组键。default 是「固定额度/签到额度」能走的组，B 是「开卡套餐」
// 的组，不限并发是免费额度那组。这几个名字是网关自己给的，别改。
export const GROUPS = [
  { key: 'default', label: '固定额度', hint: '签到额度与固定额度都能用' },
  { key: 'B', label: '套餐', hint: '周卡/月卡/季卡/单模型卡覆盖' },
  { key: '不限并发', label: '免费', hint: '不扣额度的免费通道' },
  { key: 'image', label: '图像', hint: '支持图片输入或生成' },
  { key: 'group', label: '活动', hint: '活动限时开放' },
  { key: 'gbf', label: '备用', hint: '备用通道' }
]

export const CAP = {
  default: 'default',
  card: 'B',
  free: '不限并发'
}


const TIMEOUT = 20000

export class SeanError extends Error {
  constructor(status, body, fallback) {
    const info = readSeanError(status, body)
    super(info.message || fallback || '请求失败')
    this.name = 'SeanError'
    this.status = status
    this.code = info.code
    this.type = info.type
    this.body = body
  }
}

function asText(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  return String(value)
}

// new-api 的错误信封是 { error: { message, type: 'new_api_error', code } }，
// 前端自己的错误是 { success: false, message }。两种都认。
export function readSeanError(status, body) {
  const out = { status, code: '', type: '', message: '' }
  if (!body || typeof body !== 'object') {
    out.message = asText(body).slice(0, 400)
    return out
  }
  const err = body.error
  if (err && typeof err === 'object') {
    out.message = asText(err.message || err.msg || err.detail)
    out.type = asText(err.type) || 'new_api_error'
    out.code = asText(err.code ?? err.status ?? '')
  } else if (typeof err === 'string') {
    out.message = err
    out.type = 'new_api_error'
  }
  if (!out.message) out.message = asText(body.message || body.msg || body.detail)
  if (!out.type) out.type = asText(body.type || '')
  if (!out.code) out.code = asText(body.code ?? '')
  return out
}

// 站点/网关的英文原话 → 中文。命中不了的保留原文，不做臆测。
const REASONS = [
  [/invalid token|无效的令牌|令牌无效/i, '密钥无效或已失效，请重新登录或在控制台复制密钥'],
  [/administrative access temporarily restricted/i, '站点暂时关闭了这个接口，请到官网操作'],
  [/额度不足|insufficient quota|quota insufficient|quota is not enough/i, '额度不够了：先在官网签到，或买周卡/月卡'],
  [/no permission|无权|permission denied|forbidden/i, '账号没有调用这个模型的权限（套餐或分组不匹配）'],
  [/用户名或密码错误|incorrect username or password|wrong password/i, '用户名或密码不对'],
  [/未登录|请先登录|not logged in|unauthorized/i, '登录已过期，请重新登录'],
  [/今天已经签到|已签到|already (signed|checked)/i, '今天已经签到过了'],
  [/model not found|模型不存在|unknown model|无可用渠道/i, '这个模型当前没有可用渠道'],
  [/rate limit|too many requests|请求过于频繁/i, '请求太频繁，稍等一下再试'],
  [/邀请码|invite code/i, '邀请码无效或已用满'],
  [/email/i, '邮箱相关校验没过（可留空，或用官网注册）'],
  [/timeout|timed out|超时/i, '请求超时，稍后再试'],
  [/network|fetch failed|ENOTFOUND|ECONNREFUSED/i, '连不上站点，检查网络或代理']
]

export function reasonFor(text) {
  const s = asText(text)
  if (!s) return ''
  for (const [re, zh] of REASONS) if (re.test(s)) return zh
  return ''
}

export function explain(error, style = 'explain') {
  const status = Number(error?.status) || 0
  const raw = asText(error?.message || error?.err?.message || error)
  if (style === 'raw') return raw || '请求失败'
  const zh = reasonFor(error?.code) || reasonFor(error?.type) || reasonFor(raw)
  if (zh) return status ? zh + '（HTTP ' + status + '）' : zh
  const head = status ? 'HTTP ' + status + '：' : ''
  return head + (raw || '请求失败')
}

export function isSignInError(error) {
  if (error?.signIn === 'expired') return true
  const status = Number(error?.status)
  if (status === 401) return true
  const text = asText(error?.message || '')
  return /invalid token|未登录|请先登录|登录已过期|unauthorized/i.test(text)
}

async function readJson(response) {
  const text = await response.text().catch(() => '')
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function setCookieLines(headers) {
  const read =
    typeof headers?.getSetCookie === 'function'
      ? headers.getSetCookie()
      : typeof headers?.raw === 'function'
        ? headers.raw()['set-cookie'] || []
        : []
  return read || []
}

// 一小时是续期检查周期，不是假定站点会话寿命；更短的服务端 Cookie 到期优先。
export const SESSION_CHECK_MS = 60 * 60 * 1000
export const SESSION_REFRESH_LEAD = 5 * 60 * 1000
export function sessionExpires(lines = [], now = Date.now()) {
  let expires = now + SESSION_CHECK_MS
  for (const line of lines) {
    const maxAge = /;\s*max-age=(-?\d+)/i.exec(line)
    const date = /;\s*expires=([^;]+)/i.exec(line)
    const end = maxAge ? now + Number(maxAge[1]) * 1000 : date ? Date.parse(date[1]) : NaN
    if (Number.isFinite(end) && end > now) expires = Math.min(expires, end)
  }
  return expires
}

function baseOf(base) {
  const raw = asText(base || BASE).replace(/\/+$/, '')
  return raw || BASE
}

// ---------------------------------------------------------------- 账号会话

function cookieHeader(cookie) {
  if (!cookie) return ''
  if (Array.isArray(cookie)) return cookie.join('; ')
  return String(cookie)
}

async function sessionCall(path, { method = 'GET', body, cookie, fetch: send = fetch, signal, query } = {}) {
  const url = new URL(API + path)
  if (query) for (const [k, v] of Object.entries(query)) if (v != null) url.searchParams.set(k, String(v))
  const headers = new Headers({ accept: 'application/json' })
  if (body !== undefined) headers.set('content-type', 'application/json')
  const jar = cookieHeader(cookie)
  if (jar) headers.set('cookie', jar)
  const timeout = AbortSignal.timeout(TIMEOUT)
  let response
  try {
    response = await send(url.toString(), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      ...(signal ? { signal: AbortSignal.any([signal, timeout]) } : { signal: timeout })
    })
  } catch (error) {
    throw Object.assign(new Error(reasonFor(error?.message) || '连不上 go.toter.me'), { status: 0, code: 'network_error' })
  }
  const json = await readJson(response)
  if (!response.ok) throw new SeanError(response.status, json, 'go.toter.me 返回 ' + response.status)
  const lines = setCookieLines(response.headers)
  const cookies = lines.map((line) => String(line).split(';')[0].trim()).filter((pair) => pair && !/^=/.test(pair))
  return { json, response, cookies, expires: sessionExpires(lines) }
}

export function mergeCookies(...lists) {
  const jar = new Map()
  for (const list of lists) {
    for (const pair of Array.isArray(list) ? list : cookieHeader(list).split(';')) {
      const [name, ...rest] = String(pair).trim().split('=')
      if (!name) continue
      jar.set(name, rest.join('='))
    }
  }
  return [...jar].map(([k, v]) => k + '=' + v).join('; ')
}

export async function login(username, password, options = {}) {
  // remember 让站点把这次登录记成「可信设备」，会话在浏览器关掉之后依然有效。
  // 站点的登录页自己就带这个参数（界面上叫「记住我 / 自动登录」），
  // 不传的话拿到的是只在当前浏览器会话里有效的短票，插件第二天就签不了到了。
  const { json, cookies, response, expires } = await sessionCall('/auth/login', {
    method: 'POST',
    body: { username, password, remember: true, rememberMe: true, autoLogin: true },
    query: options.totp ? { totp: options.totp } : undefined,
    fetch: options.fetch,
    signal: options.signal
  })
  const body = unwrap(json)
  if (!body) throw Object.assign(new Error(reasonFor(json?.message) || '登录失败'), { status: response.status })
  return { user: body, cookie: mergeCookies(cookies), expires }
}

// 使用站点发给可信设备的 Cookie 换会话，不读取浏览器密码或其他配置。
export async function continueRememberedLogin(cookie, options = {}) {
  const status = await sessionCall('/auth/remembered-login', { cookie, ...options })
  const data = unwrap(status.json)
  if (data?.available !== true || data.paused === true) throw new Error('站点未提供可用的可信设备续期')
  const remembered = mergeCookies(cookie, status.cookies)
  const result = await sessionCall('/auth/remembered-login/continue', { ...options, cookie: remembered, method: 'POST', body: {} })
  if (result.json?.success !== true) throw new Error('可信设备续期未成功')
  const renewed = mergeCookies(remembered, result.cookies)
  const user = await getMe(renewed, options)
  return { cookie: renewed, user, expires: result.expires }
}

export async function register(input, options = {}) {
  const { json, cookies } = await sessionCall('/auth/register', {
    method: 'POST',
    body: {
      username: input.username,
      password: input.password,
      email: input.email || '',
      emailCode: input.emailCode || '',
      inviteCode: input.inviteCode || '',
      ...(input.from ? { from: input.from } : {})
    },
    fetch: options.fetch,
    signal: options.signal
  })
  const body = unwrap(json)
  if (!body) throw Object.assign(new Error(reasonFor(json?.message) || '注册失败'), {})
  return { user: body, cookie: mergeCookies(cookies) }
}

// 站点的信封只有两种：{success:true,data} 和裸对象。数据可能在 data 里，
// 也可能 data 里还有一层 user。
function unwrap(json) {
  if (!json || typeof json !== 'object') return null
  if (json.success === false) return null
  const data = json.data && typeof json.data === 'object' ? json.data : json
  if (data.user && typeof data.user === 'object') return { ...data.user, ...data, user: data.user }
  return data
}

export async function getMe(cookie, options = {}) {
  const { json } = await sessionCall('/auth/me', { cookie, fetch: options.fetch, signal: options.signal })
  const body = unwrap(json)
  if (!body || (body.id == null && body.username == null && body.name == null)) {
    throw Object.assign(new Error('登录已过期'), { status: 401, signIn: 'expired' })
  }
  return body
}

export async function signIn(cookie, options = {}) {
  const { json } = await sessionCall('/user/signin', { method: 'POST', cookie, fetch: options.fetch, signal: options.signal })
  const data = json?.data && typeof json.data === 'object' ? json.data : null
  return { ok: json?.success !== false, message: asText(json?.message), data, raw: json }
}

export async function syncQuota(cookie, options = {}) {
  const { json } = await sessionCall('/user/quota/sync', { query: { force: 1 }, cookie, fetch: options.fetch, signal: options.signal })
  return unwrap(json)
}

// 本月中断、超时与上游审查拦截的额度自动领回。
// 站点前端两个接口：GET 查有没有可领回的，POST 领掉。
export async function getCompensation(cookie, options = {}) {
  const { json } = await sessionCall('/interruption-compensation', { cookie, fetch: options.fetch, signal: options.signal })
  const data = json?.data && typeof json.data === 'object' ? json.data : json
  return { ok: json?.success !== false, message: asText(json?.message), data, raw: json }
}

export async function claimCompensation(cookie, options = {}) {
  const { json } = await sessionCall('/interruption-compensation', {
    method: 'POST',
    cookie,
    fetch: options.fetch,
    signal: options.signal
  })
  const data = json?.data && typeof json.data === 'object' ? json.data : json
  return { ok: json?.success !== false, message: asText(json?.message), data, raw: json }
}

// 从补偿响应里读出「有没有可领的」「领回多少额度」。
// 站点没公开字段名，所以按常见的几种都认一遍，认不出来就当没有。
export function compensationAmount(payload) {
  const src = payload?.data && typeof payload.data === 'object' ? payload.data : payload
  if (!src || typeof src !== 'object') return 0
  for (const key of ['amount', 'quota', 'compensation', 'claimable', 'claimableQuota', 'pendingQuota', 'totalQuota', 'total']) {
    const n = numOr(src[key])
    if (n > 0) return n
  }
  return 0
}

export function hasCompensation(payload) {
  const src = payload?.data && typeof payload.data === 'object' ? payload.data : payload
  if (!src || typeof src !== 'object') return false
  if (src.available === true || src.claimable === true || src.hasCompensation === true) return true
  return compensationAmount(src) > 0
}

export async function getUsageValue(cookie, options = {}) {
  const { json } = await sessionCall('/user/usage-value', { cookie, fetch: options.fetch, signal: options.signal })
  return unwrap(json)
}

export async function getLogs(cookie, { limit = 50, fresh = false } = {}, options = {}) {
  const { json } = await sessionCall('/models/logs', {
    query: { limit, ...(fresh ? { fresh: 1 } : {}) },
    cookie,
    fetch: options.fetch,
    signal: options.signal
  })
  const data = unwrap(json)
  return Array.isArray(data) ? data : data?.logs || []
}

export async function getProducts(options = {}) {
  const { json } = await sessionCall('/shop/products', { fetch: options.fetch, signal: options.signal })
  const data = unwrap(json)
  return Array.isArray(data) ? data : data?.products || []
}

export async function getSiteConfig(options = {}) {
  const { json } = await sessionCall('/site-config', { fetch: options.fetch, signal: options.signal })
  return unwrap(json) || {}
}

// ---------------------------------------------------------------- 模型与价格

// new-api 的公开价格表：不需要登录，也不消耗任何额度。
//   model_ratio → 输入每 1K token 的「额度」= ratio × 8
//   model_price → 按次计费时每次的美元价，× 4000 就是额度
//   quota_type  → 1 = 按次，0 = 按 token
export const QUOTA_PER_RATIO = 8

// 只透传供应商自己给出的能力字段，供 capabilities.mjs 判定输入模态。
// 不根据 model_name / vendor_id 推测能力——供应商没标就不开。
function capabilityFieldsOf(row) {
  const out = {}
  for (const key of [
    'output',
    'output_types',
    'output_modalities',
    'outputModalities',
    'outputs',
    'input',
    'input_types',
    'input_modalities',
    'inputModalities',
    'inputs',
    'modalities',
    'capabilities',
    'image_input',
    'imageInput',
    'supports_image',
    'supportsImage',
    'vision',
    'attachment',
    'type'
  ]) {
    if (row[key] !== undefined) out[key] = row[key]
  }
  return out
}

export async function listPricing(base, options = {}) {
  const send = options.fetch || fetch
  const url = baseOf(base).replace(/\/v1$/, '') + '/api/pricing'
  const timeout = AbortSignal.timeout(TIMEOUT)
  const response = await send(url, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    ...(options.signal ? { signal: AbortSignal.any([options.signal, timeout]) } : { signal: timeout })
  })
  const json = await readJson(response)
  if (!response.ok) throw new SeanError(response.status, json, '价格表读取失败')
  const rows = Array.isArray(json) ? json : json?.data
  if (!Array.isArray(rows)) throw new Error('价格表格式不认识')
  return rows
    .filter((row) => row && typeof row.model_name === 'string' && row.model_name)
    .map((row) => ({
      id: row.model_name,
      quotaType: Number(row.quota_type) === 1 ? 1 : 0,
      ratio: numOr(row.model_ratio),
      price: numOr(row.model_price),
      completionRatio: numOr(row.completion_ratio, 1) || 1,
      cacheRatio: numOr(row.cache_ratio),
      groups: Array.isArray(row.enable_groups) ? row.enable_groups.map(String) : [],
      endpoints: Array.isArray(row.supported_endpoint_types) ? row.supported_endpoint_types.map(String) : [],
      ...capabilityFieldsOf(row)
    }))
}

// 前端的价格表是同一份数据的另一种说法，网关不通时用它兜底。
export async function listFrontPricing(options = {}) {
  const send = options.fetch || fetch
  const timeout = AbortSignal.timeout(TIMEOUT)
  const response = await send(API + '/models/pricing', {
    headers: { accept: 'application/json' },
    redirect: 'error',
    ...(options.signal ? { signal: AbortSignal.any([options.signal, timeout]) } : { signal: timeout })
  })
  const json = await readJson(response)
  if (!response.ok) throw new SeanError(response.status, json, '价格表读取失败')
  const rows = unwrap(json)?.models
  if (!Array.isArray(rows)) throw new Error('价格表格式不认识')
  return rows
    .filter((row) => row && typeof row.name === 'string' && row.name)
    .map((row) => {
      const perCall = row.priceType === 'call'
      const value = numOr(row.priceValue)
      return {
        id: row.name,
        quotaType: perCall ? 1 : 0,
        // 前端给的是「额度」，换回 new-api 的 ratio：额度 / 8
        ratio: perCall ? 0 : value / QUOTA_PER_RATIO,
        price: perCall ? value / DEFAULT_QUOTA_PER_USD : 0,
        completionRatio: 1,
        cacheRatio: 0,
        groups: Array.isArray(row.groups) ? row.groups.map(String) : [],
        endpoints: [],
        ...capabilityFieldsOf(row)
      }
    })
}

// ---------------------------------------------------------------- 密钥侧用量

// new-api 还给密钥开了 OpenAI 的账单接口：账号总额度按美元算。
export async function keyBilling(key, base, options = {}) {
  const send = options.fetch || fetch
  const root = baseOf(base)
  const timeout = AbortSignal.timeout(TIMEOUT)
  const get = async (path, query) => {
    const url = new URL(root + path)
    if (query) for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v))
    const response = await send(url.toString(), {
      headers: { accept: 'application/json', authorization: 'Bearer ' + key },
      redirect: 'error',
      ...(options.signal ? { signal: AbortSignal.any([options.signal, timeout]) } : { signal: timeout })
    })
    const json = await readJson(response)
    if (!response.ok) throw new SeanError(response.status, json, '账单接口返回 ' + response.status)
    return json || {}
  }
  const sub = await get('/dashboard/billing/subscription')
  const now = new Date()
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10)
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
  let usage = null
  try {
    usage = await get('/dashboard/billing/usage', { start_date: start, end_date: end })
  } catch {
    usage = null
  }
  return {
    limitUsd: numOr(sub.hard_limit_usd, 0) || null,
    softUsd: numOr(sub.soft_limit_usd, 0) || null,
    systemUsd: numOr(sub.system_hard_limit_usd, 0) || null,
    usedUsd: usage ? numOr(usage.total_usage) / 100 : null,
    start,
    end
  }
}

export async function keyModels(key, base, options = {}) {
  const send = options.fetch || fetch
  const timeout = AbortSignal.timeout(TIMEOUT)
  const response = await send(baseOf(base) + '/models', {
    headers: { accept: 'application/json', authorization: 'Bearer ' + key },
    redirect: 'error',
    ...(options.signal ? { signal: AbortSignal.any([options.signal, timeout]) } : { signal: timeout })
  })
  const json = await readJson(response)
  if (!response.ok) throw new SeanError(response.status, json, '模型列表返回 ' + response.status)
  return Array.isArray(json?.data) ? json.data.map((m) => String(m?.id || '')).filter(Boolean) : []
}

// ---------------------------------------------------------------- 小工具

export function numOr(value, fallback = 0) {
  // null / undefined / '' 在 Number() 眼里是 0，但在这里意思是「没有这个值」，
  // 得走回落，不然「没签到过」会被当成「签到额度 0」。
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

export function quotaPerUsd(rate) {
  const n = numOr(rate, 0)
  return n > 0 ? n : DEFAULT_QUOTA_PER_USD
}

// 额度 → 美元。0.1 USD = 400 额度。
export function usdOfQuota(quota, rate) {
  const q = numOr(quota)
  if (!q) return 0
  return q / quotaPerUsd(rate)
}

export function money(usd) {
  const n = numOr(usd)
  const digits = n > 0 && n < 0.1 ? 4 : 2
  // toFixed 走的是「四舍六入五成双」的二进制近似，1.075 会变成 1.07；
  // 先按十进制进位再格式化，看到的数字才跟账本一致。
  const scale = Math.pow(10, digits)
  const rounded = Math.round((n + Number.EPSILON) * scale) / scale
  return '$' + rounded.toFixed(digits)
}

export function fmt(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return String(n ?? '')
  return v.toLocaleString('en-US')
}

// 站点的「今天」按北京时间翻页。
export function nextSiteDayReset(now = Date.now()) {
  const ms = 86400000
  const shifted = now + 8 * 3600000
  const startOfDay = Math.floor(shifted / ms) * ms
  return startOfDay + ms - 8 * 3600000
}

// 不传就用默认邀请码；显式传空串表示「这次不要邀请码」，给普通注册页。
export function registerUrl(inviteCode) {
  const code = asText(inviteCode === undefined ? INVITE_CODE : inviteCode).trim()
  return code ? REGISTER_PAGE + '?code=' + encodeURIComponent(code) : REGISTER_PAGE
}
