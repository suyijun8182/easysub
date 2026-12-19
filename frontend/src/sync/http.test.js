import test from 'node:test'
import assert from 'node:assert/strict'
import { createLocal } from './local.js'
import { createPreviewStore } from '../android-preview/store.js'
import { createTransport } from './transport.js'
test('real FastAPI HTTP: Android full-row edit and retry after an old validation rejection', { skip: process.env.EASYSUB_SYNC_FIXTURE !== '1' }, async () => {
  const server = 'http://127.0.0.1:18765'
  let saved
  const storage = { load: async () => structuredClone(saved), save: async value => { saved = structuredClone(value) } }
  const local = await createLocal(createPreviewStore(), storage, () => {})
  await local.connect(await local.test(server, 'sync-fixture', 'fixture-password'))
  const created = await local.request('post', '/api/subscriptions', { name: crypto.randomUUID(), amount: 12 })
  await local.sync()
  const row = (await local.request('get', '/api/subscriptions')).find(s => s.id === created.id)
  const form = { ...row, family_members: [...row.family_members, 'Alice'], amount: 15, card_last4: null, card_expiry: null }
  await local.request('put', '/api/subscriptions/' + row.id, form)
  await local.sync()
  const transport = createTransport(server, saved.tokens)
  const website = async () => (await transport.request('/api/subscriptions')).find(s => s.name === row.name)
  assert.equal((await website()).amount, 15)
  assert.deepEqual((await website()).family_members, ['Alice'])

  await local.request('put', '/api/subscriptions/' + row.id, { notes: 'preserve offline edit' })
  const [op] = Object.values(saved.sync.pending)
  op.data.amount_in_base = 15
  const { epoch, device_id } = saved.sync
  const { results: [result] } = await transport.push({ epoch, device_id, operations: [op] })
  assert.equal(result.code, 'INVALID_DATA')
  saved.sync.conflicts[op.id] = { local: structuredClone(op), server: saved.sync.records[op.id], error: result.message }
  const upgraded = await createLocal(createPreviewStore(), storage, () => {})
  await upgraded.sync()
  assert.deepEqual(upgraded.status.conflicts, {})
  assert.deepEqual(upgraded.status.pending, {})
  assert.equal((await website()).notes, 'preserve offline edit')
})

test('real FastAPI HTTP: local creation reaches website and web edits return with all fields', { skip: process.env.EASYSUB_SYNC_FIXTURE !== '1' }, async () => {
  const server = 'http://127.0.0.1:18765'
  let saved
  const store = createPreviewStore(), local = await createLocal(store, { load: async () => null, save: async value => { saved = structuredClone(value) } }, () => {})
  const category = await local.request('post', '/api/categories', { name: 'HTTP category', color: '#123456' })
  const name = 'Local HTTP ' + crypto.randomUUID()
  const created = await local.request('post', '/api/subscriptions', { name, amount: 45, notes: 'complete notes', trial_end: '2026-12-10', cancel_by: '2026-12-09', card_last4: '1234', card_expiry: '12/28', category_id: category.id })
  const candidate = await local.test(server, 'sync-fixture', 'fixture-password')
  await local.connect(candidate)
  assert.equal(Object.keys(local.status.conflicts).length, 0, JSON.stringify(local.status.conflicts))
  const transport = createTransport(server, saved.tokens)
  const website = await transport.request('/api/subscriptions')
  const row = website.find(s => s.name === name)
  assert.ok(row); assert.equal(row.card_last4, '1234'); assert.equal(row.trial_end, '2026-12-10')
  await transport.request('/api/subscriptions/' + row.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Edited on website', notes: 'web notes', card_expiry: '11/29' }) })
  await local.sync()
  const localRow = store.state.subscriptions.find(s => s.id === created.id)
  assert.equal(localRow.name, 'Edited on website')
  assert.equal(localRow.card_expiry, '11/29')
  assert.equal(localRow.notes, 'web notes')
  await local.request('put', '/api/subscriptions/' + created.id, { name: 'Offline conflict retained' })
  await transport.request('/api/subscriptions/' + row.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Concurrent web version' }) })
  await local.sync()
  const conflict = Object.values(local.status.conflicts)[0]
  assert.equal(conflict.local.data.name, 'Offline conflict retained')
  assert.equal(conflict.server.data.name, 'Concurrent web version')
  assert.equal((await transport.request('/api/subscriptions/' + row.id)).name, 'Concurrent web version')
})
