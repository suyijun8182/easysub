import test from 'node:test'
import assert from 'node:assert/strict'
import { useUserActions } from './user-actions.js'

const user = { id: 3, username: 'Alice' }
const url = '/api/admin/users/3'

function setup() {
  const requests = []
  const api = {
    patch: (...args) => requests.push(['patch', ...args]),
    post: (...args) => requests.push(['post', ...args]),
    delete: (...args) => requests.push(['delete', ...args])
  }
  let reloads = 0
  const actions = useUserActions(api, () => reloads++, key => key)
  return { api, requests, ...actions, get reloads() { return reloads } }
}

test('设为管理员、取消管理员、禁用、删除仅在确认后执行，启用和审核直接执行', async () => {
  for (const [action, request] of [
    ['makeAdmin', ['patch', url, { is_admin: true }]],
    ['revokeAdmin', ['patch', url, { is_admin: false }]],
    ['disable', ['patch', url, { is_active: false }]],
    ['deleteUser', ['delete', url]],
    ['enable', ['patch', url, { is_active: true }]],
    ['approve', ['patch', url, { is_approved: true }]]
  ]) {
    const state = setup()
    await state.act(action, user)
    if (action !== 'enable' && action !== 'approve') {
      assert.equal(state.dialog.value.user.username, user.username)
      state.close()
      assert.equal(state.dialog.value, null)
      assert.deepEqual(state.requests, [])
      state.act(action, user)
      await state.submit()
    }
    assert.equal(state.dialog.value, null)
    assert.deepEqual(state.requests, [request])
    assert.equal(state.reloads, 1)
  }
})

test('密码按后端规则至少六个字符，重置时只提交密码', async () => {
  for (const action of ['resetPwd', 'createUser']) {
    const state = setup()
    state.act(action, user)
    const { form } = state.dialog.value
    form.password = '1234🔐'
    await state.submit()
    assert.ok(state.error.value)
    assert.deepEqual(state.requests, [])
    form.password += '6'
    await state.submit()
    assert.deepEqual(state.requests, action === 'resetPwd'
      ? [['patch', url, { password: '1234🔐6' }]]
      : [['post', '/api/admin/users', { username: '', email: '', password: '1234🔐6', is_admin: false }]])
    assert.equal(state.dialog.value, null)
  }
})

test('重置失败只展示错误消息，不把接口返回的输入值显示在弹窗中', async () => {
  const state = setup()
  state.act('resetPwd', user)
  const form = state.dialog.value.form
  form.password = '123456'
  const validation = { msg: 'Invalid password', input: form.password }
  for (const detail of [[validation], validation]) {
    state.api.patch = async () => { throw { response: { data: { detail } } } }
    await state.submit()
    assert.equal(state.error.value, validation.msg)
    assert.equal(state.dialog.value.form, form)
  }
})

test('输入或勾选后误关可保留表单，提交中禁止关闭和重复请求，失败后可重试', async () => {
  const state = setup()
  state.act('createUser')
  const { form } = state.dialog.value
  form.is_admin = true
  globalThis.window = { confirm: () => false }
  try { state.close() } finally { delete globalThis.window }
  assert.equal(state.dialog.value.form, form)
  Object.assign(form, { username: 'Alice', email: 'alice@example.com', password: '123456' })
  let reject
  let count = 0
  state.api.post = () => new Promise((_, fail) => { count++; reject = fail })
  const first = state.submit()
  state.submit()
  state.close()
  assert.equal(count, 1)
  assert.equal(state.busy.value, true)
  reject({ response: { data: { detail: '用户名已存在' } } })
  await first
  assert.equal(state.busy.value, false)
  assert.equal(state.error.value, '用户名已存在')
  assert.equal(state.dialog.value.form, form)
  assert.equal(state.reloads, 0)
  state.api.post = async () => {}
  await state.submit()
  assert.equal(state.error.value, '')
  assert.equal(state.dialog.value, null)
  assert.equal(state.reloads, 1)
})
