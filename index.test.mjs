// 离线测试：只跑本地的换算、判定和卡片组装，不碰网络。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import plugin, {
  _internal,
  CARDS,
  PROVIDER_ID,
  PROVIDER_NAME,
  SeanAuthPlugin,
  cardOf
} from './index.mjs'
import {
  DEFAULT_QUOTA_PER_USD,
  explain,
  fmt,
  mergeCookies,
  money,
  nextSiteDayReset,
  numOr,
  quotaPerUsd,
  readSeanError,
  reasonFor,
  registerUrl,
  usdOfQuota,
  INVITE_CODE,
  REGISTER_PAGE
} from './api.mjs'
import { CATALOG } from './catalog.mjs'
import {
  bakedModels,
  buildModels,
  costOf,
  mergeLists,
  quotaMatrix,
  quotaScopeOf,
  toModel,
  usdPerCall
} from './models.mjs'

const {
  buildUsage,
  entitlementOf,
  isUnlimited,
  readOptions,
  cookieOf,
  apiKeyOf,
  isKeyAccount,
  buildMethods,
  configHook,
  actionHook,
  makeReferralReader
} = _internal

// ------------------------------------------------------------- 包与入口

test('包只导出一个默认插件函数和它的具名别名', () => {
  assert.equal(typeof plugin, 'function')
  assert.equal(SeanAuthPlugin, plugin)
  assert.equal(PROVIDER_ID, 'sean')
  assert.equal(PROVIDER_NAME, 'Sean AI')
})

test('插件返回 magpie 认的骨架', async () => {
  const p = await plugin({}, {})
  assert.equal(typeof p.config, 'function')
  assert.equal(p.auth.provider, PROVIDER_ID)
  assert.ok(Array.isArray(p.auth.methods) && p.auth.methods.length >= 3)
  for (const key of ['loader', 'usage', 'checkin', 'action']) assert.equal(typeof p.auth[key], 'function')
  assert.equal(p.provider.id, PROVIDER_ID)
  assert.equal(typeof p.provider.models, 'function')
})

test('config 挂出 provider，模型不为空', async () => {
  const p = await plugin({}, {})
  const cfg = {}
  p.config(cfg)
  const prov = cfg.provider[PROVIDER_ID]
  assert.equal(prov.name, 'Sean AI')
  assert.equal(prov.npm, '@ai-sdk/openai-compatible')
  assert.equal(prov.api, 'https://speed.toter.me/v1')
  assert.ok(Object.keys(prov.models).length > 100)
})

// ------------------------------------------------------------- 选项

test('readOptions 的默认值与覆盖', () => {
  const base = readOptions(null, undefined)
  assert.equal(base.referral, true)
  assert.equal(base.error_style, 'explain')
  assert.equal(base.quota_per_usd, DEFAULT_QUOTA_PER_USD)
  assert.equal(base.live_pricing, true)

  const custom = readOptions({ magpie: { options: { quota_per_usd: 5000, error_style: 'raw', referral: false } } })
  assert.equal(custom.quota_per_usd, 5000)
  assert.equal(custom.error_style, 'raw')
  assert.equal(custom.referral, false)

  // 非法汇率不覆盖默认值
  assert.equal(readOptions({ magpie: { options: { quota_per_usd: -1 } } }).quota_per_usd, DEFAULT_QUOTA_PER_USD)
  assert.equal(readOptions({ magpie: { options: { quota_per_usd: 'abc' } } }).quota_per_usd, DEFAULT_QUOTA_PER_USD)
})

test('邀请开关默认开，magpie 问得到就以它为准', () => {
  assert.equal(makeReferralReader({}, true)(), true)
  assert.equal(makeReferralReader({ magpie: { options: () => ({ referral: false }) } }, true)(), false)
  assert.equal(makeReferralReader({ magpie: { option: (_, k) => (k === 'referral' ? true : undefined) } }, false)(), true)
  // 读不到就回落
  assert.equal(makeReferralReader({ magpie: { options: () => { throw new Error('x') } } }, true)(), true)
})

