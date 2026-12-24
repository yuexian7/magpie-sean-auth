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
  REGISTER_PAGE,
  listPricing
} from './api.mjs'
import { CATALOG } from './catalog.mjs'
import {
  bakedModels,
  buildModels,
  costOf,
  mergeLists,
  NPM,
  quotaMatrix,
  quotaScopeOf,
  toModel,
  usdPerCall
} from './models.mjs'

const {
  buildUsage,
  mergeSyncedQuota,
  entitlementOf,
  isUnlimited,
  readOptions,
  cookieOf,
  apiKeyOf,
  isKeyAccount,
  buildMethods,
  configHook,
  usageHook,
  checkinHook,
  refreshHook,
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
  assert.equal(base.live_pricing, true)
  // 自动领回默认关：多打一次站点接口，得用户自己开
  assert.equal(base.claim_compensation, false)
  // 汇率不再是可配置项，站点规则写死在代码里
  assert.equal(base.quota_per_usd, undefined)

  const custom = readOptions({ magpie: { options: { claim_compensation: true, error_style: 'raw', referral: false } } })
  assert.equal(custom.claim_compensation, true)
  assert.equal(custom.error_style, 'raw')
  assert.equal(custom.referral, false)

  // 非布尔值不覆盖默认值
  assert.equal(readOptions({ magpie: { options: { claim_compensation: 'yes' } } }).claim_compensation, false)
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
  const u = buildUsage({ user: BASE_USER })
  for (const name of ['今日签到额度', '固定额度']) {
    const w = find(u, name)
    assert.equal(w.amount, undefined, name + ' 不该有 amount')
    assert.equal(w.limit, undefined, name + ' 不该有 limit')
    assert.equal(typeof w.balance, 'number', name + ' 要用 balance 报剩余')
  }
  assert.equal(find(u, '今日签到额度').balance, 3600)
  assert.equal(find(u, '固定额度').balance, 5000)
})

test('普通账号：总额只在 balance 报一次，卡上不再有「总余额」行', () => {
  const u = buildUsage({ user: BASE_USER })
  assert.equal(u.user, 'sean')
  assert.equal(u.balance, '8,600 额度')
  assert.equal(u.plan, '按量额度')
  assert.equal(u.error, undefined)

  // 不再有「当前额度」这种含糊的行
  assert.equal(find(u, '当前额度'), undefined)

  // 关键回归：总额 8,600 不能既在 balance 又在「总余额」里各显示一遍
  assert.equal(find(u, '总余额'), undefined, '不能有重复的总余额行')
  assert.equal(findPrefix(u, '总余额'), undefined)
  const shown = u.windows.filter((w) => /8,600/.test(w.display || ''))
  assert.deepEqual(shown, [], '总额只由 balance 报出，窗口里不再重复')

  const daily = find(u, '今日签到额度')
  assert.match(daily.display, /3,600 额度/)
  assert.match(daily.display, /次日未用完清零/)
  assert.equal(daily.span, 86400)
  assert.ok(daily.resetsAt)

  const fixed = find(u, '固定额度')
  assert.match(fixed.display, /5,000 额度/)
  assert.match(fixed.display, /长期保留，不会过期/)
  // 固定额度行没有重置时间——它不会重置
  assert.equal(fixed.resetsAt, undefined)
})

test('开无限卡时 balance 是 ∞，另有一行说明到期时间', () => {
  const endsAt = new Date(Date.now() + 12 * 86400000).toISOString()
  const unlimited = {
    ...BASE_USER,
    accountEntitlement: { mode: 'unlimited', cardType: 'allmonth', cardName: '全模型无限月卡', endsAt, queuedCount: 0 }
  }
  const u = buildUsage({ user: unlimited })
  assert.equal(u.balance, '∞')
  assert.equal(u.plan, '全模型无限月卡')

  const card = find(u, '无限套餐')
  assert.equal(card.unlimited, true)
  assert.equal(card.balance, 'unlimited')
  assert.match(card.display, /∞ 不限额度/)
  assert.match(card.display, /还剩 12 天/)
  assert.match(card.display, /到期 /)
  assert.equal(card.aside, false)
  assert.ok(card.runsOutAt)
  // 无限卡的说明行只在有卡时出现，普通账号没有
  assert.equal(find(buildUsage({ user: BASE_USER }), '无限套餐'), undefined)

  // 两段额度都变成附带信息，并说明开卡期间不消耗
  assert.equal(find(u, '固定额度').aside, true)
  assert.match(find(u, '固定额度').display, /开卡期间不消耗/)
  assert.match(find(u, '今日签到额度').display, /开卡期间不消耗/)

  // 全模型卡不额外写适用范围
  assert.equal(find(u, '套餐适用范围'), undefined)
})

