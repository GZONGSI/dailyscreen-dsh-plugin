type Page = {
  cursor: string
  progress?: { stage: string; done: number; total: number }
  chunk?: string
  next?: number
}

// 区间统计和跨方案比较共用同一段式读取。只有完整摘要能接管后续查样本用的游标。
export async function readStatistics<T extends { cursor: string }>(
  read: (params: object) => Promise<Page>,
  params: object,
  current: () => boolean,
  progress: (text: string) => void,
  ready: (value: T) => void,
) {
  let response = await read({ ...params, paged: true })
  const { cursor } = response
  let text = ''
  let delivered = false
  try {
    while (current()) {
      if (response.progress) {
        const { stage, done, total } = response.progress
        progress(stage + ' · ' + done + '/' + total)
      } else {
        text += response.chunk
        if (!response.next) {
          ready({ ...JSON.parse(text), cursor })
          delivered = true
          return
        }
      }
      response = await read({ cursor, offset: response.next })
    }
  } finally {
    if (!delivered) void read({ cursor, cancel: true }).catch(() => {})
  }
}