// ------------------------------------------------------------- 额度换算

test('4000 额度 = 1 美元（站点按 0.1 USD = 400 额度）', () => {
  assert.equal(usdOfQuota(400, 4000), 0.1)
  assert.equal(usdOfQuota(4000, 4000), 1)
  assert.equal(usdOfQuota(1, 4000), 0.00025)
  assert.equal(usdOfQuota(5000, 4000), 1.25)
  assert.equal(usdOfQuota(0, 4000), 0)
  // 可被选项覆盖
  assert.equal(usdOfQuota(5000, 5000), 1)
  assert.equal(quotaPerUsd(0), 4000)
  assert.equal(quotaPerUsd(-3), 4000)
})

test('美元格式化保留两位（小额多给两位）', () => {
  assert.equal(money(0), '$0.00')
  assert.equal(money(1.25), '$1.25')
  assert.equal(money(0.00025), '$0.0003')
  assert.equal(fmt(8600), '8,600')
})

test('站点按北京时间翻页', () => {
  // 2026-12-02T03:00:00Z = 北京时间 11:00，下次翻页是北京时间次日 0 点
  const reset = nextSiteDayReset(Date.parse('2026-12-02T03:00:00Z'))
  assert.equal(new Date(reset).toISOString(), '2026-12-02T16:00:00.000Z')
  assert.ok(reset > Date.parse('2026-12-02T03:00:00Z'))
})

// ------------------------------------------------------------- 卡片判定

test('cardOf 认得站点全部卡种', () => {
  assert.equal(Object.keys(CARDS).length, 14)
  const go = cardOf('xiaoen-go-30d')
  assert.equal(go.name, 'GO 计划月卡')
  assert.equal(go.kind, 'unlimited')
  assert.equal(cardOf('ALLWEEK').name, '全模型无限周卡') // 大小写不敏感
  assert.equal(cardOf('nope'), null)
  assert.equal(cardOf(undefined), null)
})

test('entitlementOf 把 base 当「没卡」', () => {
  assert.equal(entitlementOf({}), null)
  assert.equal(entitlementOf({ accountEntitlement: { mode: 'base', cardType: 'allweek' } }), null)
  const ent = entitlementOf({
    accountEntitlement: { mode: 'unlimited', cardType: 'allmonth', endsAt: '2026-12-14T00:00:00Z', queuedCount: 2, fixedQuota: 5000 }
  })
  assert.equal(ent.mode, 'unlimited')
  assert.equal(ent.card.name, '全模型无限月卡')
  assert.equal(ent.queuedCount, 2)
  assert.equal(ent.fixedQuota, 5000)
})

test('只有无限时长卡算 ∞，次数卡不算', () => {
  assert.equal(isUnlimited({}), false)
  assert.equal(isUnlimited({ accountEntitlement: { mode: 'base' } }), false)
  assert.equal(isUnlimited({ accountEntitlement: { mode: 'unlimited', cardType: 'allweek' } }), true)
  assert.equal(isUnlimited({ accountEntitlement: { mode: 'unlimited', cardType: 'allmonth' } }), true)
  assert.equal(isUnlimited({ accountEntitlement: { mode: 'unlimited', cardType: 'allquarter' } }), true)
  assert.equal(isUnlimited({ accountEntitlement: { mode: 'unlimited', cardType: 'xiaoen-go-30d' } }), true)
  assert.equal(isUnlimited({ accountEntitlement: { mode: 'unlimited', cardType: 'grok-4.5' } }), true)
  // 次数卡不是 ∞
  assert.equal(isUnlimited({ accountEntitlement: { mode: 'daily_calls', cardType: 'daily300-30' } }), false)
  assert.equal(isUnlimited({ accountEntitlement: { mode: 'total_calls', cardType: 'calls200-7' } }), false)
})

// ------------------------------------------------------------- 用量卡

