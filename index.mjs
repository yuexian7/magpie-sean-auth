// Sean AI（肖恩AI，go.toter.me）Magpie / OpenCode 订阅插件。
//
// 三种登录方式：
//   1. 账号 + 密码      —— 插件直接换会话 Cookie（功能最全：额度、签到、模型）
//   2. 浏览器登录        —— 插件用一个自己的 Chrome 配置目录打开登录页，取 Cookie
//   3. API Key          —— 控制台复制的 sk-… 密钥，只能对话，读不到额度也签不了到
//
// 额度模型是两段式（这是这个站最要紧的一点）：
//   · 今日签到额度 —— 每天签一次，只当天有效，次日清零
//   · 固定额度     —— 长期保留，签到额度先用完才动它
//   · 开卡期间     —— 周卡/月卡/季卡/单模型无限卡生效时，额度不消耗，显示 ∞
import {
  BASE,
  DEFAULT_QUOTA_PER_USD,
  DASHBOARD,
  GROUPS,
  INVITE_CODE,
  ORIGIN,
  REGISTER_PAGE,
  SeanError,
  explain,
  fmt,
  getMe,
  getProducts,
  getUsageValue,
  isSignInError,
  keyBilling,
  keyModels,
  listFrontPricing,
  listPricing,
  login,
  mergeCookies,
  money,
  nextSiteDayReset,
  numOr,
  quotaPerUsd,
  register,
  registerUrl,
  signIn as siteSignIn,
  usdOfQuota
} from './api.mjs'
import { NPM, bakedModels, buildModels, mergeLists, quotaScopeOf, toModel } from './models.mjs'
import { CATALOG } from './catalog.mjs'
import * as browserDefault from './browser.mjs'

export const PROVIDER_ID = 'sean'
export const PROVIDER_NAME = 'Sean AI'

const DEFAULTS = {
  referral: true,
  error_style: 'explain',
  quota_per_usd: DEFAULT_QUOTA_PER_USD,
  live_pricing: true
}

// 卡种表：cardType → 人话 + 覆盖哪些模型。这张表是站点的 cardType 目录
// （前端 4f45297a18292352.js 里的那张），只留展示要用的字段。
export const CARDS = {
  allweek: { name: '全模型无限周卡', days: 7, kind: 'unlimited', models: '全模型' },
  allmonth: { name: '全模型无限月卡', days: 30, kind: 'unlimited', models: '全模型' },
  allquarter: { name: '全模型无限季卡', days: 90, kind: 'unlimited', models: '全模型' },
  deepseekyueka: { name: 'DeepSeek 无限月卡', days: 30, kind: 'unlimited', models: 'DeepSeek 全系' },
  geminiquanxi: { name: 'Gemini 无限月卡', days: 30, kind: 'unlimited', models: 'Gemini 全系' },
  'kimi-30d': { name: 'Kimi 无限月卡', days: 30, kind: 'unlimited', models: 'Kimi 全系' },
  'glm-30d': { name: 'GLM 无限月卡', days: 30, kind: 'unlimited', models: 'GLM 全系' },
  'grok-4.5': { name: 'Grok 4.5 月卡', days: 30, kind: 'unlimited', models: 'Grok 4.5' },
  'xiaoen-go-30d': { name: 'GO 计划月卡', days: 30, kind: 'unlimited', models: 'xiaoen-go 自动路由' },
  'daily300-3': { name: '3 天每日 300 次体验卡', days: 3, kind: 'daily_calls', calls: 300, models: '全模型' },
  'daily300-7': { name: '7 天每日 300 次周卡', days: 7, kind: 'daily_calls', calls: 300, models: '全模型' },
  'daily300-30': { name: '30 天每日 300 次月卡', days: 30, kind: 'daily_calls', calls: 300, models: '全模型' },
  'daily300-90': { name: '90 天每日 300 次季卡', days: 90, kind: 'daily_calls', calls: 300, models: '全模型' },
  'calls200-7': { name: '7 天 200 次周卡', days: 7, kind: 'total_calls', calls: 200, models: '全模型' }
}

export function cardOf(cardType) {
  const key = String(cardType || '').trim().toLowerCase()
  return CARDS[key] ? { cardType: key, ...CARDS[key] } : null
}

