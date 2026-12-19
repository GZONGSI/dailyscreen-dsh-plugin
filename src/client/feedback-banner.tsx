import * as React from 'react'

/** 工作台和原生模态框各有自己的显示区域，跨页签操作共用工作台的提示。 */
export const BannerContext = React.createContext<(message: string) => void>(() => {})

function FeedbackBanner({ message, onClose }: { message: string; onClose: (message: string) => void }) {
  React.useEffect(() => {
    const timer = setTimeout(() => onClose(''), 3500)
    return () => clearTimeout(timer)
  }, [message, onClose])
  return <div className="ds-feedback-banner" role="status" aria-atomic="true">{message}</div>
}

export function useBannerHost() {
  const [message, notify] = React.useState('')
  const banner = message ? <FeedbackBanner message={message} onClose={notify} /> : null
  return { notify, banner }
}