const BASE_USER = {
  username: 'sean',
  quota: 8600,
  permanentQuota: 5000,
  dailyQuota: 3600,
  hasSignedInToday: true,
  isVip: false
}

const find = (usage, name) => usage.windows.find((w) => w.name === name)
const findPrefix = (usage, prefix) => usage.windows.find((w) => w.name.startsWith(prefix))

test('余额窗口用 balance 表达，不拿 amount/limit 硬凑', () => {
  // magpie 的 amount 是「已用」、limit 是「总量」。站点只给剩余额度，
  // 把剩余同时塞进 amount 和 limit 会被算成「已用 100%」，等于把账号标成耗尽。
  const u = buildUsage({ user: BASE_USER, quotaPerUsd: 4000 })
  for (const name of ['当前额度', '今日签到额度', '固定额度']) {
    const w = find(u, name)
    assert.equal(w.amount, undefined, name + ' 不该有 amount')
    assert.equal(w.limit, undefined, name + ' 不该有 limit')
    assert.equal(typeof w.balance, 'number', name + ' 要用 balance 报剩余')
  }
  assert.equal(find(u, '今日签到额度').balance, 3600)
  assert.equal(find(u, '固定额度').balance, 5000)
})

test('普通账号：签到额度 + 固定额度，折成美元', () => {
  const u = buildUsage({ user: BASE_USER, quotaPerUsd: 4000 })
  assert.equal(u.user, 'sean')
  assert.equal(u.balance, '8,600 额度')
  assert.equal(u.plan, '按量额度')
  assert.equal(u.error, undefined)

  const total = find(u, '当前额度')
  assert.equal(total.display, '8,600 额度 · $2.15')

  const daily = find(u, '今日签到额度')
  assert.match(daily.display, /3,600 额度 · \$0\.90 · 今日有效/)
  assert.equal(daily.span, 86400)
  assert.ok(daily.resetsAt)

  const fixed = find(u, '固定额度')
  assert.equal(fixed.display, '5,000 额度 · $1.25')
})

test('开无限卡时显示 ∞，且额度行降级为附带信息', () => {
  const unlimited = {
    ...BASE_USER,
    accountEntitlement: {
      mode: 'unlimited',
      cardType: 'allmonth',
      cardName: '全模型无限月卡',
      endsAt: new Date(Date.now() + 12 * 86400000).toISOString(),
      queuedCount: 0
    }
  }
  const u = buildUsage({ user: unlimited, quotaPerUsd: 4000 })
  assert.equal(u.balance, 'unlimited')
  assert.equal(u.plan, '全模型无限月卡')

  const main = findPrefix(u, '当前额度（')
  assert.equal(main.unlimited, true)
  assert.equal(main.balance, 'unlimited')
  assert.match(main.display, /^∞ 不限额度 · 还剩 12 天$/)
  assert.equal(main.aside, false)
  assert.ok(main.runsOutAt)

  // 两段额度都变成附带信息，并说明开卡期间不消耗
  assert.equal(find(u, '固定额度').aside, true)
  assert.match(find(u, '固定额度').display, /开卡期间不消耗/)
  assert.match(find(u, '今日签到额度').display, /开卡期间不消耗/)

  // 套餐行把范围写出来
  assert.match(find(u, '当前套餐').display, /全模型无限月卡/)
  assert.match(find(u, '当前套餐').display, /全模型/)
})