// ---------------------------------------------------------------- 选项

function readOptions(input, options) {
  const merged = { ...DEFAULTS }
  const put = (src) => {
    if (!src || typeof src !== 'object') return
    if (typeof src.referral === 'boolean') merged.referral = src.referral
    if (src.error_style === 'raw' || src.error_style === 'explain') merged.error_style = src.error_style
    const rate = Number(src.quota_per_usd)
    if (Number.isFinite(rate) && rate > 0) merged.quota_per_usd = rate
    if (typeof src.live_pricing === 'boolean') merged.live_pricing = src.live_pricing
  }
  put(options)
  if (input?.magpie?.options && typeof input.magpie.options === 'object') put(input.magpie.options)
  merged.referralFallback = merged.referral
  return merged
}

// 邀请开关每次现问：magpie 的选项要等 auth 描述注册完才读得到。
function makeReferralReader(input, fallback) {
  return function referralOn() {
    const magpie = input?.magpie
    if (!magpie) return fallback
    try {
      if (typeof magpie.options === 'function') {
        const map = magpie.options(PROVIDER_ID)
        if (map && typeof map.referral === 'boolean') return map.referral
      }
      if (typeof magpie.option === 'function') {
        const on = magpie.option(PROVIDER_ID, 'referral')
        if (on === true) return true
      }
    } catch {
      /* 读不到就用默认值 */
    }
    return fallback
  }
}

function cookieOf(auth) {
  if (!auth) return ''
  return String(auth.access || auth.cookie || '')
}

function apiKeyOf(auth) {
  if (!auth) return ''
  if (auth.type === 'api') return String(auth.key || '')
  // 账号登录时密钥是登录响应里顺带给的，存在 metadata 里
  return String(auth.apiKey || auth.metadata?.apiKey || auth.key || '')
}

// 账号登录才有会话；只有 sk-… 密钥那种读不到额度、也签不了到。
function isKeyAccount(auth) {
  return !cookieOf(auth) && !!apiKeyOf(auth)
}

// ---------------------------------------------------------------- 配置

function configHook(cfg, shared) {
  if (!cfg || typeof cfg !== 'object') return
  cfg.provider ??= {}
  cfg.provider[PROVIDER_ID] ??= {
    name: PROVIDER_NAME,
    npm: NPM,
    api: BASE,
    models: shared.baked()
  }
}

async function modelsHook(provider, ctx, shared) {
  void provider
  void ctx
  const live = await shared.liveModels()
  return mergeLists(live, shared.baked())
}

// ---------------------------------------------------------------- 用量

// 站点自己算好的账在这里：accountEntitlement 说明现在有没有卡、卡的覆盖范围，
// fixedQuota / dailyQuota 说明还剩多少额度。
export function entitlementOf(user) {
  const ent = user?.accountEntitlement
  if (!ent || typeof ent !== 'object') return null
  const mode = String(ent.mode || 'base')
  if (mode === 'base') return null
  const card = cardOf(ent.cardType)
  return {
    mode,
    cardType: String(ent.cardType || ''),
    cardName: String(ent.cardName || card?.name || ''),
    endsAt: ent.endsAt || null,
    queuedCount: numOr(ent.queuedCount),
    fixedQuota: numOr(ent.fixedQuota),
    dailyRemaining: ent.dailyRemaining === null || ent.dailyRemaining === undefined ? null : numOr(ent.dailyRemaining),
    totalRemaining: ent.totalRemaining === null || ent.totalRemaining === undefined ? null : numOr(ent.totalRemaining),
    card
  }
}

// 有卡就算「不限额度」，这是 ∞ 的唯一依据。
export function isUnlimited(user) {
  const ent = entitlementOf(user)
  if (!ent) return false
  if (ent.mode === 'unlimited') return true
  return ent.card?.kind === 'unlimited'
}

function daysLeft(endsAt, now = Date.now()) {
  if (!endsAt) return null
  const end = Date.parse(String(endsAt))
  if (!Number.isFinite(end)) return null
  return Math.max(0, Math.ceil((end - now) / 86400000))
}

function dateOnly(value) {
  if (!value) return ''
  const t = Date.parse(String(value))
  if (!Number.isFinite(t)) return String(value).slice(0, 10)
  return new Date(t).toISOString().slice(0, 10)
}

