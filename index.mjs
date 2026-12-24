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
  DASHBOARD,
  GROUPS,
  INVITE_CODE,
  ORIGIN,
  REGISTER_PAGE,
  SeanError,
  SESSION_REFRESH_LEAD,
  sessionExpires,
  continueRememberedLogin,
  claimCompensation,
  compensationAmount,
  explain,
  fmt,
  getCompensation,
  getMe,
  getProducts,
  getUsageValue,
  hasCompensation,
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
  register,
  registerUrl,
  signIn as siteSignIn,
  syncQuota
} from './api.mjs'
import { NPM, bakedModels, buildModels, mergeLists, quotaScopeOf, toModel } from './models.mjs'
import { CATALOG } from './catalog.mjs'
import * as browserDefault from './browser.mjs'

export const PROVIDER_ID = 'sean'
export const PROVIDER_NAME = 'Sean AI'

const DEFAULTS = {
  referral: true,
  error_style: 'explain',
  live_pricing: true,
  // 本月中断、超时与上游审查拦截的额度自动领回。默认关：它会多打一次站点接口，
  // 开的人得自己愿意承担。开了之后每次签到顺带核对一次，有就领掉。
  claim_compensation: false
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
    if (typeof src.live_pricing === 'boolean') merged.live_pricing = src.live_pricing
    if (typeof src.claim_compensation === 'boolean') merged.claim_compensation = src.claim_compensation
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
    models: Object.fromEntries(Object.entries(shared.baked()).map(([id, model]) => [id, { ...model, id: model.api?.id || model.id }]))
  }
}