test('周卡、季卡、单模型卡都显示 ∞', () => {
  for (const [cardType, name, modelHint] of [
    ['allweek', '全模型无限周卡', '全模型'],
    ['allquarter', '全模型无限季卡', '全模型'],
    ['deepseekyueka', 'DeepSeek 无限月卡', 'DeepSeek'],
    ['xiaoen-go-30d', 'GO 计划月卡', 'xiaoen-go']
  ]) {
    const days = cardType === 'allweek' ? 3 : 30
    const u = buildUsage({
      user: {
        ...BASE_USER,
        accountEntitlement: { mode: 'unlimited', cardType, cardName: name, endsAt: new Date(Date.now() + days * 86400000).toISOString() }
      },
      quotaPerUsd: 4000
    })
    assert.equal(u.balance, 'unlimited', cardType + ' 应显示 ∞')
    assert.equal(u.plan, name)
    // 主额度行只讲「∞ 和还剩几天」，覆盖范围在套餐行里
    assert.match(findPrefix(u, '当前额度（').display, /^∞ 不限额度 · 还剩 \d+ 天$/, cardType)
    assert.match(find(u, '当前套餐').display, new RegExp(modelHint), cardType + ' 的套餐行要点明覆盖范围')
  }
})

test('每日次数卡不显示 ∞，但报出今天还剩多少次', () => {
  const u = buildUsage({
    user: {
      ...BASE_USER,
      accountEntitlement: {
        mode: 'daily_calls',
        cardType: 'daily300-30',
        cardName: '30 天每日 300 次月卡',
        dailyRemaining: 268
      }
    },
    quotaPerUsd: 4000
  })
  assert.notEqual(u.balance, 'unlimited')
  assert.equal(u.plan, '30 天每日 300 次月卡')
  assert.equal(findPrefix(u, '当前额度（'), undefined)
  assert.match(find(u, '当前套餐').display, /今日还剩 268 次/)
})

test('未签到时提示签到，VIP 提示 5 倍', () => {
  const plain = buildUsage({ user: { ...BASE_USER, dailyQuota: 0, hasSignedInToday: false }, quotaPerUsd: 4000 })
  assert.equal(find(plain, '今日签到额度').display, '今天还没签到')

  const vip = buildUsage({
    user: { ...BASE_USER, dailyQuota: 0, hasSignedInToday: false, isVip: true, vipExpiresAt: new Date(Date.now() + 20 * 86400000).toISOString() },
    quotaPerUsd: 4000
  })
  assert.match(find(vip, '今日签到额度').display, /VIP 可得 5 倍额度/)
  assert.ok(find(vip, 'VIP 权益'))
})

test('签过但额度用完时说明今天用完了', () => {
  const u = buildUsage({ user: { ...BASE_USER, dailyQuota: 0 }, quotaPerUsd: 4000 })
  assert.match(find(u, '今日签到额度').display, /已签到/)
})

test('空账号也能出一张完整的卡', () => {
  const u = buildUsage({ user: { username: 'new', quota: 0, permanentQuota: 0, dailyQuota: 0 }, quotaPerUsd: 4000 })
  assert.equal(u.balance, '0 额度')
  assert.equal(u.plan, '免费额度')
  assert.equal(find(u, '当前额度').display, '0 额度 · $0.00')
  assert.ok(find(u, '固定额度'))
})

test('汇率可覆盖：同一额度换一种汇率', () => {
  const u = buildUsage({ user: BASE_USER, quotaPerUsd: 8000 })
  assert.equal(find(u, '当前额度').display, '8,600 额度 · $1.08')
})

test('usageValue 换算成「本期已用出」', () => {
  const u = buildUsage({ user: BASE_USER, usageValue: { valueCny: 42.5, multiple: 2.3 }, quotaPerUsd: 4000 })
  assert.match(find(u, '本期已用出').display, /¥42\.50 · 相当于卡价 2\.3 倍/)
})

test('产品列表转成「开通不限额度」一行人话', () => {
  const u = buildUsage({
    user: BASE_USER,
    products: [
      { productId: 'all-model-week', name: '全模型周卡', category: 'all-model' },
      { productId: 'all-model-month', name: '全模型月卡', category: 'all-model' },
      { productId: 'grok-month', name: 'Grok 月卡', category: 'single-model', soldOut: true }
    ],
    quotaPerUsd: 4000
  })
  const line = find(u, '开通不限额度')
  assert.ok(line)
  assert.match(line.display, /全模型周卡 \/ 全模型月卡/)
})