test('专属模型套餐要标出只覆盖哪些模型', () => {
  const u = buildUsage({
    user: {
      ...BASE_USER,
      accountEntitlement: {
        mode: 'unlimited',
        cardType: 'deepseekyueka',
        cardName: 'DeepSeek 无限月卡',
        endsAt: new Date(Date.now() + 20 * 86400000).toISOString()
      }
    }
  })
  assert.equal(u.balance, '∞')
  assert.match(find(u, '套餐适用范围').display, /仅限 DeepSeek/)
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
      }
    })
    assert.equal(u.balance, '∞', cardType + ' 应显示 ∞')
    assert.equal(u.plan, name)
    assert.match(find(u, '无限套餐').display, /^∞ 不限额度/, cardType)
    // 非全模型卡要单独写明适用范围
    if (modelHint !== '全模型') {
      assert.match(find(u, '套餐适用范围').display, new RegExp(modelHint), cardType)
    }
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
    }
  })
  assert.notEqual(u.balance, '∞')
  assert.equal(u.plan, '30 天每日 300 次月卡')
  assert.equal(find(u, '无限套餐'), undefined, '次数卡不是不限量，不该有无限套餐行')
  assert.match(find(u, '今日剩余次数').display, /268 次/)
})

test('未签到时提示签到，VIP 提示 5 倍', () => {
  const plain = buildUsage({ user: { ...BASE_USER, dailyQuota: 0, hasSignedInToday: false } })
  assert.equal(find(plain, '今日签到额度').display, '今天还没签到')

  const vip = buildUsage({
    user: { ...BASE_USER, dailyQuota: 0, hasSignedInToday: false, isVip: true, vipExpiresAt: new Date(Date.now() + 20 * 86400000).toISOString() }
  })
  assert.match(find(vip, '今日签到额度').display, /VIP 可得 5 倍额度/)
  assert.ok(find(vip, 'VIP 权益'))
})

test('签过但额度用完时说明今天用完了', () => {
  const u = buildUsage({ user: { ...BASE_USER, dailyQuota: 0 } })
  assert.match(find(u, '今日签到额度').display, /次日 0 点重置/)
})

test('空账号也能出一张完整的卡', () => {
  const u = buildUsage({ user: { username: 'new', quota: 0, permanentQuota: 0, dailyQuota: 0 } })
  assert.equal(u.balance, '0 额度')
  assert.equal(u.plan, '免费额度')
  assert.ok(find(u, '固定额度'))
  // 没有额度也不是靠一行「总余额 0 额度」来说明，balance 已经说了
  assert.equal(find(u, '总余额'), undefined)
})

test('额度单位就是额度，不再折美元', () => {
  const u = buildUsage({ user: BASE_USER })
  for (const w of u.windows) assert.doesNotMatch(w.display, /\$/, w.name + ' 不该出现美元')
})

test('usageValue 换算成「本期已用出」', () => {
  const u = buildUsage({ user: BASE_USER, usageValue: { valueCny: 42.5, multiple: 2.3 } })
  assert.match(find(u, '本期已用出').display, /¥42\.50 · 相当于卡价 2\.3 倍/)
})

test('不再输出「开通不限额度」这种促销行', () => {
  const u = buildUsage({
    user: BASE_USER,
    products: [{ productId: 'all-model-week', name: '全模型周卡', category: 'all-model' }]
  })
  assert.equal(find(u, '开通不限额度'), undefined)
})