/**
 * 把账号数据变成用量卡。核心是三行：
 *   1. 现在用的额度（有卡就是 ∞）
 *   2. 今日签到额度（当天有效）
 *   3. 固定额度（长期保留）
 * 后面再跟套餐详情、各档额度能用的模型范围。
 */
export function buildUsage({ user, usageValue, products, style, quotaPerUsd: rate, now = Date.now() }) {
  void style
  const windows = []
  const ent = entitlementOf(user)
  const unlimited = isUnlimited(user)
  const perUsd = quotaPerUsd(rate)
  const resetsAt = new Date(nextSiteDayReset(now)).toISOString()

  const dailyQuota = numOr(user?.dailyQuota)
  const permanentQuota = numOr(user?.permanentQuota)
  const totalQuota = numOr(user?.quota)
  const signed = user?.hasSignedInToday === true
  const vip = user?.isVip === true && (!user?.vipExpiresAt || Date.parse(String(user.vipExpiresAt)) > now)

  // 1. 主额度：有卡 → ∞，没卡 → 固定额度 + 今日额度
  if (unlimited) {
    const left = daysLeft(ent?.endsAt, now)
    const label = ent?.cardName || ent?.card?.name || '无限套餐'
    const tail = left === null ? '' : ' · 还剩 ' + left + ' 天'
    windows.push({
      name: '当前额度（' + label + '）',
      unlimited: true,
      display: '∞ 不限额度' + tail,
      ...(ent?.endsAt ? { runsOutAt: String(ent.endsAt) } : {}),
      balance: 'unlimited',
      aside: false,
      models: ent?.card?.models && ent.card.models !== '全模型' ? [ent.card.models] : undefined
    })
  } else {
    const spare = permanentQuota + dailyQuota
    // 站点只给「还剩多少」，没有「一共多少 / 已用多少」。这种余额用 balance 表达，
    // 不要拿 amount/limit 硬凑——那会被算成「已用 100%」。
    windows.push({
      name: '当前额度',
      balance: spare,
      unit: '额度',
      display: fmt(spare) + ' 额度 · ' + money(usdOfQuota(spare, perUsd)),
      resetsAt,
      aside: false
    })
  }

  // 2. 今日签到额度：只当天有效。开卡期间额度不消耗，所以这两段都降为附带信息，
  //    免得让人以为「今天的额度正在被扣」。
  const note = unlimited ? ' · 开卡期间不消耗' : ''
  if (dailyQuota > 0) {
    windows.push({
      name: '今日签到额度',
      balance: dailyQuota,
      unit: '额度',
      resetsAt,
      span: 86400,
      aside: unlimited,
      display: fmt(dailyQuota) + ' 额度 · ' + money(usdOfQuota(dailyQuota, perUsd)) + ' · 今日有效' + note
    })
  } else if (signed) {
    windows.push({ name: '今日签到额度', display: '已签到，今天的签到额度已用完', resetsAt, span: 86400 })
  } else {
    windows.push({
      name: '今日签到额度',
      display: '今天还没签到' + (vip ? '（VIP 可得 5 倍额度）' : ''),
      resetsAt,
      span: 86400
    })
  }

  // 3. 固定额度：长期保留，开卡期间不消耗
  windows.push({
    name: '固定额度',
    balance: permanentQuota,
    unit: '额度',
    aside: unlimited,
    display: fmt(permanentQuota) + ' 额度 · ' + money(usdOfQuota(permanentQuota, perUsd)) + note
  })

  // 4. 套餐详情（有卡才显示）
  if (ent) {
    const bits = []
    if (ent.cardType) bits.push(ent.cardName || ent.card?.name || ent.cardType)
    if (ent.endsAt) bits.push('至 ' + dateOnly(ent.endsAt))
    if (ent.card?.models) bits.push(ent.card.models)
    // 按次数计的卡：把今天还剩多少次说清楚
    if (ent.mode === 'daily_calls' && ent.dailyRemaining !== null) {
      bits.push('今日还剩 ' + fmt(ent.dailyRemaining) + ' 次')
    } else if (ent.mode === 'total_calls' && ent.totalRemaining !== null) {
      bits.push('还剩 ' + fmt(ent.totalRemaining) + ' 次')
    }
    if (ent.queuedCount > 0) bits.push('待生效 ' + ent.queuedCount + ' 张')
    windows.push({ name: '当前套餐', display: bits.join(' · ') || ent.mode, aside: true })
  } else if (vip) {
    windows.push({
      name: 'VIP 权益',
      display: '签到可得 5 倍额度' + (user?.vipExpiresAt ? ' · 至 ' + dateOnly(user.vipExpiresAt) : ''),
      aside: true
    })
  }

  // 5. 能买什么（顺手把「哪种额度能跑哪些模型」说清楚）
  const buys = (products || []).filter((p) => p && p.productId && !p.soldOut)
  if (buys.length) {
    const week = buys.find((p) => String(p.productId).includes('week'))
    const month = buys.find((p) => String(p.productId).includes('month') && String(p.category) === 'all-model')
    const names = [week?.name, month?.name].filter(Boolean)
    windows.push({
      name: '开通不限额度',
      display: (names.length ? names.join(' / ') : buys.length + ' 种套餐') + ' · 开卡后额度不消耗',
      aside: true
    })
  }

  // 6. 这个月用出多少（站点自己的估算器，读不到就不显示）
  const valueCny = numOr(usageValue?.valueCny)
  if (valueCny > 0) {
    const multiple = numOr(usageValue?.multiple)
    windows.push({
      name: '本期已用出',
      display: '¥' + valueCny.toFixed(2) + (multiple >= 1 ? ' · 相当于卡价 ' + multiple.toFixed(1) + ' 倍' : ''),
      aside: true
    })
  }

  const out = {
    user: user?.username || user?.email || '',
    balance: unlimited ? 'unlimited' : fmt(permanentQuota + dailyQuota) + ' 额度',
    windows
  }
  if (unlimited) out.plan = ent?.cardName || ent?.card?.name || '不限额度套餐'
  else if (ent?.mode === 'daily_calls' || ent?.mode === 'total_calls') out.plan = ent.cardName || '次数套餐'
  else if (permanentQuota + dailyQuota > 0) out.plan = '按量额度'
  else out.plan = '免费额度'

  // new-api 侧的 quota 是另一本账，跟这里的两段式额度口径不同（开卡期间还会
  // 保持不变），两本都摆出来只会互相打脸，所以不进卡片。
  void totalQuota
  return out
}

