/**
 * Electron `<webview>` 标签的最小类型面（仅类型，无运行时代码）。
 *
 * 这里只声明问财 guest 用到的四个原生方法。租约、`name`/`partition`/`src` 的
 * 取值规则和 `will-attach-webview` 校验由 `wencai-desktop-guest.ts` 按官方
 * Sidebar Browser 的 Desktop 契约落实，不在这里重复声明宿主桥。
 *
 * 文件是全局声明（没有 import/export），因此 `document.createElement('webview')`
 * 直接得到下面的类型，调用处不必断言。
 */

/** Electron `<webview>` 元素暴露给渲染进程的标签 API（只列实际用到的部分）。 */
interface DesktopWebviewElement extends HTMLElement {
  /**
   * 让 guest 导航到指定地址。
   * 只能在 dom-ready 之后调用：主进程在 dom-ready 时核对 guest 仍是租约引导页。
   */
  loadURL(url: string): Promise<void>
  /** 在 guest 页面里执行一段脚本，返回可序列化的执行结果。 */
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
  /** 当前 guest 文档地址；guest 销毁后调用会抛错。 */
  getURL(): string
  /** 当前 guest 文档标题；guest 销毁后调用会抛错。 */
  getTitle(): string
}

/** 让 `document.createElement('webview')` 返回上面的类型。 */
interface HTMLElementTagNameMap {
  webview: DesktopWebviewElement
}
