// 浏览器登录：用一个属于插件自己的 Chrome 配置目录，登一次，以后都免登录。
//
// 为什么不像 Kira 那样去读「你正开着的那个 Chrome」：
// Sean AI 的账号凭证是 HttpOnly 的会话 Cookie，网页里的 document.cookie 读不到，
// 还在别人的 User Data 里跟一堆扩展抢锁。所以这里反过来做——
// 插件带自己的 --user-data-dir 起一个 Chrome 窗口，你在里面登录一次，
// 插件用 DevTools 协议（CDP）把 Cookie 取出来，取完只关掉自己起的这个进程。
// 配置目录留着，下次直接就是登录状态。
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const COOKIE_DOMAIN = 'toter.me'

export function chromeCandidates(env = process.env, platform = process.platform) {
  const out = []
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA, env.APPDATA].filter(Boolean)
    for (const root of roots) {
      for (const rel of [
        ['Google', 'Chrome', 'Application', 'chrome.exe'],
        ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
        ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe']
      ]) out.push(join(root, ...rel))
    }
    return out
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    ]
  }
  return [
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
    '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/usr/bin/brave-browser'
  ]
}

/** 找到第一个装了的 Chromium 内核浏览器；SEAN_BROWSER_PATH / CHROME_PATH 优先。 */
export function findChrome(options = {}) {
  const exists = options.exists || existsSync
  const env = options.env || process.env
  const platform = options.platform || process.platform
  for (const key of ['SEAN_BROWSER_PATH', 'CHROME_PATH']) {
    const custom = env[key]
    if (!custom) continue
    const path = String(custom).replace(/^~(?=$|[\\/])/, homedir())
    if (exists(path)) return path
  }
  for (const path of chromeCandidates(env, platform)) if (exists(path)) return path
  return null
}

/** 插件自己的浏览器配置目录（登录状态存在这里）。 */
export function profileDir(home = homedir()) {
  return join(home, '.magpie-sean-auth', 'chrome-profile')
}

/** 挑一个空闲端口交给 Chrome 的调试接口。 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function getJson(url, timeoutMs = 1500) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) return null
    return await response.json()
  } catch {
    return null
  }
}

export function launchArgs(port, dir, url) {
  return [
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + dir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--start-maximized',
    '--new-window',
    url
  ]
}

/** 把 Chrome 拉起来（窗口是你的，但我们只关自己起的这个进程）。 */
export function launchBrowser({ chrome, port, dir, url, spawnImpl = spawn }) {
  const child = spawnImpl(chrome, launchArgs(port, dir, url), {
    stdio: 'ignore',
    windowsHide: false,
    detached: false
  })
  child?.on?.('error', () => {})
  return child
}

/** CDP 的一次请求：开 WebSocket、发一条、收一条、关掉。 */
export async function cdp(url, method, params = {}, timeoutMs = 5000) {
  const socket = new WebSocket(url)
  const id = 1
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { socket.close() } catch {}
      reject(new Error('CDP 超时'))
    }, timeoutMs)
    const done = (fn, value) => {
      clearTimeout(timer)
      try { socket.close() } catch {}
      fn(value)
    }
    socket.addEventListener('open', () => {
      try {
        socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        done(reject, error)
      }
    })
    socket.addEventListener('message', (event) => {
      let msg
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
      } catch {
        return
      }
      if (msg?.id !== id) return
      if (msg.error) done(reject, new Error(msg.error.message || 'CDP 报错'))
      else done(resolve, msg.result)
    })
    socket.addEventListener('error', () => done(reject, new Error('CDP 连接失败')))
  })
}

/** 等 Chrome 的调试接口就绪。 */
export async function waitForDevtools(port, { timeoutMs = 20000, pollMs = 250, get = getJson } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const info = await get('http://127.0.0.1:' + port + '/json/version', 1200)
    if (info?.webSocketDebuggerUrl) return info
    await sleep(pollMs)
  }
  return null
}

/** 从 CDP 的 Cookie 列表里挑出属于站点的那些，拼成 Cookie 头。 */
export function cookieHeaderOf(cookies, domain = COOKIE_DOMAIN) {
  const want = String(domain).toLowerCase()
  const jar = new Map()
  for (const cookie of cookies || []) {
    const d = String(cookie?.domain || '').toLowerCase().replace(/^\./, '')
    if (!d || !(d === want || d.endsWith('.' + want))) continue
    if (!cookie?.name) continue
    if (cookie.expires && cookie.expires > 0 && cookie.expires * 1000 < Date.now()) continue
    jar.set(cookie.name, String(cookie.value ?? ''))
  }
  return [...jar].map(([k, v]) => k + '=' + v).join('; ')
}

/**
 * 走一遍浏览器登录：起窗口 → 等你在里面登好 → 取 Cookie → 关掉自己起的窗口。
 * 取到的 Cookie 会被 takeCookie 验一次（拿 /api/auth/me 试），验过才算登录成功。
 */
export async function browserSignIn({
  signInUrl,
  takeCookie,
  home = homedir(),
  chrome,
  timeoutMs = 300000,
  pollMs = 1200,
  signal,
  onStatus,
  findChromeImpl = findChrome,
  freePortImpl = freePort,
  launchImpl = launchBrowser,
  waitImpl = waitForDevtools,
  cdpImpl = cdp,
  sleepImpl = sleep,
  mkdirImpl = mkdirSync,
  existsImpl = existsSync
} = {}) {
  const exe = chrome || findChromeImpl()
  if (!exe) {
    throw Object.assign(new Error('没找到 Chrome、Edge 或 Brave，请先装一个，或者改用 API Key 登录'), {
      code: 'no_browser'
    })
  }

  const dir = profileDir(home)
  try {
    if (!existsImpl(dir)) mkdirImpl(dir, { recursive: true })
  } catch {
    /* 建不出来就让 Chrome 自己抱怨 */
  }

  const port = await freePortImpl()
  const child = launchImpl({ chrome: exe, port, dir, url: signInUrl })
  onStatus?.({ stage: 'opened', browser: exe, port })

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    try { child?.kill?.() } catch {}
  }

  try {
    const info = await waitImpl(port)
    if (!info) throw new Error('浏览器起来了，但调试接口没响应，请再点一次登录')

    const deadline = Date.now() + timeoutMs
    let seen = ''
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('登录已取消')
      let cookies = []
      try {
        const r = await cdpImpl(info.webSocketDebuggerUrl, 'Storage.getCookies')
        cookies = r?.cookies || []
      } catch {
        // 窗口刚开、页面还在跳，忽略这一轮
        await sleepImpl(pollMs)
        continue
      }
      const header = cookieHeaderOf(cookies)
      if (header && header !== seen) {
        seen = header
        onStatus?.({ stage: 'cookie' })
        const accepted = await takeCookie?.(header)
        if (accepted) {
          return { cookie: header, user: accepted.user || null, browser: exe, keptWindow: false }
        }
      }
      await sleepImpl(pollMs)
    }
    throw new Error('还没拿到登录凭证。窗口给你留着，在里面登录好之后再点一次登录就行。')
  } finally {
    // 只关我们自己起的那个进程；配置目录留着，下次直接是登录状态
    close()
  }
}

export { COOKIE_DOMAIN, sleep }