async function modelsHook(provider, ctx, shared) {
  void ctx
  // 兜底列表：宿主已经给过一份就用它（Magpie 会把上一次的列表留在这里），
  // 否则用插件内置快照。只有在实时接口整个拿不到时才会用到。
  const fallback =
    provider?.models && typeof provider.models === 'object' && Object.keys(provider.models).length
      ? provider.models
      : shared.baked()
  const live = await shared.liveModels()
  // 以实时数据为准：接口返回里没有的模型（下架、改名换 id）不再显示，
  // 免费 / 价格 / 倍率等标注也全部用实时值；拿不到实时数据才退回兜底列表。
  return mergeLists(live, fallback)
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
 * 把账号数据变成用量卡。官网的三句话决定了这张卡长什么样：
 *   · 签到额度仅当天有效，未使用部分次日清零；
 *   · 注册 / 邀请 / 兑换得来的固定额度长期保留；
 *   · 开周/月卡期间不消耗固定额度，到期原样恢复。
 *
 * 卡上只有两行：今日签到额度、固定额度，各自写明自己那一部分什么时候会重置
 * （看到「余额 8600」的人容易以为整笔都会在次日清零，其实只有当天签到的
 * 那部分会清）。总额由卡片顶部的 balance 报出，不再单独做一行「总余额」——
 * 同一个数在「余额」和「总余额」里各显示一遍就是重复。
 * 有无限套餐时 balance 是 ∞，另加一行「无限套餐」标出到期时间与适用模型范围。
 */
export function buildUsage({ user, usageValue, compensation, now = Date.now() }) {
  void usageValue
  const windows = []
  const ent = entitlementOf(user)
  const unlimited = isUnlimited(user)
  const resetsAt = new Date(nextSiteDayReset(now)).toISOString()

  const dailyQuota = numOr(user?.dailyQuota)
  const permanentQuota = numOr(user?.permanentQuota)
  const signed = user?.hasSignedInToday === true
  const vip = user?.isVip === true && (!user?.vipExpiresAt || Date.parse(String(user.vipExpiresAt)) > now)

  // 1. 有无限套餐：余额是 ∞，这里只补到期时间与适用的模型范围；没卡就不加这
  //    一行——顶部的 balance 已经就是「签到额度 + 固定额度」，不再重复一遍。
  if (unlimited) {
    const left = daysLeft(ent?.endsAt, now)
    const tail = left === null ? '' : ' · 还剩 ' + left + ' 天'
    const bits = ['∞ 不限额度' + tail]
    if (ent?.endsAt) bits.push('到期 ' + dateOnly(ent.endsAt))
    windows.push({
      name: '无限套餐',
      unlimited: true,
      display: bits.join(' · '),
      balance: 'unlimited',
      ...(ent?.endsAt ? { runsOutAt: String(ent.endsAt) } : {}),
      models: ent?.card?.models ? [ent.card.models] : undefined,
      aside: false
    })
  }

  // 2. 今日签到额度：只当天有效，次日清零。开卡期间不消耗。
  if (dailyQuota > 0) {
    windows.push({
      name: '今日签到额度',
      balance: dailyQuota,
      unit: '额度',
      resetsAt,
      span: 86400,
      aside: unlimited,
      display:
        fmt(dailyQuota) +
        ' 额度 · 今日有效，次日未用完清零' +
        (unlimited ? ' · 开卡期间不消耗' : '')
    })
  } else if (signed) {
    windows.push({
      name: '今日签到额度',
      display: '今日签到额度已用完（次日 0 点重置）',
      resetsAt,
      span: 86400
    })
  } else {
    windows.push({
      name: '今日签到额度',
      display: '今天还没签到' + (vip ? '（VIP 可得 5 倍额度）' : ''),
      resetsAt,
      span: 86400
    })
  }

  // 3. 固定额度：注册 / 邀请 / 兑换得来的，长期保留，开卡期间不消耗。
  windows.push({
    name: '固定额度',
    balance: permanentQuota,
    unit: '额度',
    aside: unlimited,
    display: fmt(permanentQuota) + ' 额度 · 长期保留，不会过期' + (unlimited ? ' · 开卡期间不消耗' : '')
  })

  // 4. 专属模型套餐：不是全模型卡的话，把「只覆盖哪些模型」单独说清楚。
  const scope = String(ent?.card?.models || '')
  if (ent && scope && scope !== '全模型') {
    windows.push({ name: '套餐适用范围', display: '仅限 ' + scope, aside: true })
  }

  // 5. 次数卡：按次记账，不是不限量，剩余次数要说出来。
  if (ent?.mode === 'daily_calls' && ent.dailyRemaining !== null) {
    windows.push({
      name: '今日剩余次数',
      display: fmt(ent.dailyRemaining) + ' 次 · 次日 0 点重置',
      resetsAt,
      aside: false
    })
  } else if (ent?.mode === 'total_calls' && ent.totalRemaining !== null) {
    windows.push({ name: '剩余次数', display: fmt(ent.totalRemaining) + ' 次', aside: false })
  }
  if (ent?.queuedCount > 0) {
    windows.push({ name: '排队中的套餐', display: '待生效 ' + ent.queuedCount + ' 张', aside: true })
  }

  // 6. VIP：没卡也会显示，说明签到能翻倍。
  if (!ent && vip) {
    windows.push({
      name: 'VIP 权益',
      display: '签到可得 5 倍额度' + (user?.vipExpiresAt ? ' · 至 ' + dateOnly(user.vipExpiresAt) : ''),
      aside: true
    })
  }

  // 7. 本月中断 / 超时 / 上游审查拦截的额度自动领回（默认关，开了才请求）。
  if (compensation) {
    const amount = compensationAmount(compensation)
    if (compensation.claimed) {
      windows.push({
        name: '额度领回',
        display: amount > 0 ? '已领回 ' + fmt(amount) + ' 额度' : compensation.message || '已领取',
        aside: true
      })
    } else if (amount > 0) {
      windows.push({ name: '额度领回', display: '有 ' + fmt(amount) + ' 额度可领回', aside: true })
    } else if (compensation.message) {
      windows.push({ name: '额度领回', display: compensation.message, aside: true })
    }
  }

  // 8. 这个月用出多少（站点自己的估算器，读不到就不显示）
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
    // 顶部余额：没卡就是两段之和；开卡时就是 ∞，细节在下面的「无限套餐」行。
    balance: unlimited ? '∞' : fmt(permanentQuota + dailyQuota) + ' 额度',
    windows
  }
  if (unlimited) out.plan = ent?.cardName || ent?.card?.name || '不限额度套餐'
  else if (ent?.mode === 'daily_calls' || ent?.mode === 'total_calls') out.plan = ent.cardName || '次数套餐'
  else if (permanentQuota + dailyQuota > 0) out.plan = '按量额度'
  else out.plan = '免费额度'
  return out
}