function usageHook(shared) {
  return async function usage(getAuth) {
    const auth = await getAuth()
    if (!auth) return { error: '未登录 Sean AI', windows: [] }
    if (isKeyAccount(auth)) {
      return {
        error: 'API Key 只能对话，读不到额度。想看额度、签到，请用账号密码或浏览器登录。',
        windows: []
      }
    }
    const cookie = cookieOf(auth)
    if (!cookie) return { error: '未登录 Sean AI', windows: [] }

    let user
    try {
      user = await getMe(cookie, { fetch: shared.fetch })
    } catch (error) {
      if (isSignInError(error)) {
        return { error: explain(error, shared.opts.error_style), signIn: 'expired', windows: [] }
      }
      return { error: explain(error, shared.opts.error_style), windows: [] }
    }

    // 这两样都是锦上添花，拿不到不影响主数据
    let usageValue = null
    try {
      usageValue = await getUsageValue(cookie, { fetch: shared.fetch })
    } catch {
      usageValue = null
    }
    let products = shared.products
    if (!products) {
      try {
        products = await getProducts({ fetch: shared.fetch })
        shared.products = products
      } catch {
        products = []
      }
    }

    return buildUsage({
      user,
      usageValue,
      products,
      style: shared.opts.error_style,
      quotaPerUsd: shared.opts.quota_per_usd
    })
  }
}

// ---------------------------------------------------------------- 签到

function isAlreadySigned(text) {
  return /今天已经签到|已签到|already (signed|checked)|今日已签/i.test(String(text || ''))
}

