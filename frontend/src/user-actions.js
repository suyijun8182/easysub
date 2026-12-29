import { ref } from 'vue'

const changes = {
  approve: { is_approved: true },
  enable: { is_active: true },
  disable: { is_active: false },
  makeAdmin: { is_admin: true },
  revokeAdmin: { is_admin: false }
}

export function useUserActions(api, reload, t) {
  const dialog = ref(null)
  const error = ref('')
  const busy = ref(false)

  function act(action, user) {
    if (busy.value || dialog.value) return
    error.value = ''
    if (action === 'approve' || action === 'enable') return save(action, user)
    let form
    if (action === 'createUser') form = { username: '', email: '', password: '', is_admin: false }
    if (action === 'resetPwd') form = { password: '' }
    dialog.value = { action, user, form }
  }

  function close() {
    if (busy.value || !dialog.value) return
    const { form } = dialog.value
    if (form && Object.values(form).some(Boolean) && !window.confirm(t('common.unsaved'))) return
    dialog.value = null
    error.value = ''
  }

  function submit() {
    if (busy.value || !dialog.value) return
    const { action, user, form } = dialog.value
    // 与后端 len(new_password) 一致，按 Unicode 码点计数。
    if (form && [...form.password].length < 6) {
      error.value = t('admin.shortPassword')
      return
    }
    return save(action, user, form)
  }

  async function save(action, user, form) {
    busy.value = true
    error.value = ''
    const base = '/api/admin/users'
    try {
      if (action === 'createUser') await api.post(base, form)
      else if (action === 'deleteUser') await api.delete(`${base}/${user.id}`)
      else await api.patch(`${base}/${user.id}`, form || changes[action])
      dialog.value = null
      await reload()
    } catch (e) {
      const detail = e.response?.data?.detail
      // 校验错误可能带有原始输入（包括密码），只显示消息。
      const message = typeof detail === 'string' ? detail
        : [detail].flat().map(item => item?.msg).filter(Boolean).join(' ')
      error.value = message || t('admin.actionFailed')
    } finally {
      busy.value = false
    }
  }

  return { dialog, error, busy, act, close, submit }
}
