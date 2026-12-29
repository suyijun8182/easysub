import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
const origin = 'https://example.test'
const html = (body) => new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })

async function worker(index = 'installed') {
  const handlers = {}
  const stores = new Map([['easysub-shell-v1', new Map()], ['other-app', new Map()]])
  const key = (req) => new URL(req.url || req, origin).href
  const caches = {
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map())
      const store = stores.get(name)
      return {
        addAll: async (urls) => urls.forEach((url) => store.set(key(url), url.startsWith('/assets/') ? new Response(url) : html(index))),
        // 真实后端带 Vary: Origin，入口脚本的 Origin 头与预存请求不同，只有 ignoreVary 才能命中。
        match: async (req, options) => typeof req === 'string' || options?.ignoreVary ? store.get(key(req))?.clone() : undefined,
        put: async (req, res) => store.set(key(req), res)
      }
    },
    async match(req) {
      for (const store of stores.values()) if (store.has(key(req))) return store.get(key(req)).clone()
    }
  }
  let response
  const self = {
    location: { origin }, clients: { claim() {} }, skipWaiting() {},
    addEventListener: (name, handler) => { handlers[name] = handler }
  }
  vm.runInNewContext(source, {
    self, caches, URL, fetch: async () => {
      if (!response) throw new Error('offline')
      return response
    }
  })
  async function fire(type, request) {
    const tasks = []
    let result
    handlers[type]({ request, waitUntil: (p) => tasks.push(p), respondWith: (p) => { result = p } })
    const res = await result
    await Promise.all(tasks)
    return res?.text()
  }
  await fire('install')
  await fire('activate')
  return {
    stores,
    get(path, reply, mode = 'same-origin', method = 'GET') {
      response = reply
      return fire('fetch', { url: key(path), mode, method })
    }
  }
}

test('the initial offline shell includes the current entry script and CSS before any second visit', async () => {
  const index = '<script src="/assets/index-new.js"></script><link rel="stylesheet" href="/assets/index-new.css">'
  const { get } = await worker(index)
  assert.equal(await get('/assets/index-new.js'), '/assets/index-new.js')
  assert.equal(await get('/assets/index-new.css'), '/assets/index-new.css')
})

test('activation removes the old shell while preserving unrelated caches', async () => {
  const { stores } = await worker()
  assert.equal(stores.has('easysub-shell-v1'), false)
  assert.equal(stores.has('other-app'), true)
  assert.equal(stores.size, 2)
})

test('navigation refreshes the offline index only with successful HTML', async () => {
  const { get } = await worker()
  assert.equal(await get('/', null, 'navigate'), 'installed')
  assert.equal(await get('/subscriptions', html('new'), 'navigate'), 'new')
  assert.equal(await get('/reports', new Response('error', { status: 500, headers: { 'content-type': 'text/html' } }), 'navigate'), 'error')
  assert.equal(await get('/download', new Response('file'), 'navigate'), 'file')
  assert.equal(await get('/calendar', null, 'navigate'), 'new')
})

test('only hashed assets are cache-first, other static files refresh and work offline', async () => {
  const { get } = await worker()
  assert.equal(await get('/assets/main-abc.js', new Response('js')), 'js')
  assert.equal(await get('/assets/main-abc.js', new Response('ignored')), 'js')
  assert.equal(await get('/manifest.webmanifest', new Response('manifest')), 'manifest')
  assert.equal(await get('/manifest.webmanifest'), 'manifest')
  await get('/index.html', new Response('wrong type'))
  assert.equal(await get('/', null, 'navigate'), 'installed')
})

test('API, uploaded files, cross-origin and non-GET requests bypass the worker', async () => {
  const { get } = await worker()
  for (const path of ['/api/users', '/static/icons/a.png', 'https://other.test/assets/test.js']) {
    assert.equal(await get(path, new Response('unexpected')), undefined)
  }
  assert.equal(await get('/write', new Response('unexpected'), 'same-origin', 'POST'), undefined)
})
