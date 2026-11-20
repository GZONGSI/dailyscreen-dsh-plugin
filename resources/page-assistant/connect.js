const status = document.querySelector('#status')
const originLabel = document.querySelector('#origin')
const approve = document.querySelector('#approve')

async function showRequest() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  const pending = tab?.id === undefined ? null : await chrome.tabs.sendMessage(tab.id, { type: 'pending-workbench' })
  const origin = pending?.origin
  if (!origin) return false

  status.textContent = '请确认这是你的 DailyScreen 工作台。'
  originLabel.textContent = origin
  originLabel.hidden = false
  approve.hidden = false
  approve.focus()

  approve.addEventListener('click', async () => {
    approve.disabled = true
    status.textContent = '正在连接…'
    try {
      const response = await chrome.tabs.sendMessage(tab.id, { type: 'approve-workbench', origin })
      if (!response?.ok) throw new Error('连接请求已失效')
      status.textContent = '已连接，可以回到 DailyScreen 工作台。'
    } catch {
      status.textContent = '连接未完成。请回工作台再次点「连接」，再打开此弹窗。'
    }
    approve.hidden = true
  }, { once: true })
  return true
}

void showRequest().catch(() => false).then((shown) => {
  if (!shown) status.textContent = '请先在 DailyScreen 点「连接」，再在打开的问财标签页使用此助手。'
})
