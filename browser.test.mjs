// 浏览器登录的离线测试：不启动任何浏览器，也不连网。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  COOKIE_DOMAIN,
  browserSignIn,
  chromeCandidates,
  cookieHeaderOf,
  findChrome,
  freePort,
  launchArgs,
  profileDir
} from './browser.mjs'

test('浏览器候选路径按平台给出', () => {
  const win = chromeCandidates({ PROGRAMFILES: 'C:\\Program Files' }, 'win32')
  assert.ok(win.length > 0)
  assert.ok(win.every((p) => p.endsWith('.exe')))
  assert.ok(win.some((p) => /chrome\.exe$/i.test(p)))
  assert.ok(win.some((p) => /msedge\.exe$/i.test(p)))

  const mac = chromeCandidates({}, 'darwin')
  assert.ok(mac.some((p) => p.includes('Google Chrome')))
  assert.ok(mac.some((p) => p.includes('Microsoft Edge')))

  const linux = chromeCandidates({}, 'linux')
  assert.ok(linux.includes('/usr/bin/google-chrome'))
})

test('findChrome 认环境变量覆盖，再回落候选路径', () => {
  const env = { SEAN_BROWSER_PATH: '/custom/chrome', CHROME_PATH: '/other/chrome' }
  assert.equal(findChrome({ env, platform: 'linux', exists: (p) => p === '/custom/chrome' }), '/custom/chrome')
  // 第一个不存在就试第二个
  assert.equal(findChrome({ env, platform: 'linux', exists: (p) => p === '/other/chrome' }), '/other/chrome')
  // 都没有就试候选
  assert.equal(findChrome({ env: {}, platform: 'linux', exists: (p) => p === '/usr/bin/chromium' }), '/usr/bin/chromium')
  // 一个都没有
  assert.equal(findChrome({ env: {}, platform: 'linux', exists: () => false }), null)
})

test('配置目录在 home 下，且是插件自己的', () => {
  const dir = profileDir('/home/u')
  assert.match(dir, /\.magpie-sean-auth/)
  assert.match(dir, /chrome-profile$/)
})

test('启动参数用独立配置目录和调试端口', () => {
  const args = launchArgs(9222, '/p', 'https://go.toter.me/login')
  assert.ok(args.includes('--remote-debugging-port=9222'))
  assert.ok(args.includes('--user-data-dir=/p'))
  assert.ok(args.includes('--no-first-run'))
  assert.equal(args[args.length - 1], 'https://go.toter.me/login')
})

test('Cookie 头只留 toter.me 的，同名后者覆盖前者', () => {
  const cookies = [
    { name: 'sid', value: 'a1', domain: '.toter.me' },
    { name: 'other', value: 'x', domain: '.example.com' },
    { name: 'go', value: 'b2', domain: 'go.toter.me' },
    { name: 'sid', value: 'a9', domain: 'toter.me' }
  ]
  assert.equal(cookieHeaderOf(cookies), 'sid=a9; go=b2')
})

test('过期 Cookie 丢掉，没有域的丢掉', () => {
  const cookies = [
    { name: 'old', value: '1', domain: '.toter.me', expires: 1 },
    { name: 'fresh', value: '2', domain: '.toter.me', expires: Date.now() / 1000 + 3600 },
    { name: 'session', value: '3', domain: '.toter.me', expires: -1 },
    { name: 'nodomain', value: '4' }
  ]
  assert.equal(cookieHeaderOf(cookies), 'fresh=2; session=3')
})

test('空输入不炸', () => {
  assert.equal(cookieHeaderOf([]), '')
  assert.equal(cookieHeaderOf(null), '')
  assert.equal(cookieHeaderOf([{ value: 'x', domain: '.toter.me' }]), '')
})

test('freePort 给出一个可用的端口号', async () => {
  const port = await freePort()
  assert.equal(typeof port, 'number')
  assert.ok(port > 0 && port < 65536)
})

test('没装浏览器时给出可读的中文错误', async () => {
  await assert.rejects(
    () => browserSignIn({ signInUrl: 'https://go.toter.me/login', findChromeImpl: () => null }),
    (error) => {
      assert.equal(error.code, 'no_browser')
      assert.match(error.message, /没找到 Chrome/)
      return true
    }
  )
})