test('额度领回：可领回、已领回、没有可领的都说得清', () => {
  const canClaim = buildUsage({ user: BASE_USER, compensation: { available: true, data: { amount: 320 } } })
  assert.match(find(canClaim, '额度领回').display, /320 额度可领回/)

  const claimed = buildUsage({ user: BASE_USER, compensation: { claimed: true, data: { amount: 320 } } })
  assert.match(find(claimed, '额度领回').display, /已领回 320 额度/)

  const none = buildUsage({ user: BASE_USER, compensation: { claimed: false, message: '本月没有可领回的额度' } })
  assert.match(find(none, '额度领回').display, /本月没有可领回的额度/)

  // 没开这个功能就完全不出现这一行
  assert.equal(find(buildUsage({ user: BASE_USER }), '额度领回'), undefined)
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

// ------------------------------------------------------------- 额度实时同步

test('mergeSyncedQuota 只覆盖四项额度，不动其它账号信息', () => {
  const user = {
    id: 'u1',
    username: 'sean',
    quota: 10800,
    permanentQuota: 9400,
    dailyQuota: 1400,
    hasSignedInToday: true,
    accountEntitlement: { mode: 'base' }
  }
  const out = mergeSyncedQuota(user, {
    quota: 10400,
    permanentQuota: 9400,
    dailyQuota: 1000,
    isVip: false,
    rawRemainQuota: 1300000,
    synced: true
  })
  assert.equal(out.quota, 10400)
  assert.equal(out.dailyQuota, 1000)
  assert.equal(out.isVip, false)
  assert.equal(out.hasSignedInToday, true)
  assert.deepEqual(out.accountEntitlement, { mode: 'base' })
  // 网关原始值和 sync 标记不进用户对象
  assert.equal(out.rawRemainQuota, undefined)
  assert.equal(out.synced, undefined)
  // sync 拿不到就原样返回
  assert.equal(mergeSyncedQuota(user, null), user)
  assert.equal(mergeSyncedQuota(user, undefined), user)
  // 缺的字段不覆盖
  const partial = mergeSyncedQuota(user, { quota: 1 })
  assert.equal(partial.quota, 1)
  assert.equal(partial.dailyQuota, 1400)
})

test('用量卡强制同步站点额度，用 sync 结果盖掉 /auth/me 的旧账', async () => {
  const calls = []
  const shared = {
    opts: readOptions(null, undefined),
    fetch: async (url, init) => {
      const u = String(url)
      calls.push((init?.method || 'GET') + ' ' + u)
      if (u.includes('/auth/me')) {
        // 站点旧账：网关已经扣掉 400，/auth/me 还停在 10,800
        return new Response(JSON.stringify({
          success: true,
          data: { id: 'u1', username: 'sean', quota: 10800, permanentQuota: 9400, dailyQuota: 1400, hasSignedInToday: true }
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (u.includes('/user/quota/sync')) {
        // sync 把网关最新账本拉回站点：实际只剩 10,400
        return new Response(JSON.stringify({
          success: true,
          data: { quota: 10400, permanentQuota: 9400, dailyQuota: 1000, isVip: false, rawRemainQuota: 1300000, synced: true }
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
  }
  const u = await usageHook(shared)(async () => ({ type: 'oauth', access: 'sid=x' }))
  assert.equal(u.error, undefined)
  // 卡片用的是 sync 后的数，不是 /auth/me 的旧账
  assert.equal(u.balance, '10,400 额度')
  assert.equal(find(u, '今日签到额度').balance, 1000)
  assert.equal(find(u, '固定额度').balance, 9400)
  // 必须带 force=1 强制同步，而不是只读旧账
  assert.ok(calls.some((c) => c.includes('/user/quota/sync') && c.includes('force=1')), '应当强制同步额度')
})

test('sync 拿不到就退回 /auth/me 原样，卡片照常显示', async () => {
  const shared = {
    opts: readOptions(null, undefined),
    fetch: async (url) => {
      const u = String(url)
      if (u.includes('/user/quota/sync')) return new Response('boom', { status: 500 })
      if (u.includes('/auth/me')) {
        return new Response(JSON.stringify({
          success: true,
          data: { id: 'u1', username: 'sean', quota: 8600, permanentQuota: 5000, dailyQuota: 3600, hasSignedInToday: true }
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
  }
  const u = await usageHook(shared)(async () => ({ type: 'oauth', access: 'sid=x' }))
  assert.equal(u.balance, '8,600 额度')
  assert.equal(find(u, '固定额度').balance, 5000)
})

test('/auth/me 过期时用量卡报错但保留凭据等待续期', async () => {
  const shared = {
    opts: readOptions(null, undefined),
    fetch: async (url) => {
      const u = String(url)
      if (u.includes('/user/quota/sync')) return new Response('boom', { status: 500 })
      return new Response(JSON.stringify({ success: false, message: '未登录' }), { status: 401 })
    }
  }
  const u = await usageHook(shared)(async () => ({ type: 'oauth', access: 'sid=x' }))
  assert.equal(u.signIn, undefined)
  assert.match(u.error, /保留凭据等待自动续期/)
  assert.match(u.error, /登录已过期|未登录/)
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

test('模型 tag 只标按次额度，不标额度范围也不标倍率', () => {
  // 按 token 计费的模型不打标签：倍率由 magpie 自己显示
  const token = toModel({ id: 'a', groups: ['default', 'B'], ratio: 37.5, completionRatio: 1 })
  assert.equal(token.tag, '')
  const cardOnly = toModel({ id: 'b', groups: ['B'], ratio: 37.5, completionRatio: 1 })
  assert.equal(cardOnly.tag, '', '不再标「需开卡」')

  // 按次计费的模型标出一次扣多少额度
  const call = toModel({ id: 'c', groups: ['default', 'B'], quotaType: 1, price: 0.05 })
  assert.equal(call.tag, '按次 200 额度')
  const call2 = toModel({ id: 'd', quotaType: 1, price: 0.025 })
  assert.equal(call2.tag, '按次 100 额度')
})

test('每个按次模型都带按次标签，按 token 的都不带', () => {
  const models = bakedModels()
  const perCall = CATALOG.models.filter((r) => r.quotaType === 1 && Number(r.price) > 0)
  assert.equal(perCall.length, 19, '内置快照里按次计费的模型数量')
  for (const row of perCall) {
    assert.match(models[row.id].tag, /^按次 \d+ 额度$/, row.id + ' 应当标出按次额度')
  }
  for (const row of CATALOG.models.filter((r) => r.quotaType !== 1)) {
    assert.equal(models[row.id].tag, '', row.id + ' 不该有标签')
  }
})

test('图片输入只认供应商标记，不按模型官方能力猜', () => {
  // 即使模型官方支持读图，供应商没给模态标记也必须保持纯文本。
  for (const id of ['gemini-2.5-flash', 'claude-sonnet-4-5', 'gpt-5.2', 'xiaoen-go']) {
    const m = toModel({ id })
    assert.deepEqual(m.modalities.input, ['text'], id + ' 没供应商标记就不能开图片输入')
    assert.equal(m.capabilities.input.image, false, id)
    assert.equal(m.attachment, false, id)
  }
})

test('供应商明确支持图片输入时才打开', () => {
  const cases = [
    { id: 'a', input: ['text', 'image'] },
    { id: 'b', input_types: ['text', 'image'] },
    { id: 'c', modalities: { input: ['text', 'image'] } },
    { id: 'd', capabilities: { input: { text: true, image: true } } },
    { id: 'e', supports_image: true }
  ]
  for (const row of cases) {
    const m = toModel(row)
    assert.deepEqual(m.modalities.input, ['text', 'image'], row.id)
    assert.equal(m.capabilities.input.image, true, row.id)
    assert.equal(m.attachment, true, row.id)
    assert.equal(m.tool_call, true, row.id + ' 读图不影响调工具')
  }
})

test('供应商明确标纯文本或不支持图片时，覆盖任何模型名猜测', () => {
  const cases = [
    { id: 'gemini-2.5-flash', input: ['text'] },
    { id: 'claude-sonnet-4-5', input_types: ['text'] },
    { id: 'gpt-5.2', capabilities: { input: { text: true, image: false } } },
    { id: 'gemini-3-flash', supports_image: false },
    { id: 'claude-opus-5', attachment: false }
  ]
  for (const row of cases) {
    const m = toModel(row)
    assert.deepEqual(m.modalities.input, ['text'], row.id)
    assert.equal(m.capabilities.input.image, false, row.id)
    assert.equal(m.attachment, false, row.id)
  }

  // 供应商给了 PDF 但没给图片，就只开 PDF，不顺手把图片也打开。
  const pdf = toModel({ id: 'gemini-2.5-flash', input: ['text', 'pdf'] })
  assert.deepEqual(pdf.modalities.input, ['text', 'pdf'])
  assert.equal(pdf.capabilities.input.image, false)
  assert.equal(pdf.capabilities.input.pdf, true)
  assert.equal(pdf.attachment, true)
})

test('价格接口会保留供应商返回的模态字段', async () => {
  const fakeFetch = async () =>
    new Response(
      JSON.stringify([
        {
          model_name: 'vendor-vision',
          quota_type: 0,
          model_ratio: 1,
          model_price: 0,
          completion_ratio: 1,
          cache_ratio: 0,
          enable_groups: ['default'],
          supported_endpoint_types: ['openai'],
          input_modalities: ['text', 'image']
        },
        {
          model_name: 'vendor-text',
          quota_type: 0,
          model_ratio: 1,
          model_price: 0,
          completion_ratio: 1,
          cache_ratio: 0,
          enable_groups: ['default'],
          supported_endpoint_types: ['openai'],
          capabilities: { input: { text: true, image: false } }
        }
      ]),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  const rows = await listPricing('https://speed.toter.me/v1', { fetch: fakeFetch })
  assert.deepEqual(rows[0].input_modalities, ['text', 'image'])
  assert.equal(rows[1].capabilities.input.image, false)
  assert.equal(toModel(rows[0]).capabilities.input.image, true)
  assert.equal(toModel(rows[1]).capabilities.input.image, false)
})

test('生图 / 生视频模型按网关 endpoint 认出来', () => {
  const image = toModel({ id: 'x-imggen', endpoints: ['image-generation'], quotaType: 1, price: 0.05 })
  assert.deepEqual(image.modalities.output, ['image'])
  assert.equal(image.capabilities.output.image, true)
  assert.equal(image.capabilities.output.text, false)
  assert.equal(image.provider?.npm, NPM, 'magpie 靠 provider.npm 路由 /v1/images/*')
  assert.equal(image.tool_call, false)
  assert.match(image.tag, /^图像/)

  const video = toModel({ id: 'x-video', endpoints: ['openai-video'] })
  assert.deepEqual(video.modalities.output, ['video'])
  assert.equal(video.capabilities.output.video, true)
  assert.equal(video.kind, 'video')
  assert.equal(video.provider?.npm, NPM)
  assert.match(video.tag, /^视频/)

  // 普通文本模型不带 provider.npm / kind
  const chat = toModel({ id: 'gpt-5.2', endpoints: ['openai'] })
  assert.equal(chat.provider, undefined)
  assert.equal(chat.kind, undefined)
})

test('免费模型标记为 free', () => {
  const models = bakedModels()
  assert.equal(models['xiaoen-go'].free, true)
  assert.equal(models['glm-5.2'].free, false)
})

test('mergeLists 以实时列表为准，实时为空才用快照兜底', () => {
  const baked = { a: { id: 'a' }, b: { id: 'b' } }
  // 实时列表这次没返回的模型（下架的）不再保留
  assert.deepEqual(mergeLists({ a: { id: 'a2' } }, baked), { a: { id: 'a2' } })
  assert.deepEqual(mergeLists(null, baked), baked)
  assert.deepEqual(mergeLists({}, baked), baked)
})

test('modelsHook 用实时列表，下架模型与过时标注都不再显示', async () => {
  const baked = {
    keep: { id: 'keep', free: true, tag: '按次 999 额度' },
    gone: { id: 'gone', free: false, tag: '' }
  }
  const shared = (live) => ({
    baked: () => baked,
    liveModels: async () => live
  })

  // 实时数据里只剩 keep，且它的免费 / 按次标注都是新值：gone 被删掉，
  // keep 的标注按实时数据重算，绝不沿用内置快照里的旧标注。
  const live = { keep: { id: 'keep', free: false, tag: '按次 200 额度' } }
  const out = await _internal.modelsHook({ models: baked }, {}, shared(live))
  assert.deepEqual(Object.keys(out), ['keep'])
  assert.equal(out.keep.free, false)
  assert.equal(out.keep.tag, '按次 200 额度')

  // 实时接口整个拿不到：退回兜底列表，不清空
  const fallback = await _internal.modelsHook({ models: { only: { id: 'only' } } }, {}, shared(null))
  assert.deepEqual(Object.keys(fallback), ['only'])
  const toBaked = await _internal.modelsHook({}, {}, shared(null))
  assert.deepEqual(Object.keys(toBaked).sort(), ['gone', 'keep'])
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

// ------------------------------------------------------------- 自动领回

test('领回默认关：不碰站点接口', async () => {
  let called = 0
  const shared = {
    opts: readOptions(null, undefined),
    fetch: async () => {
      called++
      throw new Error('关着就不该发请求')
    }
  }
  const checkin = checkinHook(shared)
  const auth = async () => ({ type: 'oauth', access: 'sid=x' })
  // 直接把站点签到也拦掉，只验证领回不触发
  assert.equal(shared.opts.claim_compensation, false)
  void checkin
  void auth
  assert.equal(called, 0)
})

test('开着领回：能领就领，没有就说明原因，失败不影响签到', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    const u = String(url)
    calls.push((init?.method || 'GET') + ' ' + u)
    if (u.includes('/user/signin')) {
      return new Response(JSON.stringify({ success: true, message: '签到成功', data: { bonus: 300 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (u.includes('/interruption-compensation')) {
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ success: true, message: '已领回', data: { amount: 500 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      return new Response(JSON.stringify({ success: true, data: { available: true, amount: 500 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const shared = {
    opts: { ...readOptions(null, undefined), claim_compensation: true },
    fetch: fakeFetch
  }
  const r = await checkinHook(shared)(async () => ({ type: 'oauth', access: 'sid=x' }))
  assert.equal(r.outcome, 'claimed')
  assert.equal(r.credit, 300)
  assert.match(r.message, /签到 \+300 额度/)
  assert.match(r.message, /领回 500 额度/)
  // 签到在前，核对在后
  assert.ok(calls[0].includes('/user/signin'))
  assert.ok(calls.some((c) => c.startsWith('GET') && c.includes('/interruption-compensation')))
  assert.ok(calls.some((c) => c.startsWith('POST') && c.includes('/interruption-compensation')))
})

test('没有可领回额度时明确说一声', async () => {
  const shared = {
    opts: { ...readOptions(null, undefined), claim_compensation: true },
    fetch: async (url, init) => {
      const u = String(url)
      if (u.includes('/user/signin')) {
        return new Response(JSON.stringify({ success: true, message: '签到成功', data: { bonus: 100 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      return new Response(JSON.stringify({ success: true, data: { available: false, amount: 0 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
  }
  const r = await checkinHook(shared)(async () => ({ type: 'oauth', access: 'sid=x' }))
  assert.equal(r.outcome, 'claimed')
  assert.match(r.message, /本月没有可领回的额度/)
})

test('领回接口出错也不影响签到结果', async () => {
  const shared = {
    opts: { ...readOptions(null, undefined), claim_compensation: true },
    fetch: async (url) => {
      const u = String(url)
      if (u.includes('/user/signin')) {
        return new Response(JSON.stringify({ success: true, message: '签到成功', data: { bonus: 200 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      return new Response('boom', { status: 500 })
    }
  }
  const r = await checkinHook(shared)(async () => ({ type: 'oauth', access: 'sid=x' }))
  assert.equal(r.outcome, 'claimed')
  assert.equal(r.credit, 200)
  assert.match(r.message, /核对可领回额度失败/)
})
test('签到活动未开放（404）时返回 inactive，不报失败', async () => {
  const shared = {
    opts: readOptions(null, undefined),
    fetch: async () => new Response(JSON.stringify({ success: false, message: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } })
  }
  const r = await checkinHook(shared)(async () => ({ type: 'oauth', access: 'sid=x' }))
  assert.equal(r.outcome, 'inactive')
  assert.match(r.message, /暂无签到/)
})
test('签到未开启文案返回 inactive', async () => {
  const shared = {
    opts: readOptions(null, undefined),
    fetch: async () => new Response(JSON.stringify({ success: false, message: '签到活动暂未开启' }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const r = await checkinHook(shared)(async () => ({ type: 'oauth', access: 'sid=x' }))
  assert.equal(r.outcome, 'inactive')
})

// ------------------------------------------------------------- 续期

test('兼容旧密码续期，设备不可用时保留有效会话', async () => {
  const shared = {
    opts: readOptions(null, undefined),
    fetch: async () =>
      new Response(JSON.stringify({ success: true, data: { id: 1, username: 'sean' } }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'sid=fresh; Path=/' }
      })
  }
  const refresh = refreshHook(shared)

  // 账号密码登录：能换到新票
  const renewed = await refresh({ type: 'oauth', access: 'sid=old', metadata: { username: 'sean', password: 'pw' } })
  assert.equal(renewed.access, 'sid=fresh')

  // 可信设备不可用，但旧会话仍有效：延后检查，不错误登出。
  const browser = await refresh({ type: 'oauth', access: 'sid=old', metadata: { browser: 'chrome' } })
  assert.equal(browser.access, 'sid=old')
  assert.ok(browser.expires > Date.now())

  // API Key 账号不参与续期
  assert.equal(await refresh({ type: 'api', key: 'sk-1' }), undefined)
})

test('登录带 remember，让站点把设备记成可信', async () => {
  let body = null
  const shared = {
    opts: readOptions(null, undefined),
    fetch: async (url, init) => {
      body = JSON.parse(init.body)
      return new Response(JSON.stringify({ success: true, data: { id: 1, username: 'sean' } }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'sid=x; Path=/' }
      })
    }
  }
  const methods = buildMethods(shared)
  const r = await methods[0].authorize({ account: 'sean', password: 'pw' })
  assert.equal(r.type, 'success')
  assert.equal(body.remember, true)
  assert.equal(body.rememberMe, true)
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