// 站点的 /auth/me 里那几项额度是「旧账」：只有 /user/quota/sync?force=1 把网关
// 最新扣费拉回站点记录时（或签到、购卡这类写操作顺带）它才更新。官网前端每次
// 打开页面都强制 sync 一次，再用 sync 结果覆盖 /auth/me 的额度字段（前端代码里
// 的 o(t,e)）；插件在这里照做——否则发多少请求，余额卡上的数字都不动，
// 每次打开看到的都是同一组数。
export function mergeSyncedQuota(user, synced) {
  if (!user || typeof user !== 'object') return user
  if (!synced || typeof synced !== 'object') return user
  const out = { ...user }
  for (const key of ['quota', 'permanentQuota', 'dailyQuota', 'isVip']) {
    if (synced[key] !== undefined) out[key] = synced[key]
  }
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

    // 强制 sync 与读账号并行：sync 把网关最新账本拉回站点，me 给全量账号数据
    // （含卡状态）。两边各接各的错，谁也不拖垮谁；sync 成功后按前端的做法把
    // 额度字段覆盖到用户上。sync 拿不到就退回 /auth/me 原样——旧一点总好过不显示。
    const [me, synced] = await Promise.all([
      getMe(cookie, { fetch: shared.fetch }).then(
        (user) => ({ user }),
        (error) => ({ error })
      ),
      syncQuota(cookie, { fetch: shared.fetch }).catch(() => null)
    ])
    if (me.error) {
      if (isSignInError(me.error)) {
        return { error: explain(me.error, shared.opts.error_style) + '；保留凭据等待自动续期', windows: [] }
      }
      return { error: explain(me.error, shared.opts.error_style), windows: [] }
    }
    const user = mergeSyncedQuota(me.user, synced)

    // 锦上添花，拿不到不影响主数据
    let usageValue = null
    try {
      usageValue = await getUsageValue(cookie, { fetch: shared.fetch })
    } catch {
      usageValue = null
    }
    return buildUsage({
      user,
      usageValue,
      style: shared.opts.error_style
    })
  }
}

// ---------------------------------------------------------------- 签到

function isAlreadySigned(text) {
  return /今天已经签到|已签到|already (signed|checked)|今日已签/i.test(String(text || ''))
}

// 开了「自动领回」之后，签到完顺带核对一次并领掉。这里绝不能让整次签到失败：
// 领不到只是少一件事，签到本身已经成功了。
async function claimIfEnabled(shared, cookie) {
  if (shared.opts.claim_compensation !== true) return null
  try {
    const status = await getCompensation(cookie, { fetch: shared.fetch })
    if (!hasCompensation(status)) {
      return { claimed: false, message: '本月没有可领回的额度' }
    }
    const claim = await claimCompensation(cookie, { fetch: shared.fetch })
    const amount = compensationAmount(claim) || compensationAmount(status)
    if (claim?.ok === false) {
      return { claimed: false, message: claim.message || '可领回额度领取失败' }
    }
    return { claimed: true, amount, message: claim.message }
  } catch (error) {
    if (isSignInError(error)) return { claimed: false, message: '登录已过期，没能核对可领回额度' }
    return { claimed: false, message: '核对可领回额度失败：' + explain(error, shared.opts.error_style) }
  }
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
      if ([404, 405, 410].includes(Number(error?.status))) {
        return { outcome: 'inactive', message: '暂无签到活动' }
      }
      if (isAlreadySigned(error?.message)) {
        const extra = await claimIfEnabled(shared, cookie)
        return { outcome: 'done', message: joinNotes('今天已经签到过了', extra) }
      }
      if (isSignInError(error)) {
        throw new Error(explain(error, shared.opts.error_style) + '；保留凭据等待自动续期')
      }
      return { outcome: 'failed', message: explain(error, shared.opts.error_style) }
    }

    // 站点的信封是 {success, message, data:{bonus}}：签到成功的奖励额度在 data.bonus
    const bonus = numOr(r?.data?.bonus)
    const message = String(r?.message || '')
    const extra = await claimIfEnabled(shared, cookie)
    if (r?.ok === false) {
      if (isAlreadySigned(message)) return { outcome: 'done', message: joinNotes('今天已经签到过了', extra) }
      if (/未开启|未开放|暂未开放|not enabled|inactive/i.test(message)) return { outcome: 'inactive', message: '暂无签到活动' }
      return { outcome: 'failed', message: message || '签到失败' }
    }
    if (isAlreadySigned(message) && !bonus) {
      return { outcome: 'done', message: joinNotes('今天已经签到过了', extra) }
    }
    const notes = []
    if (bonus > 0) notes.push('签到 +' + fmt(bonus) + ' 额度')
    if (message && !/签到成功/.test(message)) notes.push(message)
    const text = joinNotes(notes.join(' · '), extra)
    if (bonus > 0) return { outcome: 'claimed', credit: bonus, message: text }
    return { outcome: 'done', message: text || message || '签到完成' }
  }
}

