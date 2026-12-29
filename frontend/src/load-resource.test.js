import test from 'node:test'
import assert from 'node:assert/strict'
import { useResource, useAction } from './load-resource.js'

test('scan and export actions block duplicate clicks and clear the last result on retry', async () => {
  let calls = 0
  const action = useAction(async () => { if (++calls === 1) throw Error('offline') })
  const first = action.run()
  assert.equal(action.status, 'pending')
  await Promise.all([first, action.run()])
  assert.equal(calls, 1)
  assert.equal(action.status, 'failed')
  const retry = action.run()
  assert.equal(action.status, 'pending')
  await retry
  assert.equal(action.status, 'success')
})

test('independent sections distinguish initial load, failure, retry and a real zero', async () => {
  let offline = true
  const expired = useResource(async () => {
    if (offline) throw Error('offline')
    return 0
  })
  const categories = useResource(async () => ['Books'])
  assert.equal(expired.loading, true)
  await Promise.all([expired.load(), categories.load()])
  assert.equal(expired.failed, true)
  assert.equal(expired.loading, false)
  assert.equal(expired.data, null)
  assert.deepEqual(categories.data, ['Books'])
  offline = false
  const retry = expired.load()
  assert.equal(expired.loading, true)
  assert.equal(expired.failed, false)
  await retry
  assert.equal(expired.data, 0)
  assert.equal(expired.loading, false)
})

test('an outdated response cannot overwrite newer data, error or loading state', async () => {
  const pending = []
  const resource = useResource(() => new Promise((resolve, reject) => pending.push({ resolve, reject })))
  const first = resource.load()
  const second = resource.load()
  pending[0].resolve('old')
  await first
  assert.equal(resource.loading, true)
  assert.equal(resource.data, null)
  const third = resource.load()
  pending[2].resolve('new')
  await third
  pending[1].reject(Error('stale'))
  await second
  assert.equal(resource.data, 'new')
  assert.equal(resource.failed, false)
  const fourth = resource.load()
  const fifth = resource.load()
  pending[4].reject(Error('current'))
  await fifth
  pending[3].resolve('too late')
  await fourth
  assert.equal(resource.failed, true)
  assert.equal(resource.data, null)
})

test('refreshing keeps the current content on screen until the new data arrives', async () => {
  const pending = []
  const users = useResource(() => new Promise(resolve => pending.push(resolve)))
  const first = users.load()
  pending[0](['demo'])
  await first
  const refresh = users.load()
  assert.equal(users.loading, false)
  assert.deepEqual(users.data, ['demo'])
  pending[1](['demo', 'alice'])
  await refresh
  assert.deepEqual(users.data, ['demo', 'alice'])
})
