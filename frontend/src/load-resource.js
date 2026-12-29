import { shallowReactive } from 'vue'

// 每个区块独立加载。切换标签或重试后，旧请求不能再改变数据、错误或加载状态。
export function useResource(request) {
  let version = 0
  const state = shallowReactive({ loading: true, failed: false, data: null, load })
  async function load() {
    const current = ++version
    // 刷新时保留现有内容，避免整块闪空；没有内容（首次或失败后重试）才显示加载中。
    state.loading = state.data === null
    state.failed = false
    try {
      const data = await request()
      if (current === version) state.data = data
    } catch {
      if (current === version) {
        state.data = null
        state.failed = true
      }
    } finally {
      if (current === version) state.loading = false
    }
  }
  return state
}

// 手动操作在完成前不重复执行。
export function useAction(request) {
  const state = shallowReactive({ status: 'idle', run })
  async function run() {
    if (state.status === 'pending') return
    state.status = 'pending'
    try {
      await request()
      state.status = 'success'
    } catch {
      state.status = 'failed'
    }
  }
  return state
}