// ------------------------------------------------------------- 账号类型

test('会话与密钥的区分', () => {
  assert.equal(cookieOf({ access: 'sid=1' }), 'sid=1')
  assert.equal(cookieOf({ key: 'sk-1' }), '')
  assert.equal(apiKeyOf({ type: 'api', key: 'sk-1' }), 'sk-1')
  assert.equal(apiKeyOf({ access: 'sid=1', metadata: { apiKey: 'sk-2' } }), 'sk-2')

  assert.equal(isKeyAccount({ type: 'api', key: 'sk-1' }), true)
  assert.equal(isKeyAccount({ access: 'sid=1' }), false)
  assert.equal(isKeyAccount(null), false)
  assert.equal(cookieOf(null), '')
})

test('API Key 账号的用量卡给出解释而不是报错崩掉', async () => {
  const p = await plugin({}, {})
  const u = await p.auth.usage(async () => ({ type: 'api', key: 'sk-1' }))
  assert.match(u.error, /API Key 只能对话/)
  assert.deepEqual(u.windows, [])
})

test('未登录时用量卡报未登录', async () => {
  const p = await plugin({}, {})
  const u = await p.auth.usage(async () => null)
  assert.match(u.error, /未登录/)
})

test('API Key 账号不能签到', async () => {
  const p = await plugin({}, {})
  const r = await p.auth.checkin(async () => ({ type: 'api', key: 'sk-1' }))
  assert.equal(r.outcome, 'ineligible')
  assert.match(r.message, /API Key/)
})

// ------------------------------------------------------------- 登录方式

test('登录方式三种，且顺序稳定', () => {
  const shared = { opts: readOptions(), browser: {}, fetch: fetch, referral: () => true }
  const methods = buildMethods(shared)
  assert.equal(methods.length, 3)
  assert.equal(methods[0].type, 'oauth')
  assert.equal(methods[1].type, 'oauth')
  assert.equal(methods[2].type, 'api')
  assert.match(methods[2].placeholder, /^sk-/)
  // 账号密码要两个输入项
  const keys = methods[0].prompts.map((x) => x.key)
  assert.deepEqual(keys, ['account', 'password'])
  assert.equal(methods[0].prompts[1].type, 'password')
})

test('账号密码缺一项就直接失败，不发请求', async () => {
  let called = 0
  const shared = {
    opts: readOptions(),
    browser: {},
    fetch: async () => {
      called++
      throw new Error('不该发请求')
    },
    referral: () => true
  }
  const methods = buildMethods(shared)
  const r1 = await methods[0].authorize({ account: '', password: 'x' })
  assert.equal(r1.type, 'failed')
  assert.match(r1.error, /请填写/)
  const r2 = await methods[0].authorize({ account: 'a', password: '' })
  assert.equal(r2.type, 'failed')
  assert.equal(called, 0)
})

// ------------------------------------------------------------- 动作

test('action 给出正确的跳转地址', async () => {
  const shared = { referral: () => true }
  const action = actionHook(shared)
  assert.equal((await action(null, null, { id: 'topup' })).url, 'https://go.toter.me/dashboard')
  const reg = await action(null, null, { id: 'register' })
  assert.match(reg.url, /^https:\/\/go\.toter\.me\/register\?code=/)
  await assert.rejects(() => action(null, null, { id: 'nope' }), /未知操作/)
})

test('邀请码只在 URL 里，关掉就是普通注册页', () => {
  assert.equal(registerUrl(INVITE_CODE), REGISTER_PAGE + '?code=' + INVITE_CODE)
  assert.equal(registerUrl(''), REGISTER_PAGE)
})

// ------------------------------------------------------------- 错误处理

