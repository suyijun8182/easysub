import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { compileStyle, parse } from '@vue/compiler-sfc'
import { canExitSubscription, subscriptionSnapshot } from './subscription-form.js'

test('表单选项加载不改变初始快照，也不掩盖加载过程中填写的内容', () => {
  for (const form of [
    { name: '', amount: 0, currency: 'CNY', next_renewal_date: '2027-02-28' },
    { id: 1, name: 'VPS', category_id: 2, payment_method_id: 3, plan: null }
  ]) {
    const draft = { form, bundleMode: 'none', categories: [], methods: [] }
    const initial = subscriptionSnapshot(draft)
    draft.categories.push({ id: 2 })
    assert.equal(subscriptionSnapshot(draft), initial)
    form.plan = 'Pro'
    draft.methods.push({ id: 3 })
    assert.notEqual(subscriptionSnapshot(draft), initial)
    form.plan = ''
    assert.equal(subscriptionSnapshot(draft), initial)
  }
})

test('未提交的家庭成员、捆绑包和图标也属于修改', () => {
  const draft = { form: { family_members: [] }, bundleMode: 'none' }
  const initial = subscriptionSnapshot(draft)
  for (const changes of [{ bundleMode: 'join' }, { newBundleName: 'Team' }, { newMember: 'A' }, { iconUrl: 'example.org' }]) {
    assert.notEqual(subscriptionSnapshot({ ...draft, ...changes }), initial)
  }
  draft.form.family_members.push('A')
  assert.notEqual(subscriptionSnapshot(draft), initial)
})

test('关闭和路由守卫只确认未保存的修改，保存中不能离开，保存后不询问', () => {
  const draft = { open: true, saving: false, initial: 'before', current: 'before' }
  const unexpected = () => assert.fail('不应弹出确认框')
  assert.equal(canExitSubscription(draft, unexpected), true)
  draft.current = 'edited'
  assert.equal(canExitSubscription(draft, () => false), false)
  assert.equal(canExitSubscription(draft, () => true), true)
  assert.equal(canExitSubscription(draft), false)
  draft.saving = true
  assert.equal(canExitSubscription(draft, unexpected), false)
  draft.current = draft.initial
  assert.equal(canExitSubscription(draft, unexpected), false)
  draft.open = false
  draft.current = 'saved'
  assert.equal(canExitSubscription(draft, unexpected), true)
})

test('手机和窄桌面容器的订阅网格都允许列宽缩到内容宽度以内', async () => {
  const source = await readFile(new URL('./views/Subscriptions.vue', import.meta.url), 'utf8')
  const style = parse(source).descriptor.styles[0]
  const { rawResult } = compileStyle({ source: style.content, filename: 'Subscriptions.vue', id: 'subscriptions' })
  const columns = []
  rawResult.root.walkRules('.sub-grid', rule => {
    rule.walkDecls('grid-template-columns', decl => columns.push(decl.value.replace(/\s/g, '')))
  })
  assert.deepEqual(columns, ['repeat(auto-fill,minmax(min(320px,100%),1fr))', 'minmax(0,1fr)'])
})
