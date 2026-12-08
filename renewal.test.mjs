import { test } from 'node:test'
import assert from 'node:assert/strict'
import plugin, { _internal } from './index.mjs'
import { sessionExpires, SESSION_CHECK_MS } from './api.mjs'
const json = (data, cookie) => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json', ...(cookie ? { 'set-cookie': cookie } : {}) } })

test('Cookie Max-Age 优先且检查期限有限', () => {
  assert.equal(sessionExpires(['sid=x; Max-Age=600'], 1000), 601000)
  assert.equal(sessionExpires([], 1000), 1000 + SESSION_CHECK_MS)
  assert.equal(sessionExpires(['sid=x; Max-Age=900000'], 1000), 1000 + SESSION_CHECK_MS)
})
test('账号登录结果能被 Magpie 存为 OAuth 并触发续期，不保存密码', async () => {
  const p = await plugin({ fetch: async () => json({success:true,data:{username:'sean'}}, 'sid=x; Max-Age=1200') })
  const result = await p.auth.methods[0].authorize({account:'sean',password:'secret'})
  assert.equal(result.refresh, '')
  assert.ok(result.expires > Date.now())
  assert.equal(result.metadata.password, undefined)
  assert.ok(p.auth.refreshLead > 0)
  assert.equal(p.auth.keepAlive, true)
})
test('浏览器登录保存有限到期且不读取密码', async () => {
  const p = await plugin({}, { browserModule: { findChrome: () => 'chrome', browserSignIn: async () => ({cookie:'sid=x',user:{username:'sean'}}) } })
  const start = await p.auth.methods[1].authorize()
  const result = await start.callback()
  assert.equal(result.refresh, '')
  assert.ok(result.expires > Date.now())
  assert.equal(result.metadata.password, undefined)
})
test('可信设备 Cookie 可静默恢复过期会话且更新密钥', async () => {
  const calls = []
  const shared = {fetch:async (url, init) => {
    calls.push([url, init])
    if (url.endsWith('/remembered-login')) return json({success:true,data:{available:true,username:'sean'}})
    if (url.endsWith('/continue')) return json({success:true}, 'sid=new; Max-Age=1800')
    assert.match(init.headers.get('cookie'), /device=trusted/)
    assert.match(init.headers.get('cookie'), /sid=new/)
    return json({success:true,data:{username:'sean',apiKey:'sk-new'}})
  }}
  const result = await _internal.refreshHook(shared)({type:'oauth',access:'sid=old; device=trusted',metadata:{username:'sean',apiKey:'sk-old'}})
  assert.match(result.access, /sid=new/)
  assert.equal(result.metadata.apiKey, 'sk-new')
  assert.equal(result.metadata.cookie, result.access)
  assert.ok(result.expires > Date.now())
  assert.equal(calls.length, 3)
})
test('临时网络/401续期失败不自行标记 expired，也不修改原凭据', async () => {
  const auth = {type:'oauth',access:'sid=x',metadata:{username:'sean'}}
  const shared = {fetch:async () => new Response(JSON.stringify({success:false,message:'未登录'}),{status:401})}
  await assert.rejects(_internal.refreshHook(shared)(auth), error => error.signIn !== 'expired')
  assert.equal(auth.access, 'sid=x')
})
test('旧版 expires=0 凭据迁移调度并保存完整账号，不要求重新登录', async () => {
  let saved
  const auth = {type:'oauth',access:'sid=x',expires:0,metadata:{username:'sean',apiKey:'sk-x'}}
  const p = await plugin({client:{auth:{set:async value => {saved=value}}}})
  const options = await p.auth.loader(async () => auth)
  assert.equal(options.apiKey, 'sk-x')
  assert.equal(saved.path.id, 'sean')
  assert.ok(saved.body.expires > Date.now())
  assert.equal(saved.body.metadata.username, 'sean')
  assert.equal(auth.expires, 0)
})
test('可信设备返回不同账号时拒绝替换', async () => {
  const shared = {fetch:async (url) => url.endsWith('/remembered-login') ? json({success:true,data:{available:true}}) : url.endsWith('/continue') ? json({success:true},'sid=new') : json({success:true,data:{username:'other'}})}
  await assert.rejects(_internal.refreshHook(shared)({type:'oauth',access:'sid=x',metadata:{username:'sean'}}), /账号不匹配/)
})