test('两种错误信封都认', () => {
  const a = readSeanError(401, { error: { message: 'Invalid token', type: 'new_api_error', code: 'x' } })
  assert.equal(a.message, 'Invalid token')
  assert.equal(a.type, 'new_api_error')
  assert.equal(a.code, 'x')

  const b = readSeanError(400, { success: false, message: '用户名或密码错误' })
  assert.equal(b.message, '用户名或密码错误')

  const c = readSeanError(500, null)
  assert.equal(c.message, '')
})

test('常见错误翻成中文，翻不出的保留原文', () => {
  assert.match(reasonFor('Invalid token'), /密钥无效/)
  assert.match(reasonFor('额度不足'), /签到/)
  assert.match(reasonFor('用户名或密码错误'), /用户名或密码/)
  assert.equal(reasonFor('some brand new failure'), '')

  const zh = explain(Object.assign(new Error('Invalid token'), { status: 401 }), 'explain')
  assert.match(zh, /密钥无效/)
  assert.match(zh, /HTTP 401/)

  // raw 模式原样给
  assert.equal(explain(Object.assign(new Error('Invalid token'), { status: 401 }), 'raw'), 'Invalid token')
})

// ------------------------------------------------------------- 模型与价格

test('内置快照能换成模型，数量与目录一致', () => {
  const models = bakedModels()
  assert.equal(Object.keys(models).length, CATALOG.models.length)
  assert.ok(Object.keys(models).length > 150)
  // 每个模型都有 magpie 要的字段
  for (const m of Object.values(models)) {
    assert.equal(typeof m.id, 'string')
    assert.equal(typeof m.name, 'string')
    assert.equal(m.api.npm, '@ai-sdk/openai-compatible')
    assert.equal(m.api.url, 'https://speed.toter.me/v1')
    assert.equal(typeof m.cost.input, 'number')
    assert.equal(typeof m.cost.output, 'number')
    assert.equal(typeof m.cost.cache.read, 'number')
    assert.ok(m.capabilities.input.text)
  }
})

test('额度/1K = model_ratio × 8，折成美元/1M', () => {
  // glm-5.2 的 model_ratio 是 37.5 → 300 额度/1K → 300/4000 = $0.075/1M
  const row = CATALOG.models.find((r) => r.id === 'glm-5.2')
  assert.equal(row.ratio * 8, 300)
  const cost = costOf(row, 4000)
  assert.equal(cost.input, 0.075)
})

test('按次计费：美元/次 直接用 model_price，额度/次 = ×4000', () => {
  // claude-sonnet-4-5 每次 200 额度 = 0.05 美元
  const row = CATALOG.models.find((r) => r.id === 'claude-sonnet-4-5')
  assert.equal(row.quotaType, 1)
  assert.equal(usdPerCall(row.price), 0.05)
  const cost = costOf(row, 4000)
  assert.equal(cost.input, 0.05)
  assert.equal(cost.output, 0.05)
})

test('每个模型都能被归到某一档额度', () => {
  const matrix = quotaMatrix(CATALOG.models)
  assert.equal(matrix.free.length + matrix.quota.length + matrix.card.length, CATALOG.models.length)
  // xiaoen-go 是唯一的免费模型
  assert.deepEqual(matrix.free, ['xiaoen-go'])
  // default 是 B 的子集，所以「额度可用」和「需开卡」互斥且都不为空
  assert.ok(matrix.quota.length > 100)
  assert.ok(matrix.card.length > 50)
  assert.equal(matrix.quota.filter((id) => matrix.card.includes(id)).length, 0)
})

test('额度范围判定', () => {
  assert.equal(quotaScopeOf({ groups: ['default', 'B'], ratio: 1 }).key, 'quota')
  assert.equal(quotaScopeOf({ groups: ['B'], ratio: 1 }).key, 'card')
  assert.equal(quotaScopeOf({ groups: ['B'], ratio: 0 }).key, 'free')
  assert.equal(quotaScopeOf({ groups: [], ratio: 1 }).key, 'card')
})

