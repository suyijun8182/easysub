// 省心订阅 EasySub — 简易 Service Worker：缓存应用外壳，支持安装与离线打开。
// 只缓存静态资源；API 请求一律走网络（不缓存动态数据）。
const CACHE = 'easysub-shell-v2'
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png']

// 后端的 CORS 中间件会加 Vary: Origin，而 <script crossorigin> 会带 Origin 头。
// 这里只处理同源文件，忽略 Vary，否则预存的入口永远匹配不上，断网时白屏。
const MATCH = { ignoreVary: true }

self.addEventListener('install', (e) => {
  e.waitUntil(installShell())
})

async function installShell() {
  const cache = await caches.open(CACHE)
  await cache.addAll(SHELL)
  // 首次打开时，入口资源可能在 SW 接管前已经下载。安装时预存 Vite 的带哈希入口。
  const index = await cache.match('/index.html')
  const html = await index.text()
  const entries = [...html.matchAll(/(?:src|href)=["'](\/assets\/[\w.-]+\.(?:js|css))["']/g)]
  if (entries.length) await cache.addAll(entries.map(match => match[1]))
  await self.skipWaiting()
}

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('easysub-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  const url = new URL(req.url)
  if (req.method !== 'GET' || url.origin !== self.location.origin ||
      url.pathname.startsWith('/api/') || url.pathname.startsWith('/static/')) return
  e.respondWith(serve(req, url.pathname))
})

async function serve(req, path) {
  const navigation = req.mode === 'navigate'
  const key = navigation ? '/index.html' : req
  const cache = await caches.open(CACHE).catch(() => null)
  // 只有带哈希的构建资源优先读缓存。导航和其他文件仅在断网时回退。
  if (!navigation && path.startsWith('/assets/')) {
    const hit = await cache?.match(req, MATCH)
    if (hit) return hit
  }
  let response
  try {
    response = await fetch(req)
  } catch (error) {
    const hit = await cache?.match(key, MATCH)
    if (hit) return hit
    throw error
  }
  const shell = navigation || path === '/index.html' || path === '/'
  if (cache && response.ok && (!shell || /^text\/html(?:;|$)/i.test(response.headers.get('content-type') || ''))) {
    // 等写入完成再结束事件；缓存空间不足不影响本次网络响应。
    await cache.put(key, response.clone()).catch(() => {})
  }
  return response
}