// 把「签到结果」和「领回结果」拼成一句话，空的就跳过。
function joinNotes(text, extra) {
  const bits = [text]
  if (extra) {
    if (extra.claimed) {
      bits.push(extra.amount > 0 ? '领回 ' + fmt(extra.amount) + ' 额度' : extra.message || '已领回额度')
    } else {
      bits.push(extra.message)
    }
  }
  return bits.filter(Boolean).join(' · ')
}

// ---------------------------------------------------------------- 续期
//
// 站点没有 refresh token：会话就是一个 HttpOnly Cookie，续期只有两条路——
// 优先用可信设备 Cookie 换新会话；旧凭据保存了密码时兼容密码续期。
// 不为续期打开浏览器，也不读取它保存的密码。
//
// magpie 在会话快到点时会调这里。返回新 Cookie 就静默换掉，用户什么都不用做；
// 没法续期时抛错，magpie 会保留原来的登录态（不会因此把人踢下线）。
function refreshHook(shared) {
  return async function refresh(auth) {
    if (!auth || isKeyAccount(auth)) return undefined
    const meta = auth.metadata || {}
    let resp
    try {
      resp = await continueRememberedLogin(cookieOf(auth), { fetch: shared.fetch })
    } catch (deviceError) {
      // 兼容旧版已保存密码的凭据；新登录不额外保存明文密码。
      if (meta.username && meta.password) {
        resp = await login(meta.username, meta.password, { fetch: shared.fetch })
      } else {
        // 设备续期不可用时仍验证旧会话。网络故障不等于账号失效。
        const user = await getMe(cookieOf(auth), { fetch: shared.fetch }).catch((error) => {
          throw new Error('暂时无法续期：' + explain(error, shared.opts?.error_style))
        })
        resp = { user, cookie: cookieOf(auth), expires: sessionExpires() }
      }
    }
    if (!resp.cookie) throw new Error('续期失败：站点没返回会话')
    if (meta.username && resp.user?.username && meta.username !== resp.user.username) {
      throw new Error('续期账号不匹配，保留原登录态')
    }
    return {
      access: resp.cookie,
      refresh: '',
      expires: resp.expires || sessionExpires(),
      metadata: { ...meta, cookie: resp.cookie, apiKey: resp.user?.apiKey || meta.apiKey || '' }
    }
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
          refresh: '',
          expires: resp.expires || sessionExpires(),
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
                refresh: '',
                expires: sessionExpires(),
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
    catalog: CATALOG,
    baked() {
      return buildModels(CATALOG.models, { base: BASE })
    },
    // 实时价格表：网关优先，前端那份兜底，都拿不到就交给内置快照
    async liveModels() {
      if (opts.live_pricing === false) return null
      try {
        const rows = await listPricing(BASE, { fetch: send })
        if (rows.length) return buildModels(rows, { base: BASE })
      } catch {
        /* 往下试 */
      }
      try {
        const rows = await listFrontPricing({ fetch: send })
        if (rows.length) return buildModels(rows, { base: BASE })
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
          key: 'claim_compensation',
          default: false,
          label: '本月中断、超时与上游审查拦截额度自动领回',
          description:
            '开着的时候，每次签到会顺带核对一次本月有没有可领回的额度（线路中断、超时、被上游审查拦掉的那些），有就自动领掉；没有或领不到会说明原因。默认关。'
        }
      ],
      methods: buildMethods(shared),
      loader: async (getAuth) => {
        let auth = await getAuth()
        // 旧版 expires=0 在宿主永不触发 refresh，首次 loader 读到时迁移调度。
        if (auth && !isKeyAccount(auth) && !(Number(auth.expires) > 0)) {
          const next = { ...auth, refresh: '', expires: sessionExpires() }
          if (typeof input?.client?.auth?.set === 'function') {
            await input.client.auth.set({ path: { id: PROVIDER_ID }, body: next })
          }
          auth = next
        }
        const cookie = cookieOf(auth)
        const key = apiKeyOf(auth)
        return {
          baseURL: BASE,
          apiKey: key || (auth?.metadata?.apiKey || ''),
          headers: cookie ? { cookie } : {}
        }
      },
      usage: usageHook(shared),
      refresh: refreshHook(shared),
      refreshLead: SESSION_REFRESH_LEAD,
      keepAlive: true,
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
  mergeSyncedQuota,
  buildMethods,
  configHook,
  modelsHook,
  usageHook,
  refreshHook,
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
