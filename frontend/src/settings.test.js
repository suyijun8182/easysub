import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { compileScript, parse } from '@vue/compiler-sfc'
import * as Vue from 'vue'
import { renderToString } from 'vue/server-renderer'

const source = await readFile(new URL('./views/Settings.vue', import.meta.url), 'utf8')
const { descriptor } = parse(source)
const { content } = compileScript(descriptor, { id: 'settings', genDefaultAs: 'Settings' })
const fail = async () => { throw { response: { data: { detail: 'request failed' } } } }

// 运行实际的 setup，替换网络和浏览器接口，并按卡片检查渲染结果。
function settings() {
  const api = { get: fail, post: fail, delete: fail }
  const auth = { user: { locale: 'en', theme: 'light', base_currency: 'USD', is_admin: true }, updateMe: fail }
  const storage = new Map([['locale', 'en']])
  const component = runInNewContext(content.slice(content.indexOf('const Settings =')) + '\nSettings', {
    ...Vue, api, useAuth: () => auth, icon: () => '', NotifyChannels: {}, ErrorBoundary: {},
    useI18n: () => ({ locale: Vue.ref('en'), t: key => key, te: () => true }),
    onMounted() {}, onUnmounted() {}, watch() {}, setTimeout() {}, clearTimeout() {},
    localStorage: { setItem: (key, value) => storage.set(key, value) },
    window: { confirm: () => true, location: { origin: 'https://example.test' } }
  })
  const state = { ...component.setup({}, { expose() {} }) }
  async function card(title) {
    const app = Vue.createSSRApp({ template: descriptor.template.content, setup: () => state })
    app.component('ErrorBoundary', { template: '<div />' })
    app.component('NotifyChannels', { template: '<div />' })
    const html = await renderToString(app)
    return html.match(/<section\b[\s\S]*?<\/section>/g).find(s => s.includes(title))
  }
  return { vm: Vue.proxyRefs(state), card, api, auth, storage }
}

test('failed language, theme and currency changes restore saved values and leave locale storage intact', async () => {
  const { vm, card, storage } = settings()
  for (const [field, change, value] of [
    ['locale', 'changeLocale', 'ru'], ['theme', 'changeTheme', 'dark'], ['baseCurrency', 'changeCurrency', 'EUR']
  ]) {
    const saved = vm[field]
    vm[field] = value
    await vm[change]()
    assert.equal(vm[field], saved)
    assert.equal(storage.get('locale'), 'en')
    assert.match(await card('settings.language'), /request failed/)
  }
})

test('a successful save becomes the rollback point, and failed rate loading does not undo saved currency', async () => {
  const { vm, auth, storage, card } = settings()
  auth.updateMe = async patch => Object.assign(auth.user, patch)
  vm.locale = 'ru'
  await vm.changeLocale()
  vm.baseCurrency = 'EUR'
  await vm.changeCurrency()
  assert.equal(vm.baseCurrency, 'EUR')
  assert.match(await card('settings.rateTable'), /request failed/)
  assert.doesNotMatch(await card('settings.language'), /request failed/)
  auth.updateMe = fail
  vm.locale = 'zh'
  await vm.changeLocale()
  assert.equal(vm.locale, 'ru')
  assert.equal(storage.get('locale'), 'ru')
})

test('reminder, token, update and rate failures stay in their cards without stale success messages', async () => {
  const { vm, api, card } = settings()
  await vm.savePrefs()
  assert.match(await card('remind.title'), /request failed/)
  await vm.loadTokens()
  assert.match(await card('sec.title'), /request failed/)
  api.get = async () => ({ data: [] })
  await vm.loadTokens()
  assert.doesNotMatch(await card('sec.title'), /request failed/)
  await vm.revokeToken(1)
  assert.match(await card('sec.title'), /request failed/)
  api.get = fail
  vm.upd = { latest: '1' }
  await vm.checkUpdate(true)
  assert.match(await card('upd.title'), /upd.failed|request failed/)
  assert.doesNotMatch(await card('upd.title'), /upd.isLatest/)
  api.post = async () => ({ data: { ok: true } })
  await vm.refreshRates()
  assert.match(await card('settings.rateTable'), /request failed/)
  assert.doesNotMatch(await card('settings.rateTable'), /settings.ratesUpdated/)
})

test('backup failure leaves calendar feedback alone and a failed reset never claims success', async () => {
  const { vm, card, api } = settings()
  vm.calUrl = 'https://example.test/old'
  await vm.runAutoBackup()
  assert.match(await card('autobk.title'), /request failed/)
  assert.doesNotMatch(await card('cal.title'), /request failed/)
  await vm.resetCal()
  assert.equal(vm.calUrl, 'https://example.test/old')
  assert.match(await card('cal.title'), /request failed/)
  assert.doesNotMatch(await card('cal.title'), /cal.resetOk/)
  api.get = async () => ({ data: { path: '/new' } })
  await vm.resetCal()
  assert.equal(vm.calUrl, 'https://example.test/new')
  assert.match(await card('cal.title'), /cal.resetOk/)
})

test('token list retry only retries a failed read and preserves a successfully created token', async () => {
  const { vm, card, api } = settings()
  api.get = async () => ({ data: [] })
  await vm.loadTokens()
  vm.newTokenName = 'test'
  await vm.createToken()
  assert.match(await card('sec.title'), /request failed/)
  assert.doesNotMatch(await card('sec.title'), /common.retry/)
  api.post = async () => ({ data: { token: 'one-time-value' } })
  api.get = async () => { throw Error('offline') }
  await vm.createToken()
  const html = await card('sec.title')
  assert.match(html, /one-time-value/)
  assert.match(html, /common.loadFailed/)
  assert.match(html, /common.retry/)
  api.get = async () => ({ data: [{ id: 1, name: 'test' }] })
  await vm.loadTokens()
  assert.equal(vm.tokens.length, 1)
  assert.doesNotMatch(await card('sec.title'), /common.loadFailed/)
})
