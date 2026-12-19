export function appearance(user = {}) {
  return {
    locale: ['zh', 'en', 'ru'].includes(user.locale) ? user.locale : 'zh',
    theme: ['light', 'dark', 'ocean', 'forest', 'purple', 'auto'].includes(user.theme) ? user.theme : 'light'
  }
}

// Mark this history entry only. A new tap on the same subscription gets a new entry.
export function consumeEditRequest(history, fullPath) {
  if (history.state?.openedEdit === fullPath) return false
  history.replace(fullPath, { ...history.state, openedEdit: fullPath })
  return true
}

export function detailBackTarget(historyState) {
  const path = historyState?.back
  return typeof path === 'string' && path.startsWith('/') && !path.startsWith('//')
    && !/^\/subscriptions\/[^/?#]+/.test(path) ? path : '/subscriptions'
}

export function activeTab(path) {
  if (path === '/renewals') return '/dashboard'
  if (path === '/logs' || path === '/notifications') return '/settings'
  return ['/dashboard', '/subscriptions', '/calendar', '/reports', '/settings']
    .find(tab => path === tab || path.startsWith(tab + '/')) || null
}