test('调试接口起不来时明确报错，且不留下进程', async () => {
  let killed = false
  await assert.rejects(
    () =>
      browserSignIn({
        signInUrl: 'https://go.toter.me/login',
        findChromeImpl: () => '/fake/chrome',
        freePortImpl: async () => 1234,
        launchImpl: () => ({ kill: () => { killed = true } }),
        waitImpl: async () => null,
        mkdirImpl: () => {},
        existsImpl: () => true
      }),
    /调试接口没响应/
  )
  assert.equal(killed, true, '出错也要关掉自己起的进程')
})

test('拿到能验通的 Cookie 就成功，并关掉窗口', async () => {
  let killed = false
  let seen = null
  const result = await browserSignIn({
    signInUrl: 'https://go.toter.me/login',
    findChromeImpl: () => '/fake/chrome',
    freePortImpl: async () => 1234,
    launchImpl: () => ({ kill: () => { killed = true } }),
    waitImpl: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:1234/devtools/browser/x' }),
    cdpImpl: async () => ({ cookies: [{ name: 'sid', value: 'abc', domain: '.toter.me' }] }),
    takeCookie: async (cookie) => {
      seen = cookie
      return { user: { username: 'sean' } }
    },
    mkdirImpl: () => {},
    existsImpl: () => true,
    sleepImpl: async () => {}
  })
  assert.equal(seen, 'sid=abc')
  assert.equal(result.cookie, 'sid=abc')
  assert.deepEqual(result.user, { username: 'sean' })
  assert.equal(killed, true, '成功也要关掉自己起的窗口')
})

test('Cookie 验不过就继续等，直到超时', async () => {
  let attempts = 0
  await assert.rejects(
    () =>
      browserSignIn({
        signInUrl: 'https://go.toter.me/login',
        findChromeImpl: () => '/fake/chrome',
        freePortImpl: async () => 1234,
        launchImpl: () => ({ kill: () => {} }),
        waitImpl: async () => ({ webSocketDebuggerUrl: 'ws://x' }),
        cdpImpl: async () => ({ cookies: [{ name: 'sid', value: 'nope', domain: '.toter.me' }] }),
        takeCookie: async () => {
          attempts++
          return null // 验不过
        },
        timeoutMs: 60,
        pollMs: 1,
        mkdirImpl: () => {},
        existsImpl: () => true,
        sleepImpl: async () => {}
      }),
    /还没拿到登录凭证/
  )
  assert.ok(attempts >= 1)
})

test('取消时立刻停下', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () =>
      browserSignIn({
        signInUrl: 'https://go.toter.me/login',
        findChromeImpl: () => '/fake/chrome',
        freePortImpl: async () => 1234,
        launchImpl: () => ({ kill: () => {} }),
        waitImpl: async () => ({ webSocketDebuggerUrl: 'ws://x' }),
        cdpImpl: async () => ({ cookies: [] }),
        signal: controller.signal,
        mkdirImpl: () => {},
        existsImpl: () => true,
        sleepImpl: async () => {}
      }),
    /登录已取消/
  )
})

test('CDP 取不到 Cookie 时继续轮询而不是直接失败', async () => {
  let calls = 0
  const result = await browserSignIn({
    signInUrl: 'https://go.toter.me/login',
    findChromeImpl: () => '/fake/chrome',
    freePortImpl: async () => 1234,
    launchImpl: () => ({ kill: () => {} }),
    waitImpl: async () => ({ webSocketDebuggerUrl: 'ws://x' }),
    cdpImpl: async () => {
      calls++
      if (calls < 3) throw new Error('页面还在跳')
      return { cookies: [{ name: 'sid', value: 'ok', domain: '.toter.me' }] }
    },
    takeCookie: async () => ({ user: {} }),
    mkdirImpl: () => {},
    existsImpl: () => true,
    sleepImpl: async () => {}
  })
  assert.equal(result.cookie, 'sid=ok')
  assert.ok(calls >= 3)
})

test('域常量就是站点域', () => {
  assert.equal(COOKIE_DOMAIN, 'toter.me')
})