function checkinHook(shared) {
  return async function checkin(getAuth) {
    const auth = await getAuth()
    if (isKeyAccount(auth)) {
      return {
        outcome: 'ineligible',
        message: 'API Key 登录不能签到（签到要账号会话）。请在 Providers 里改用「账号 + 密码登录」或「浏览器登录」。'
      }
    }
    const cookie = cookieOf(auth)
    if (!cookie) return { outcome: 'failed', message: '未登录 Sean AI' }

    let r
    try {
      r = await siteSignIn(cookie, { fetch: shared.fetch })
    } catch (error) {
      if (isAlreadySigned(error?.message)) return { outcome: 'done', message: '今天已经签到过了' }
      if (isSignInError(error)) {
        throw Object.assign(new Error(explain(error, shared.opts.error_style)), { signIn: 'expired' })
      }
      return { outcome: 'failed', message: explain(error, shared.opts.error_style) }
    }

    // 站点的信封是 {success, message, data:{bonus}}：签到成功的奖励额度在 data.bonus
    const bonus = numOr(r?.data?.bonus)
    const message = String(r?.message || '')
    if (r?.ok === false) {
      if (isAlreadySigned(message)) return { outcome: 'done', message: '今天已经签到过了' }
      return { outcome: 'failed', message: message || '签到失败' }
    }
    if (isAlreadySigned(message) && !bonus) return { outcome: 'done', message: '今天已经签到过了' }
    const notes = []
    if (bonus > 0) notes.push('签到 +' + fmt(bonus) + ' 额度')
    if (message && !/签到成功/.test(message)) notes.push(message)
    if (bonus > 0) return { outcome: 'claimed', credit: bonus, message: notes.join(' · ') }
    return { outcome: 'done', message: notes.join(' · ') || message || '签到完成' }
  }
}

// ---------------------------------------------------------------- 动作

function actionHook(shared) {
  return async function action(getAuth, provider, ctx) {
    void getAuth
    void provider
    if (ctx?.id === 'topup') return { url: DASHBOARD }
    if (ctx?.id === 'register') return { url: shared.referral() ? registerUrl(INVITE_CODE) : REGISTER_PAGE }
    throw new Error('未知操作：' + String(ctx?.id))
  }
}

// ---------------------------------------------------------------- 登录方式

function describeSignIn(user) {
  return user?.username || user?.email || ''
}

function buildMethods(shared) {
  const methods = [
    {
      type: 'oauth',
      label: '账号 + 密码登录（可直接签到）',
      prompts: [
        { type: 'text', key: 'account', message: 'Sean AI 用户名或邮箱', placeholder: 'you@example.com' },
        { type: 'password', key: 'password', message: 'Sean AI 密码' }
      ],
      async authorize(inputs = {}) {
        const account = String(inputs?.account ?? '').trim()
        const password = String(inputs?.password ?? '')
        if (!account || !password) return { type: 'failed', error: '请填写用户名/邮箱和密码' }
        let resp
        try {
          resp = await login(account, password, { fetch: shared.fetch })
        } catch (error) {
          return { type: 'failed', error: explain(error, shared.opts.error_style) }
        }
        const user = resp.user || {}
        if (!resp.cookie) {
          return { type: 'failed', error: '登录成功但没拿到会话，请改用浏览器登录' }
        }
        return {
          type: 'success',
          access: resp.cookie,
          expires: 0,
          accountId: describeSignIn(user) || account,
          metadata: {
            username: user.username || account,
            email: user.email || '',
            apiKey: user.apiKey || '',
            cookie: resp.cookie
          }
        }
      }
    },
    {
      type: 'oauth',
      label: '浏览器登录（自动取会话）',
      // 插件用自己的 Chrome 配置目录打开登录页，你在里面登好，插件取 Cookie，
      // 取完只关自己起的那个窗口，配置目录留着，下次直接是登录状态。
      async authorize(_inputs = {}, { signal } = {}) {
        if (!shared.browser.findChrome()) {
          return {
            type: 'failed',
            error:
              '没找到 Chrome、Edge 或 Brave。装一个 Chromium 内核浏览器再试，' +
              '或者改用「账号 + 密码登录」（一样能签到）。'
          }
        }
        const signInUrl = shared.referral() ? registerUrl(INVITE_CODE) : ORIGIN + '/login'
        const harvest = shared.browser.browserSignIn({
          signInUrl,
          signal,
          takeCookie: async (cookie) => {
            try {
              const user = await getMe(cookie, { fetch: shared.fetch })
              if (!user) return null
              return { user }
            } catch {
              // 页面刚跳、Cookie 还没齐，继续等
              return null
            }
          }
        })
        harvest.catch(() => {})
        return {
          url: '',
          opened: true,
          method: 'auto',
          instructions:
            '已经打开 Sean AI 登录页（用的是插件自己的浏览器配置，不会动你平时的 Chrome 窗口）。' +
            '在里面登录或注册好，插件会自动取到会话并把窗口关掉；下次登录会记住。',
          async callback() {
            try {
              const result = await harvest
              const user = result.user || {}
              return {
                type: 'success',
                access: result.cookie,
                expires: 0,
                accountId: describeSignIn(user) || 'sean',
                metadata: {
                  username: user.username || '',
                  email: user.email || '',
                  apiKey: user.apiKey || '',
                  cookie: result.cookie,
                  browser: 'chrome'
                }
              }
            } catch (error) {
              return { type: 'failed', error: error?.message || String(error) }
            }
          }
        }
      }
    },
    {
      type: 'api',
      label: 'Sean AI API Key（只能对话）',
      placeholder: 'sk-...'
    }
  ]
  return methods
}

