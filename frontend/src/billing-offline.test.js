import test from 'node:test'
import assert from 'node:assert/strict'
import { createPreviewStore } from './android-preview/store.js'
import { addCycle } from './billing-date.js'

test('表单首次到期与后续续费保持月末、闰日或手动指定的日期', async () => {
  const store = createPreviewStore('2027-01-01')
  for (const [start_date, cycle, overrides, anchor, renewals] of [
    ['2027-01-30', 'month', {}, 30, ['2027-03-30']],
    ['2027-01-31', 'month', {}, 31, ['2027-03-31', '2027-04-30', '2027-05-31']],
    ['2028-01-31', 'month', {}, 31, ['2028-03-31']],
    ['2028-02-29', 'year', {}, 29, ['2030-02-28', '2031-02-28', '2032-02-29']],
    ['2027-01-31', 'month', {next_renewal_date: '2027-02-25'}, 25, ['2027-03-25']],
    ['2027-01-31', 'month', {billing_anchor_day: null}, 31, ['2027-03-31']],
    ['2027-01-31', 'month', {billing_anchor_day: 29}, 29, ['2027-03-29']],
  ]) {
    const body = {name: '月末', start_date, cycle, next_renewal_date: addCycle(start_date, cycle), ...overrides}
    const { id } = await store.request('post', '/api/subscriptions', body)
    const saved = await store.request('get', `/api/subscriptions/${id}`)
    assert.equal(saved.billing_anchor_day, anchor)
    for (const expected of renewals) {
      const s = await store.request('post', `/api/subscriptions/${id}/renew`, {mode: 'due'})
      assert.equal(s.next_renewal_date, expected)
    }
  }
})

test('离线编辑按新开始日和周期重新推断锚定日', async () => {
  const store = createPreviewStore('2027-01-01')
  let s = await store.request('post', '/api/subscriptions', {name: '月末', start_date: '2027-01-15', next_renewal_date: '2027-02-15'})
  for (const [changes, expected] of [
    [{start_date: '2027-01-31', next_renewal_date: '2027-02-28'}, 31],
    [{name: '更名'}, 31], [{cycle: 'week'}, null], [{cycle: 'month'}, 31],
  ]) {
    s = await store.request('put', `/api/subscriptions/${s.id}`, {...s, ...changes})
    assert.equal(s.billing_anchor_day, expected)
  }
  for (const expected of ['2027-03-31', '2027-04-30', '2027-05-31']) {
    s = await store.request('post', `/api/subscriptions/${s.id}/renew`, {mode: 'due'})
    assert.equal(s.next_renewal_date, expected)
  }
  s = await store.request('put', `/api/subscriptions/${s.id}`, {cycle: 'day', start_date: '2028-02-29', next_renewal_date: '2029-02-28'})
  assert.equal(s.billing_anchor_day, null)
  s = await store.request('put', `/api/subscriptions/${s.id}`, {cycle: 'year'})
  assert.equal(s.billing_anchor_day, 29)
})

test('开始日期留空时仍能新建订阅和修改旧订阅的到期日', async () => {
  const store = createPreviewStore('2027-01-01')
  const state = structuredClone(store.state)
  state.subscriptions = [{ ...state.subscriptions[0], start_date: '', next_renewal_date: '2027-01-31', billing_anchor_day: 31 }]
  store.loadState(state)
  const edited = await store.request('put', '/api/subscriptions/1', { next_renewal_date: '2027-02-25' })
  assert.equal(edited.billing_anchor_day, 25)
  assert.equal(edited.start_date, '2027-01-01')
  const created = await store.request('post', '/api/subscriptions', { name: 'New', start_date: '', next_renewal_date: '2027-01-31' })
  assert.equal(created.billing_anchor_day, 31)
  assert.equal(created.start_date, '2027-01-01')
})

test('旧订阅空锚定日随备份恢复和改名保持不变', async () => {
  const store = createPreviewStore('2027-01-01')
  store.restore({subscriptions: [{name: '旧订阅', start_date: '2027-01-31', next_renewal_date: '2027-02-28', billing_anchor_day: null}]}, true)
  const [s] = await store.request('get', '/api/subscriptions')
  assert.equal(s.billing_anchor_day, null)
  const edited = await store.request('put', `/api/subscriptions/${s.id}`, {...s, name: '更名'})
  assert.equal(edited.billing_anchor_day, null)
})

test('离线续费与完整表单编辑保留月末锚定日', async () => {
  const store = createPreviewStore('2027-01-01')
  let s = await store.request('post', '/api/subscriptions', {name: '月末', start_date: '2027-01-31', next_renewal_date: '2027-01-31'})
  s = await store.request('post', `/api/subscriptions/${s.id}/renew`, {mode: 'due'})
  assert.equal(s.next_renewal_date, '2027-02-28')
  s = await store.request('put', `/api/subscriptions/${s.id}`, {...s, remark: '备注', billing_anchor_day: 28})
  assert.equal(s.billing_anchor_day, 31)
  s = await store.request('post', `/api/subscriptions/${s.id}/renew`, {mode: 'due'})
  assert.equal(s.next_renewal_date, '2027-03-31')
})

test('离线 CSV 往返保留短月前的锚定日', async () => {
  const store = createPreviewStore('2027-01-01')
  const s = await store.request('post', '/api/subscriptions', {name: '月末CSV', start_date: '2027-01-31', next_renewal_date: '2027-02-28', billing_anchor_day: 31})
  const content = await store.request('get', '/api/subscriptions/export.csv')
  assert.ok(content.includes('billing_anchor_day'))
  const imported = createPreviewStore('2027-01-01')
  await imported.request('post', '/api/subscriptions/import-csv', {content})
  const items = await imported.request('get', '/api/subscriptions')
  const row = items.find(x => x.name === s.name)
  assert.equal(row.billing_anchor_day, 31)
  const renewed = await imported.request('post', `/api/subscriptions/${row.id}/renew`, {mode: 'due'})
  assert.equal(renewed.next_renewal_date, '2027-03-31')
})
