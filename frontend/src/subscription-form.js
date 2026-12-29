export function subscriptionSnapshot({ form, bundleMode, newBundleName, newMember, iconUrl }) {
  // 选项列表不属于草稿。空的可选字段从接口读到的是 null，输入后清空则是 ''。
  return JSON.stringify({ form, bundleMode, newBundleName, newMember, iconUrl },
    (_, value) => value == null || value === '' ? undefined : value)
}

export function canExitSubscription({ open, saving, initial, current }, confirmDiscard = () => false) {
  if (!open) return true
  if (saving) return false
  return current === initial || confirmDiscard()
}