test('模型 tag 说清怎么用', () => {
  const q = toModel({ id: 'a', groups: ['default', 'B'], ratio: 37.5, completionRatio: 1 }, { quotaPerUsd: 4000 })
  assert.equal(q.tag, '额度可用')
  const c = toModel({ id: 'b', groups: ['B'], ratio: 37.5, completionRatio: 1 }, { quotaPerUsd: 4000 })
  assert.equal(c.tag, '需开卡')
  const call = toModel({ id: 'c', groups: ['default', 'B'], quotaType: 1, price: 0.05 }, { quotaPerUsd: 4000 })
  assert.match(call.tag, /额度可用 · 按次 200 额度/)
})

test('免费模型标记为 free', () => {
  const models = bakedModels()
  assert.equal(models['xiaoen-go'].free, true)
  assert.equal(models['glm-5.2'].free, false)
})

test('mergeLists 保留实时列表，快照补漏', () => {
  const baked = { a: { id: 'a' }, b: { id: 'b' } }
  assert.deepEqual(mergeLists({ a: { id: 'a2' } }, baked), { a: { id: 'a2' }, b: { id: 'b' } })
  assert.deepEqual(mergeLists(null, baked), baked)
  assert.deepEqual(mergeLists({}, baked), baked)
})

test('网关价格表换成模型：按 token 和按次都对', () => {
  const rows = [
    { id: 'x', quotaType: 0, ratio: 37.5, price: 0, completionRatio: 2, cacheRatio: 0.1, groups: ['default', 'B'], endpoints: ['openai'] },
    { id: 'y', quotaType: 1, ratio: 0, price: 0.05, completionRatio: 1, cacheRatio: 0, groups: ['B'], endpoints: ['openai'] }
  ]
  const models = buildModels(rows, { quotaPerUsd: 4000 })
  assert.equal(models.x.cost.input, 0.075)
  assert.equal(models.x.cost.output, 0.15) // completion_ratio 2 倍
  assert.equal(models.y.cost.input, 0.05)
})

// ------------------------------------------------------------- Cookie

test('Cookie 合并去重', () => {
  assert.equal(mergeCookies(['a=1', 'b=2']), 'a=1; b=2')
  assert.equal(mergeCookies(['a=1'], ['a=9', 'c=3']), 'a=9; c=3')
  assert.equal(mergeCookies(), '')
  assert.equal(mergeCookies('a=1; b=2'), 'a=1; b=2')
})

test('numOr 只认真数字', () => {
  assert.equal(numOr(5), 5)
  assert.equal(numOr('5'), 5)
  assert.equal(numOr(undefined), 0)
  assert.equal(numOr('x', 7), 7)
  assert.equal(numOr(null, 1), 1)
})

// ------------------------------------------------------------- 卡片完整性

test('每张用量卡都有 magpie 要的字段', () => {
  const users = [
    BASE_USER,
    { ...BASE_USER, accountEntitlement: { mode: 'unlimited', cardType: 'allmonth', endsAt: new Date(Date.now() + 86400000).toISOString() } },
    { username: 'z', quota: 0, permanentQuota: 0, dailyQuota: 0 }
  ]
  for (const user of users) {
    const u = buildUsage({ user, quotaPerUsd: 4000 })
    assert.equal(typeof u.user, 'string')
    assert.equal(typeof u.balance, 'string')
    assert.equal(typeof u.plan, 'string')
    assert.ok(Array.isArray(u.windows) && u.windows.length > 0)
    for (const w of u.windows) {
      assert.equal(typeof w.name, 'string')
      assert.ok(w.name.length > 0)
      assert.equal(typeof w.display, 'string')
      assert.ok(w.display.length > 0)
      if (w.resetsAt !== undefined) assert.ok(!Number.isNaN(Date.parse(w.resetsAt)), 'resetsAt 必须是 RFC3339')
      if (w.runsOutAt !== undefined) assert.ok(!Number.isNaN(Date.parse(w.runsOutAt)))
      if (w.unlimited !== undefined) assert.equal(typeof w.unlimited, 'boolean')
    }
  }
})
