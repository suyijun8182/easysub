// Editable fields shared by the Android store and the sync v1 payloads.
const fields = {
  subscriptions: [
    'billing_anchor_day', 'name', 'plan', 'icon', 'url', 'notes', 'remark', 'ipv4', 'ipv6',
    'category_id', 'payment_method_id', 'bundle_id', 'amount', 'currency', 'billing_type', 'cycle',
    'cycle_count', 'start_date', 'next_renewal_date', 'end_date', 'is_active', 'auto_renew',
    'show_in_calendar', 'family_members', 'remind_days_before', 'trial_end', 'cancel_by',
    'card_last4', 'card_expiry', 'last_renewed_at', 'created_at', 'sort'
  ],
  categories: ['name', 'icon', 'color', 'sort'],
  'payment-methods': ['name', 'icon'],
  bundles: ['name', 'note'],
  currencies: ['code', 'name', 'symbol']
}
const local = {
  subscriptions: ['id', ...fields.subscriptions],
  categories: ['id', 'is_system', ...fields.categories],
  payment_methods: ['id', 'is_system', ...fields['payment-methods']],
  bundles: ['id', 'created_at', ...fields.bundles],
  currencies: ['is_custom', ...fields.currencies]
}
const wire = { ...fields, currencies: [...fields.currencies, 'rate_base', 'rate_to_base'] }
const pick = (row, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]))
export const localEntity = (key, row) => pick(row, local[key])
export function wireEntity(kind, row) {
  const data = pick(row, wire[kind])
  // 0.3.2 allowed clearing the date. Omit the empty string so the server uses its default.
  if (kind === 'subscriptions' && data.start_date === '') delete data.start_date
  return data
}