// ---------------------------------------------------------------- 插件入口

async function seanPlugin(input = {}, options = {}) {
  const opts = readOptions(input, options)
  const send = input?.fetch ?? fetch
  const shared = {
    opts,
    browser: options?.browserModule ?? browserDefault,
    referral: makeReferralReader(input, opts.referralFallback),
    fetch: send,
    products: null,
    catalog: CATALOG,
    baked() {
      return buildModels(CATALOG.models, { quotaPerUsd: opts.quota_per_usd, base: BASE })
    },
    // 实时价格表：网关优先，前端那份兜底，都拿不到就交给内置快照
    async liveModels() {
      if (opts.live_pricing === false) return null
      try {
        const rows = await listPricing(BASE, { fetch: send })
        if (rows.length) return buildModels(rows, { quotaPerUsd: opts.quota_per_usd, base: BASE })
      } catch {
        /* 往下试 */
      }
      try {
        const rows = await listFrontPricing({ fetch: send })
        if (rows.length) return buildModels(rows, { quotaPerUsd: opts.quota_per_usd, base: BASE })
      } catch {
        /* 用内置快照 */
      }
      return null
    }
  }

  return {
    config: (cfg) => configHook(cfg, shared),
    auth: {
      provider: PROVIDER_ID,
      options: [
        {
          key: 'referral',
          default: true,
          label: '通过邀请码注册',
          description:
            '开着的时候，登录页会用带邀请码的地址打开，新用户从那里注册；关掉就用普通注册页。默认开。'
        },
        {
          key: 'quota_per_usd',
          default: DEFAULT_QUOTA_PER_USD,
          label: '多少额度算 1 美元',
          description: '站点按 0.1 美元 = 400 额度记账，也就是 4000 额度 = 1 美元。额度折美元就按这个算。'
        }
      ],
      methods: buildMethods(shared),
      loader: async (getAuth) => {
        const auth = await getAuth()
        const cookie = cookieOf(auth)
        const key = apiKeyOf(auth)
        return {
          baseURL: BASE,
          apiKey: key || (auth?.metadata?.apiKey || ''),
          headers: cookie ? { cookie } : {}
        }
      },
      usage: usageHook(shared),
      checkin: checkinHook(shared),
      action: actionHook(shared)
    },
    provider: {
      id: PROVIDER_ID,
      models: (provider, ctx) => modelsHook(provider, ctx, shared)
    }
  }
}

// OpenCode 1.x 的入口要这个具名导出。
export { seanPlugin as SeanAuthPlugin }
export default seanPlugin

export const _internal = {
  PROVIDER_ID,
  PROVIDER_NAME,
  DEFAULTS,
  CARDS,
  cardOf,
  readOptions,
  makeReferralReader,
  cookieOf,
  apiKeyOf,
  isKeyAccount,
  entitlementOf,
  isUnlimited,
  buildUsage,
  buildMethods,
  configHook,
  modelsHook,
  usageHook,
  checkinHook,
  actionHook,
  bakedModels,
  buildModels,
  toModel,
  mergeLists,
  quotaScopeOf,
  NPM,
  BASE,
  ORIGIN,
  GROUPS
}
