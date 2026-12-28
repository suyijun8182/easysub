import test from 'node:test'
import assert from 'node:assert/strict'
import { createLocal } from './local.js'
import { createPreviewStore } from '../android-preview/store.js'
function fixture(extra = []) {
  let saved, seq = 0
  const records = {}, changes = [], receipts = new Map()
  const add = (kind, data, readonly = false) => { const row = { id: crypto.randomUUID(), kind, data, readonly, version: 1, seq: ++seq, deleted: false }; records[row.id] = row; changes.push(structuredClone(row)); return row }
  add('categories', { name: '视频', icon: '🎬', is_system: true, sort: 0 }, true)
  add('currencies', { code: 'CNY', name: '人民币', symbol: '¥', is_custom: false, rate_base: 'CNY', rate_to_base: 1 }, true)
  add('preferences', { base_currency: 'CNY', monthly_budget: 100, category_order: [], notify_settings: {} })
  add('notification-config', {})
  for (const item of extra) add(item.kind, item.data)
  const caps = { protocol: 1, epoch: crypto.randomUUID(), account_id: 1, username: 'alice', exchange_base: 'CNY', max_batch: 100 }
  let offline = false
  const transport = {
    login: async () => ({ access_token: 'access', refresh_token: 'refresh' }),
    capabilities: async () => { if (offline) throw new Error('offline'); return caps },
    changes: async (_, cursor) => ({ epoch: caps.epoch, changes: structuredClone(changes.filter(r => r.seq > cursor)), next_cursor: seq, has_more: false }),
    push: async ({ operations }) => ({ epoch: caps.epoch, results: operations.map(op => {
      if (receipts.has(op.op_id)) return receipts.get(op.op_id)
      const record = { id: op.id, kind: op.kind, data: structuredClone(op.data), version: (records[op.id]?.version || 0) + 1, seq: ++seq, deleted: op.deleted, readonly: false }
      records[op.id] = record; changes.push(structuredClone(record)); const result = { op_id: op.op_id, status: 'applied', record }; receipts.set(op.op_id, result); return result
    }) })
  }
  return { storage: { load: async () => saved && structuredClone(saved), save: async value => { saved = structuredClone(value) } }, transport: () => transport, candidate: { server: 'https://example.com', username: 'alice', account_id: 1, tokens: {}, caps }, records, add, bump(row, data) { row.version++; row.seq = ++seq; row.data = data; changes.push(structuredClone(row)) }, offline(value) { offline = value }, get saved() { return saved } }
}
test('Android full subscription form edits keep derived fields out of storage and sync', async () => {
  const f = fixture(), store = createPreviewStore(), local = await createLocal(store, f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  await local.request('post', '/api/subscriptions', { name: 'Phone', amount: 12, family_members: ['Alice'] })
  await local.sync()
  const [row] = await local.request('get', '/api/subscriptions')
  assert.equal(row.amount_in_base, 12)
  const form = { ...row, family_members: [...row.family_members, 'Bob'], amount: 15, trial_end: null, cancel_by: null }
  const saved = await local.request('put', '/api/subscriptions/' + row.id, form)
  assert.equal(saved.amount_in_base, 15)
  assert.ok(!Object.hasOwn(f.saved.local.subscriptions[0], 'amount_in_base'))
  await local.sync()
  const remote = Object.values(f.records).find(r => r.kind === 'subscriptions').data
  assert.deepEqual(remote.family_members, ['Alice', 'Bob'])
  assert.equal(remote.amount, 15)
  assert.deepEqual(Object.keys(remote).sort(), [
    'billing_anchor_day', 'name', 'plan', 'icon', 'url', 'notes', 'remark', 'ipv4', 'ipv6', 'category_id',
    'payment_method_id', 'bundle_id', 'amount', 'currency', 'billing_type', 'cycle', 'cycle_count', 'start_date',
    'next_renewal_date', 'end_date', 'is_active', 'auto_renew', 'show_in_calendar', 'family_members',
    'remind_days_before', 'trial_end', 'cancel_by', 'card_last4', 'card_expiry', 'last_renewed_at', 'created_at', 'sort'
  ].sort())
})

test('Android shared settings form sends only the fields for each entity', async () => {
  const f = fixture(), store = createPreviewStore(), local = await createLocal(store, f.storage, () => {}, f.transport)
  const form = { name: 'Custom', icon: 'X', color: '#12805c', sort: 2, note: 'note', code: 'PTS', symbol: 'P', rate_to_base: 3 }
  for (const kind of ['categories', 'payment-methods', 'bundles', 'currencies']) await local.request('post', '/api/' + kind, form)
  assert.ok(!Object.hasOwn(store.state.categories.at(-1), 'symbol'))
  const table = await local.request('get', '/api/currencies/rate-table')
  await local.request('put', '/api/currencies/PTS', table.items.find(r => r.code === 'PTS'))
  assert.ok(!Object.hasOwn(store.state.currencies.at(-1), 'per_unit_in_base'))
  await local.connect(f.candidate)
  const data = kind => Object.values(f.records).find(r => r.kind === kind && r.data.name === 'Custom').data
  assert.deepEqual(data('categories'), { name: 'Custom', icon: 'X', color: '#12805c', sort: 2 })
  assert.deepEqual(data('payment-methods'), { name: 'Custom', icon: 'X' })
  assert.deepEqual(data('bundles'), { name: 'Custom', note: 'note' })
  assert.deepEqual(data('currencies'), { name: 'Custom', code: 'PTS', symbol: 'P', rate_base: 'CNY', rate_to_base: 3 })
})

test('upgrade repairs dirty local, pending, in-flight and rejected edits without dropping newer changes', async () => {
  const f = fixture(), local = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  for (const name of ['pending', 'inflight', 'rejected', 'conflict']) await local.request('post', '/api/subscriptions', { name })
  const { sync, local: state } = f.saved
  for (const row of state.subscriptions) row.amount_in_base = 0
  const [pending, inflight, rejected, conflict] = Object.values(sync.pending)
  for (const op of Object.values(sync.pending)) op.data.amount_in_base = 0
  sync.inflight = [structuredClone(inflight)]
  inflight.op_id = crypto.randomUUID()
  inflight.data.notes = 'newer offline change'
  sync.conflicts[rejected.id] = { local: structuredClone(rejected), server: null, error: 'INVALID_DATA' }
  sync.conflicts[conflict.id] = { local: structuredClone(conflict), server: { version: 3, data: { name: 'web' } } }
  const store = createPreviewStore(), upgraded = await createLocal(store, f.storage, () => {}, f.transport)
  assert.ok(store.state.subscriptions.every(row => !Object.hasOwn(row, 'amount_in_base')))
  await upgraded.sync()
  for (const op of [pending, inflight, rejected]) {
    assert.equal(f.records[op.id].data.name, op.data.name)
    assert.ok(!Object.hasOwn(f.records[op.id].data, 'amount_in_base'))
    assert.equal(f.records[op.id].version, 1)
  }
  assert.equal(f.records[inflight.id].data.notes, 'newer offline change')
  assert.deepEqual(Object.keys(upgraded.status.pending), [conflict.id])
  assert.equal(upgraded.status.conflicts[conflict.id].server.data.name, 'web')
  await upgraded.resolve(conflict.id, 'local')
  assert.ok(!Object.hasOwn(f.records[conflict.id].data, 'amount_in_base'))
})

test('upgrade retries rejected settings and the subscriptions blocked by their references', async () => {
  const f = fixture(), local = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  const category = await local.request('post', '/api/categories', { name: 'Travel' })
  await local.request('post', '/api/subscriptions', { name: 'SIM', category_id: category.id })
  await local.request('patch', '/api/me', { category_order: [category.id] })
  const { sync } = f.saved
  const [cat, sub, prefs] = Object.values(sync.pending)
  Object.assign(cat.data, { note: '', code: '', symbol: '', rate_to_base: 1 })
  for (const op of [cat, sub, prefs]) {
    sync.conflicts[op.id] = { local: structuredClone(op), server: sync.records[op.id] || null, error: 'INVALID_DATA' }
  }
  delete sync.pending[cat.id]
  const upgraded = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  assert.deepEqual(upgraded.status.conflicts, {})
  assert.equal(Object.keys(upgraded.status.pending)[0], cat.id)
  for (const op of [cat, sub, prefs]) assert.notEqual(upgraded.status.pending[op.id].op_id, op.op_id)
  await upgraded.sync()
  assert.deepEqual(f.records[cat.id].data, { name: 'Travel' })
  assert.equal(f.records[sub.id].data.category_id, cat.id)
  assert.deepEqual(f.records[prefs.id].data.category_order, [cat.id])
})

test('upgrade requeues an in-flight subscription after its new invalid category, preserving unrelated receipts', async () => {
  const f = fixture(), local = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  const category = await local.request('post', '/api/categories', { name: 'Business' })
  await local.request('post', '/api/subscriptions', { name: 'Taxi', category_id: category.id })
  await local.request('post', '/api/subscriptions', { name: 'Personal' })
  const { sync } = f.saved
  const [cat, sub, unrelated] = Object.values(sync.pending)
  cat.data.note = ''
  sync.inflight = structuredClone([cat, sub, unrelated])
  const upgraded = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  assert.deepEqual(upgraded.status.inflight, [unrelated])
  assert.notEqual(upgraded.status.pending[sub.id].op_id, sub.op_id)
  await upgraded.sync()
  assert.equal(f.records[sub.id].data.category_id, cat.id)
  assert.equal(f.records[unrelated.id].version, 1)
})

test('upgrade defers in-flight references to a category rejected in an earlier batch', async () => {
  const f = fixture(), local = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  const category = await local.request('post', '/api/categories', { name: 'Travel' })
  await local.request('post', '/api/subscriptions', { name: 'SIM', category_id: category.id })
  await local.request('patch', '/api/me', { category_order: [category.id] })
  await local.request('post', '/api/subscriptions', { name: 'Other' })
  const { sync } = f.saved
  const [cat, sub, prefs, other] = Object.values(sync.pending)
  // 0.3.2 saved the whole settings form, then sent the remaining edits without the rejected category.
  Object.assign(cat.data, { note: '', code: '', symbol: '', rate_to_base: 1, is_system: false, is_custom: true })
  sync.conflicts[cat.id] = { local: structuredClone(cat), server: null, error: '数据格式、字段或关联无效，未应用该操作' }
  sync.inflight = structuredClone([sub, prefs, other])
  f.offline(true)
  const restart = () => createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  const interrupted = { ...f.storage, save: async () => { throw new Error('interrupted') } }
  await assert.rejects(createLocal(createPreviewStore(), interrupted, () => {}, f.transport), /interrupted/)
  const upgraded = await restart()
  assert.deepEqual(upgraded.status.inflight, [other])
  for (const op of [cat, sub, prefs]) assert.notEqual(upgraded.status.pending[op.id].op_id, op.op_id)
  const repaired = structuredClone(f.saved)
  const resumed = await restart()
  assert.deepEqual(f.saved, repaired)
  f.offline(false)
  await resumed.sync()
  assert.deepEqual(resumed.status.conflicts, {})
  assert.deepEqual(resumed.status.pending, {})
  assert.equal(f.records[sub.id].data.category_id, cat.id)
  assert.deepEqual(f.records[prefs.id].data.category_order, [cat.id])
  assert.equal(f.records[other.id].version, 1)
})

test('upgrade uploads a newer local icon while replaying the original receipt', async () => {
  const f = fixture(), local = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  const row = await local.request('post', '/api/subscriptions', { name: 'Phone' })
  const transport = f.transport(), push = transport.push
  transport.push = async batch => { await push(batch); throw new Error('lost reply') }
  await assert.rejects(local.sync(), /lost reply/)
  const [sent] = f.saved.sync.inflight
  await local.request('put', '/api/subscriptions/' + row.id, { ...row, icon: 'data:image/png;base64,iVBORw0KGgo=' })
  const [edit] = Object.values(f.saved.sync.pending)
  edit.data.amount_in_base = 0
  transport.push = push
  transport.request = async path => {
    if (path === '/api/icons/upload') return { url: '/static/icons/phone.png' }
    throw new Error('no cached icon')
  }
  const upgraded = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  assert.deepEqual(upgraded.status.inflight, [sent])
  await upgraded.sync()
  assert.equal(f.records[sent.id].data.icon, '/static/icons/phone.png')
  assert.equal(f.records[sent.id].version, 2)
})

test('editing a repaired subscription offline sends its new bundle before the subscription', async () => {
  const f = fixture(), local = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  const row = await local.request('post', '/api/subscriptions', { name: 'Phone' })
  await local.sync()
  await local.request('put', '/api/subscriptions/' + row.id, { amount: 15 })
  const [op] = Object.values(f.saved.sync.pending)
  op.data.amount_in_base = 15
  f.saved.sync.conflicts[op.id] = { local: structuredClone(op), server: f.records[op.id], error: 'INVALID_DATA' }
  const upgraded = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  const bundle = await upgraded.request('post', '/api/bundles', { name: 'Family' })
  await upgraded.request('put', '/api/subscriptions/' + row.id, { bundle_id: bundle.id })
  await upgraded.sync()
  const subscription = f.records[op.id]
  assert.equal(subscription.data.amount, 15)
  assert.ok(f.records[subscription.data.bundle_id].seq < subscription.seq)
})

test('upgrade keeps both receipts when a valid in-flight bundle was renamed offline', async () => {
  const f = fixture(), local = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  const bundle = await local.request('post', '/api/bundles', { name: 'Family' })
  await local.request('post', '/api/subscriptions', { name: 'Phone', bundle_id: bundle.id })
  const { sync } = f.saved
  const [parent] = Object.values(sync.pending)
  Object.assign(parent.data, { is_system: false, is_custom: true })
  sync.inflight = structuredClone(Object.values(sync.pending))
  parent.op_id = crypto.randomUUID()
  parent.data.name = 'New name'
  const upgraded = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  assert.deepEqual(upgraded.status.inflight, sync.inflight)
  await upgraded.sync()
  assert.equal(f.records[parent.id].data.name, 'New name')
})

test('editing an unlinked subscription still sends it before deleting its bundle', async () => {
  const f = fixture(), local = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  const bundle = await local.request('post', '/api/bundles', { name: 'Family' })
  const row = await local.request('post', '/api/subscriptions', { name: 'Phone', bundle_id: bundle.id })
  await local.sync()
  await local.request('put', '/api/bundles/' + bundle.id, { name: 'Renamed' })
  await local.request('delete', '/api/bundles/' + bundle.id)
  await local.request('put', '/api/subscriptions/' + row.id, { amount: 15 })
  const upgraded = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  await upgraded.sync()
  const records = Object.values(f.records)
  assert.ok(records.find(r => r.kind === 'subscriptions').seq < records.find(r => r.kind === 'bundles').seq)
})

test('upgrade retries a rejected 0.3.2 subscription with a blank start date', async () => {
  const f = fixture(), local = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  await local.request('post', '/api/subscriptions', { name: 'Phone', next_renewal_date: '2027-01-31' })
  const { sync } = f.saved
  const [op] = Object.values(sync.pending)
  op.data.start_date = f.saved.local.subscriptions[0].start_date = ''
  sync.conflicts[op.id] = { local: structuredClone(op), server: null, error: 'INVALID_DATA' }
  const upgraded = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  assert.deepEqual(upgraded.status.conflicts, {})
  assert.notEqual(upgraded.status.pending[op.id].op_id, op.op_id)
  await upgraded.sync()
  assert.notEqual(f.records[op.id].data.start_date, '')
  assert.equal(f.records[op.id].data.next_renewal_date, '2027-01-31')
})

test('offline library SVG icons upload with a supported filename and do not block sync', async () => {
  const f = fixture(), local = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  const library = await local.request('get', '/api/icons/library')
  const { icon } = library.find(item => item.icon.startsWith('data:image/svg+xml'))
  await local.request('post', '/api/subscriptions', { name: 'Phone', icon })
  await local.request('post', '/api/subscriptions', { name: 'Other' })
  f.transport().request = async (path, options) => {
    if (path !== '/api/icons/upload') throw new Error('no cached icon')
    assert.equal(options.body.get('file').name, 'icon.svg')
    return { url: '/static/icons/phone.svg' }
  }
  await local.sync()
  assert.deepEqual(local.status.pending, {})
  assert.equal(Object.values(f.records).find(r => r.data.name === 'Phone').data.icon, '/static/icons/phone.svg')
})

test('real local entry starts empty, merges full local entities, survives reload and uploads offline edits', async () => {
  const f = fixture(), store = createPreviewStore(), local = await createLocal(store, f.storage, () => {}, f.transport)
  assert.equal(store.state.subscriptions.length, 0)
  const category = await local.request('post', '/api/categories', { name: 'Personal', color: '#123456' })
  const sub = await local.request('post', '/api/subscriptions', { name: 'Mine', category_id: category.id, notes: 'kept', card_last4: '1234', trial_end: '2026-12-01' })
  await local.connect(f.candidate)
  const remote = Object.values(f.records).find(r => r.kind === 'subscriptions')
  assert.equal(f.records[remote.data.category_id].data.name, 'Personal'); assert.equal(remote.data.card_last4, '1234')
  f.offline(true)
  await local.request('put', '/api/subscriptions/' + sub.id, { name: 'Offline edited' })
  await assert.rejects(local.sync(), /offline/)
  const reloadedStore = createPreviewStore(), reloaded = await createLocal(reloadedStore, f.storage, () => {}, f.transport)
  assert.equal(reloadedStore.state.subscriptions[0].name, 'Offline edited')
  f.offline(false); await reloaded.sync()
  assert.equal(Object.values(f.records).find(r => r.kind === 'subscriptions').data.name, 'Offline edited')
  assert.equal(Object.keys(reloaded.status.pending).length, 0)
})
test('website backup custom currency and manual rate survive first sync and restart', async () => {
  const f = fixture(), store = createPreviewStore(), local = await createLocal(store, f.storage, () => {}, f.transport)
  await local.restore({ subscriptions: [{ name: 'Custom currency sub', amount: 10, currency: 'ABC' }], currencies: [{ code: 'ABC', name: 'Custom', symbol: 'A' }], rates: { CNY: 1, ABC: 3 }, rate_base: 'CNY' })
  await local.connect(f.candidate)
  assert.equal(store.state.currencies.find(c => c.code === 'ABC')?.name, 'Custom')
  assert.equal(store.state.rates.ABC, 3)
  assert.ok(Object.values(f.records).some(r => r.kind === 'currencies' && r.data.code === 'ABC' && r.data.rate_to_base === 3))
  const reloaded = createPreviewStore()
  await createLocal(reloaded, f.storage, () => {}, f.transport)
  assert.equal(reloaded.state.currencies.find(c => c.code === 'ABC')?.symbol, 'A')
  assert.equal(reloaded.state.rates.ABC, 3)
})

test('upgrading an unsynced legacy local database repairs missing custom-currency flags', async () => {
  const f = fixture(), original = createPreviewStore(), local = await createLocal(original, f.storage, () => {}, f.transport)
  await local.restore({ subscriptions: [], currencies: [{ code: 'ABC', name: 'Legacy', symbol: 'A' }], rates: { CNY: 1, ABC: 3 } })
  delete f.saved.local.currencies.find(c => c.code === 'ABC').is_custom
  const store = createPreviewStore(), upgraded = await createLocal(store, f.storage, () => {}, f.transport)
  await upgraded.connect(f.candidate)
  assert.equal(store.state.currencies.find(c => c.code === 'ABC')?.name, 'Legacy')
  assert.equal(store.state.rates.ABC, 3)
})

test('first connection copies reactive credentials into serializable local state', async () => {
  const f = fixture(), store = createPreviewStore(), local = await createLocal(store, f.storage, () => {}, f.transport)
  const tokens = new Proxy({ access_token: 'access', refresh_token: 'refresh' }, {})
  const candidate = new Proxy({ ...f.candidate, tokens }, {})
  await local.connect(candidate)
  assert.equal(local.status.link.username, 'alice')
  assert.equal(local.status.enabled, true)
  assert.equal(Object.keys(local.status.pending).length, 0)
  assert.equal(f.saved.tokens.access_token, 'access')
})
test('initial currency code collision leaves local data and mapping untouched', async () => {
  const f = fixture([{ kind: 'currencies', data: { code: 'ABC', name: 'server', is_custom: true, rate_to_base: 2 } }])
  const store = createPreviewStore(), local = await createLocal(store, f.storage, () => {}, f.transport)
  await local.request('post', '/api/currencies', { code: 'ABC', name: 'local', symbol: 'A', rate_to_base: 3 })
  await assert.rejects(local.connect(f.candidate), /代码重复/)
  assert.equal(local.status.link, null); assert.equal(store.state.currencies.filter(r => r.code === 'ABC').length, 1)
  assert.equal(store.state.currencies.find(r => r.code === 'ABC').name, 'local')
})
test('other-account connection never uploads the previous account data', async () => {
  const f = fixture(), store = createPreviewStore(), local = await createLocal(store, f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  await assert.rejects(local.connect({ ...f.candidate, account_id: 2 }), /另一服务器或账号/)
  assert.equal(local.status.link.account_id, 1)
  await local.logout(); assert.deepEqual(f.saved.tokens, {}); assert.equal(local.status.enabled, false)
})
test('incremental currency collision preserves mapping, edits and both versions', async () => {
  const f = fixture(), store = createPreviewStore(), local = await createLocal(store, f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  await local.request('post', '/api/currencies', { code: 'ABC', name: 'local', symbol: 'A', rate_to_base: 3 })
  const localId = f.saved.mappings['currencies:ABC']
  f.add('currencies', { code: 'ABC', name: 'web', symbol: 'B', is_custom: true, rate_base: 'CNY', rate_to_base: 4 })
  await local.sync()
  assert.equal(store.state.currencies.filter(r => r.code === 'ABC').length, 1)
  assert.equal(f.saved.mappings['currencies:ABC'], localId)
  assert.equal(local.status.conflicts[localId].local.data.name, 'local')
  assert.equal(local.status.conflicts[localId].server.data.name, 'web')
  await local.request('put', '/api/currencies/ABC', { name: 'local still editable' })
  assert.equal(local.status.pending[localId].data.name, 'local still editable')
  await assert.rejects(local.resolve(localId, 'local'), /两个相同币种代码/)
  await local.resolve(localId, 'server')
  assert.equal(store.state.currencies.filter(r => r.code === 'ABC').length, 1)
  assert.equal(store.state.currencies.find(r => r.code === 'ABC').name, 'web')
})
test('local writes interrupt a stalled network sync and still persist', async () => {
  const f = fixture(), store = createPreviewStore(), local = await createLocal(store, f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  let rejectRequest, started
  const waiting = new Promise(resolve => { started = resolve })
  const transport = f.transport()
  transport.capabilities = () => new Promise((_, reject) => { rejectRequest = reject; started() })
  transport.abort = () => rejectRequest(Object.assign(new Error('cancelled for local use'), { name: 'AbortError' }))
  const syncing = local.sync(); await waiting
  await local.request('post', '/api/subscriptions', { name: 'Works offline immediately' })
  await syncing
  assert.equal(f.saved.local.subscriptions[0].name, 'Works offline immediately')
  assert.equal(Object.keys(f.saved.sync.pending).length, 1)
})
test('server losing sync support pauses automatic sync without losing pending edits', async () => {
  const f = fixture(), store = createPreviewStore(), local = await createLocal(store, f.storage, () => {}, f.transport)
  await local.connect(f.candidate)
  await local.request('post', '/api/subscriptions', { name: 'Preserve pending' })
  f.transport().capabilities = async () => { throw Object.assign(new Error('upgrade needed'), { code: 'SYNC_PROTOCOL_UNAVAILABLE' }) }
  await assert.rejects(local.sync(), /upgrade needed/)
  assert.equal(local.status.enabled, false)
  assert.equal(Object.keys(local.status.pending).length, 1)
  assert.equal(store.state.subscriptions[0].name, 'Preserve pending')
})
test('first connection preserves offline preferences and notification secrets as explicit conflicts', async () => {
  const f = fixture(), store = createPreviewStore(), local = await createLocal(store, f.storage, () => {}, f.transport)
  await local.request('patch', '/api/me', { monthly_budget: 700 })
  const config = structuredClone(store.state.config)
  config.telegram = { ...config.telegram, enabled: true, bot_token: 'local-fixture-secret' }
  await local.request('put', '/api/notifications/config', { config })
  const restartedStore = createPreviewStore(), restarted = await createLocal(restartedStore, f.storage, () => {}, f.transport)
  await restarted.connect(f.candidate)
  assert.equal(restartedStore.state.user.monthly_budget, 700)
  assert.equal(restartedStore.state.config.telegram.bot_token, 'local-fixture-secret')
  assert.equal(Object.keys(restarted.status.conflicts).length, 2)
  const preferences = Object.values(f.records).find(record => record.kind === 'preferences')
  assert.equal(preferences.data.monthly_budget, 100)
  await restarted.resolve(preferences.id, 'local')
  assert.equal(f.records[preferences.id].data.monthly_budget, 700)
  const notification = Object.values(f.records).find(record => record.kind === 'notification-config')
  assert.deepEqual(notification.data, {})
})

test('successful sync hands the background check a cursor that already covers this device uploads', async () => {
  const f = fixture(), store = createPreviewStore(), snapshots = []
  const local = await createLocal(store, f.storage, () => {}, f.transport, { synced: snapshot => snapshots.push(snapshot) })
  await local.connect({ ...f.candidate, tokens: { access_token: 'access', refresh_token: 'refresh' } })
  await local.request('post', '/api/subscriptions', { name: 'Own edit' })
  await local.sync()
  const serverCursor = (await f.transport().changes(f.candidate.caps.epoch, 0)).next_cursor
  const last = snapshots.at(-1)
  assert.deepEqual({ ...last, cursor: undefined }, { server: 'https://example.com', epoch: f.candidate.caps.epoch, cursor: undefined, tokens: { access_token: 'access', refresh_token: 'refresh' } })
  assert.equal(last.cursor, serverCursor)
  assert.equal(local.status.cursor, serverCursor)
})
test('failed sync keeps the previous background snapshot; pausing, logout and auth loss revoke it', async () => {
  const f = fixture(), store = createPreviewStore(), events = []
  const local = await createLocal(store, f.storage, () => {}, f.transport, { synced: () => events.push('synced'), unlinked: () => events.push('unlinked') })
  await local.connect({ ...f.candidate, tokens: { access_token: 'access', refresh_token: 'refresh' } })
  events.length = 0
  f.offline(true); await assert.rejects(local.sync(), /offline/); assert.deepEqual(events, [])
  f.offline(false); await local.enable(false); assert.deepEqual(events, ['unlinked'])
  await local.enable(true); assert.deepEqual(events, ['unlinked', 'synced'])
  await local.logout(); assert.deepEqual(events, ['unlinked', 'synced', 'unlinked'])
})
test('authentication loss during sync revokes the background snapshot', async () => {
  const f = fixture(), store = createPreviewStore(), events = []
  let deny = false
  const transport = () => ({ ...f.transport(), capabilities: async () => { if (deny) throw Object.assign(new Error('刷新令牌无效'), { status: 401 }); return f.candidate.caps } })
  const local = await createLocal(store, f.storage, () => {}, transport, { unlinked: () => events.push('unlinked') })
  await local.connect({ ...f.candidate, tokens: { access_token: 'access', refresh_token: 'refresh' } })
  deny = true; await assert.rejects(local.sync(), /刷新令牌无效/)
  assert.deepEqual(events, ['unlinked']); assert.equal(local.status.enabled, false)
})

const rateResponse = rates => async url => ({ ok: true, json: async () => ({ result: 'success', base_code: url.split('/').pop(), rates }) })
test('phone fetches rates online, keeps manual custom rates, survives sync and restart', async () => {
  const f = fixture(), urls = [], store = createPreviewStore()
  const fetch = async url => { urls.push(url); return rateResponse({ CNY: 1, USD: 0.14, ABC: 99 })(url) }
  const local = await createLocal(store, f.storage, () => {}, f.transport, { fetch })
  await local.request('post', '/api/currencies', { code: 'ABC', name: 'Custom', symbol: 'A', rate_to_base: 3 })
  await local.refreshRates()
  assert.deepEqual(urls, ['https://open.er-api.com/v6/latest/CNY'])
  assert.equal(store.state.rates.USD, 0.14); assert.equal(store.state.rates.ABC, 3)
  f.add('currencies', { code: 'USD', name: '美元', symbol: '$', is_custom: false, rate_base: 'CNY', rate_to_base: null }, true)
  await local.connect(f.candidate)
  assert.equal(store.state.rates.USD, 0.14, 'a pull must not wipe online rates')
  const table = await local.request('get', '/api/currencies/rate-table')
  assert.equal(table.items.find(i => i.code === 'USD').per_unit_in_base, 7.14); assert.ok(table.updated_at)
  assert.equal(await local.refreshRates({ maxAgeHours: 12 }).then(r => r.refreshed), false)
  assert.equal(urls.length, 1)
  const reloaded = createPreviewStore()
  await createLocal(reloaded, f.storage, () => {}, f.transport, { fetch })
  assert.equal(reloaded.state.rates.USD, 0.14)
})
test('rate refresh tries the second source when the first one fails', async () => {
  const f = fixture(), urls = [], store = createPreviewStore()
  const fetch = async url => { urls.push(url); if (url.includes('open.er-api.com')) return { ok: false, status: 503 }; return rateResponse({ CNY: 1, USD: 0.14 })(url) }
  const local = await createLocal(store, f.storage, () => {}, f.transport, { fetch })
  assert.equal((await local.refreshRates()).refreshed, true)
  assert.deepEqual(urls, ['https://open.er-api.com/v6/latest/CNY', 'https://allratestoday.com/api/open/latest/CNY'])
  assert.equal(store.state.rates.USD, 0.14)
})
test('pending custom currency keeps its manual rate when refreshed before upload', async () => {
  const f = fixture(), store = createPreviewStore()
  const local = await createLocal(store, f.storage, () => {}, f.transport, { fetch: rateResponse({ CNY: 1, ABC: 99 }) })
  await local.connect(f.candidate)
  await local.request('post', '/api/currencies', { code: 'ABC', name: 'Custom', symbol: 'A', rate_to_base: 3 })
  await local.refreshRates()
  assert.equal(store.state.rates.ABC, 3)
})
test('failed rate fetch keeps cached rates and reports a readable error', async () => {
  const f = fixture(), store = createPreviewStore()
  const local = await createLocal(store, f.storage, () => {}, f.transport, { fetch: async () => { throw new Error('offline') } })
  const before = structuredClone(store.state.rates)
  await assert.rejects(local.refreshRates(), /汇率获取失败.*offline/)
  assert.deepEqual(store.state.rates, before)
  const bad = await createLocal(createPreviewStore(), f.storage, () => {}, f.transport, { fetch: rateResponse({}) })
  await assert.rejects(bad.refreshRates(), /没有返回有效数据/)
})
