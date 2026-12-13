/**
 * DailyScreen 问财页面助手提取器（Web 扩展与 Desktop guest 共用）。
 *
 * 规则来源：
 * - src/contracts/wencai.ts 是唯一契约：进度形状、结果形状、5000 条代码上限、
 *   200 页上限、单页 20 秒等待、整次 6 分钟上限与“总数 == 去重代码数”的完整性规则都来自这里。
 * - 结果表在 .result-page-wrapper；按表头定位股票代码列，保留前导零。
 *   结果总数在结果标题「选出A股 103」上（.table-count > .total-count）；「已选条件」里
 *   .list-item-num 的“(104个)”是单个条件的命中数，条件多时大于结果数，不能当总数用。分页容器是
 *   .pcwencai-pagination-wrap .pcwencai-pagination，当前页 li.page-item.active，
 *   下一页 .next-link（最后一页 disabled），上一页 .prev-link；每页 50 条，
 *   点下一页后约 0.4-0.5 秒更新；查询问句在 URL 的 w 参数。
 *
 * 边界：
 * - 无 import、无 chrome.*，只使用 DOM 与标准 API；既能在扩展 content script 的隔离世界
 *   运行，也能被 Desktop 通过 executeJavaScript 注入主世界运行。
 * - 只读 6 位股票代码字符串，保留前导零；不读名称、行情字段、Cookie，不发网络请求。
 * - 同一页面同一时刻只允许一次读取；读取中再次调用直接拒绝，避免叠加翻页。
 * - 读取结束后尽力回到第 1 页，纯读取不改变用户的浏览位置。
 * - Desktop 没有回调通道，因此 startRead 同时维护可序列化的全局 job：
 *   globalThis.__dailyscreenWencaiJob = {
 *     state: 'running' | 'done' | 'error',
 *     progress: WencaiReadProgress,
 *     result?: WencaiReadResult,
 *     error?: string,
 *   }
 *   每页更新 job.progress 并调用 onProgress。
 */
(() => {
  'use strict'

  // 同一世界重复注入时保留先到者，避免覆盖正在进行的读取。
  if (globalThis.__dailyscreenWencai) return

  const WENCAI_MAX_CODES = 5000
  const WENCAI_MAX_PAGES = 200
  const WENCAI_PAGE_TIMEOUT_MS = 20_000
  const WENCAI_READ_TIMEOUT_MS = 6 * 60_000
  const JOB_KEY = '__dailyscreenWencaiJob'
  const CODE_PATTERN = /^\d{6}$/
  const CODE_HEADER = /^(股票代码|证券代码)$/
  // 结果页加载中也可能出现普通“登录”入口，因此只把明确的登录页文案当作登录状态。
  const LOGIN_TEXT_PATTERN = /(扫码登录|账号登录|密码登录|立即登录|登录同花顺|请先登录)/

  let activeRead = false

  const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

  function elementText(element) {
    if (!element) return ''
    const text = element.innerText
    return typeof text === 'string' ? text.trim() : String(element.textContent ?? '').trim()
  }

  function parsePageNumber(text) {
    return /^\d+$/.test(text) ? Number(text) : null
  }

  function readQuery() {
    try {
      const value = new URL(location.href).searchParams.get('w')
      return value && value.trim() !== '' ? value.trim() : null
    } catch {
      return null
    }
  }

  function isResultPageUrl() {
    try {
      return new URL(location.href).pathname.includes('/screener/result')
    } catch {
      return false
    }
  }

  function detectLogin() {
    let url
    try {
      url = new URL(location.href)
    } catch {
      return false
    }
    if (url.hostname.includes('upass.10jqka.com.cn')) return true
    if (/\/login/i.test(url.pathname)) return true
    const rows = document.querySelectorAll('.result-page-wrapper table tbody tr')
    if (rows.length > 0) return false
    return LOGIN_TEXT_PATTERN.test(document.body ? document.body.innerText : '')
  }

  /**
   * 读结果总数。真实页面在结果标题上显示形如「选出A股 103」的总数，
   * 即 .table-count 里的 .total-count；带千分位时去掉逗号。
   *
   * 「已选条件」里的 .list-item-num（如最高价创近120天新高“(104个)”）是**单个条件**的
   * 命中数，多条件时它不等于结果数（104 对 103），当总数用会误报读取不完整。
   * 只有旧版结果页没有条件列表（.condition-list）时，.list-item-num 才是整个问句的命中数。
   * 读不到返回 null（不等于零结果）。
   */
  function parseDeclaredTotal() {
    const totalText = elementText(document.querySelector('.table-count .total-count')).replace(/,/g, '')
    if (/^\d+$/.test(totalText)) {
      const value = Number(totalText)
      if (Number.isInteger(value) && value >= 0) return value
    }
    if (document.querySelector('.condition-list')) return null
    const text = elementText(document.querySelector('.list-item-num'))
    if (text === '') return null
    const match = text.match(/(\d[\d,]*)\s*(?:个|只|条)/)
    if (!match) return null
    const value = Number(match[1].replace(/,/g, ''))
    return Number.isInteger(value) && value >= 0 ? value : null
  }

  function probe() {
    const href = location.href
    const title = document.title || ''
    const hasResultRows = Boolean(document.querySelector('.result-page-wrapper table tbody tr'))
    const login = detectLogin()
    let state
    let message = null
    if (login) {
      state = 'login'
      message = '页面需要登录问财后才能读取结果，请先在该页面完成登录，再从 DailyScreen 读取。'
    } else if (hasResultRows) {
      state = 'results'
    } else if (isResultPageUrl()) {
      state = 'loading'
      message = '问财结果页还在加载，请稍候再试。'
    } else {
      state = 'other'
      message = '当前不是问财选股结果页，请先打开问财结果页。'
    }
    const declaredTotal = state === 'login' || state === 'other' ? null : parseDeclaredTotal()
    if (state === 'results' && declaredTotal === null) {
      message = '页面没有显示结果总数，读取后无法核对是否完整。'
    }
    return {
      state,
      href,
      title,
      query: state === 'login' || state === 'other' ? null : readQuery(),
      declaredTotal,
      message,
    }
  }

  function makeProgress(phase, page, totalPages, codes, declaredTotal, message) {
    return { phase, page, totalPages, codes, declaredTotal, message }
  }

  function isDisabled(element) {
    if (!element) return true
    return /\bdisabled\b/.test(String(element.className ?? '')) ||
      element.getAttribute('aria-disabled') === 'true'
  }

  function clickLink(element) {
    if (!element) return false
    const clickable = element.querySelector('a, button') || element
    try {
      clickable.click()
      return true
    } catch {
      return false
    }
  }

  function readPagination() {
    const wrap = document.querySelector('.pcwencai-pagination-wrap')
    const pager = (wrap && wrap.querySelector('.pcwencai-pagination')) || document.querySelector('.pcwencai-pagination')
    const activeElement = (pager && pager.querySelector('li.page-item.active')) || document.querySelector('li.page-item.active')
    const pageItems = pager ? Array.from(pager.querySelectorAll('li.page-item')) : []
    const pageNumbers = pageItems
      .map((item) => parsePageNumber(elementText(item)))
      .filter((value) => value !== null)
    const next = (wrap && wrap.querySelector('.next-link')) || document.querySelector('.next-link')
    const prev = (wrap && wrap.querySelector('.prev-link')) || document.querySelector('.prev-link')
    return {
      pager,
      pageItems,
      active: parsePageNumber(elementText(activeElement)),
      maxPageItem: pageNumbers.length > 0 ? Math.max(...pageNumbers) : null,
      next,
      prev,
      hasNext: Boolean(next) && !isDisabled(next),
    }
  }

  /** 只读取由表头确认的代码列。 */
  function readRows() {
    const tables = Array.from(document.querySelectorAll('.result-page-wrapper table'))
    const codes = []
    const seen = new Set()
    let firstCode = null
    let rowsPerPage = 0
    for (const table of tables) {
      // 问财当前把固定列的表头与表体分别渲染。固定列和滚动区的列顺序不同。
      const fixed = table.closest('.iwc-table-fixed')
      const headerCells = fixed
        ? fixed.querySelectorAll('.iwc-table-header > ul > li')
        : table.querySelectorAll('thead th, thead td')
      const codeIndex = Array.from(headerCells)
        .findIndex((cell) => CODE_HEADER.test(elementText(cell).replace(/\s/g, '')))
      if (codeIndex < 0) continue
      const rows = Array.from(table.querySelectorAll('tbody tr'))
      // 真实页面会同时渲染“固定列”副本表，两表行数相同；每页行数取单表最大行数，
      // 避免把副本表也累加导致总页数算小。
      rowsPerPage = Math.max(rowsPerPage, rows.length)
      for (const row of rows) {
        const code = elementText(row.cells[codeIndex])
        if (!CODE_PATTERN.test(code)) continue
        if (firstCode === null) firstCode = code
        if (seen.has(code)) continue
        seen.add(code)
        codes.push(code)
      }
    }
    return { rows: rowsPerPage, codes, firstCode }
  }

  function pageSnapshot() {
    if (detectLogin()) return { login: true, active: null, rows: 0, codes: [], firstCode: null }
    const pagination = readPagination()
    const content = readRows()
    return {
      login: false,
      active: pagination.active,
      rows: content.rows,
      codes: content.codes,
      firstCode: content.firstCode,
    }
  }

  /** 等待结果表格出现（页面可能刚打开或刚查询完）；跳登录页时提前返回。 */
  async function waitForResultTable(deadline, checkPage) {
    const startedAt = Date.now()
    while (Date.now() - startedAt < WENCAI_PAGE_TIMEOUT_MS) {
      if (detectLogin()) return { kind: 'login' }
      checkPage()
      if (document.querySelector('.result-page-wrapper table tbody tr')) return { kind: 'results' }
      if (Date.now() > deadline) {
        return { kind: 'timeout', message: '读取超过 6 分钟上限，已停止等待问财页面。' }
      }
      await sleep(150)
    }
    return {
      kind: 'timeout',
      message: `等待 ${Math.round(WENCAI_PAGE_TIMEOUT_MS / 1000)} 秒后页面仍未出现问财结果表格，请刷新结果页后重试。`,
    }
  }

  /**
   * 点翻页后等待：当前页 li.page-item.active 变为目标页，且首行代码与上一页不同。
   * 超时、页面跳登录都返回可解释的失败，不抛异常。
   */
  async function waitForPageChange(targetPage, previousFirstCode, deadline, checkPage) {
    const startedAt = Date.now()
    let lastSnapshot = null
    while (Date.now() - startedAt < WENCAI_PAGE_TIMEOUT_MS) {
      if (detectLogin()) return { ok: false, login: true }
      checkPage()
      lastSnapshot = pageSnapshot()
      if (lastSnapshot.login) return { ok: false, login: true, snapshot: lastSnapshot }
      if (lastSnapshot.rows > 0) {
        const activeMatches = lastSnapshot.active === targetPage
        const firstChanged = lastSnapshot.firstCode !== null && lastSnapshot.firstCode !== previousFirstCode
        if (activeMatches && firstChanged) return { ok: true, snapshot: lastSnapshot }
      }
      if (Date.now() > deadline) {
        return { ok: false, overallTimeout: true, snapshot: lastSnapshot }
      }
      await sleep(80)
    }
    return { ok: false, timeout: true, snapshot: lastSnapshot }
  }

  /** 从当前页回到第 1 页（开始读取前）。按要求连续点“上一页”，最多 200 次。 */
  async function ensureFirstPage(deadline, checkPage) {
    for (let attempt = 0; attempt < WENCAI_MAX_PAGES; attempt += 1) {
      const pagination = readPagination()
      checkPage()
      if (pagination.active === 1 || (pagination.active === null && !pagination.hasNext && isDisabled(pagination.prev))) {
        return { ok: true }
      }
      if (pagination.active === null) return { ok: false, message: '无法确认当前页码，请刷新问财结果页后重试。' }
      if (!pagination.prev || isDisabled(pagination.prev)) {
        return {
          ok: false,
          message: `当前在第 ${pagination.active} 页，但页面没有可用的“上一页”，无法回到第 1 页开始读取。`,
        }
      }
      const targetPage = pagination.active - 1
      const previousFirstCode = readRows().firstCode
      if (!clickLink(pagination.prev)) {
        return { ok: false, message: '点击“上一页”没有生效，无法回到第 1 页开始读取。' }
      }
      const moved = await waitForPageChange(targetPage, previousFirstCode, deadline, checkPage)
      if (moved.login) return { ok: false, login: true }
      if (!moved.ok) {
        return {
          ok: false,
          message: moved.overallTimeout
            ? '读取超过 6 分钟上限，已停止。'
            : `从第 ${pagination.active} 页回到第 ${targetPage} 页时页面在 ${Math.round(WENCAI_PAGE_TIMEOUT_MS / 1000)} 秒内没有响应。`,
        }
      }
    }
    return { ok: false, message: '翻页次数超过上限，未能回到第 1 页。' }
  }

  /** 总页数：优先用“声明总数 / 每页行数”，其次用分页最后一项和当前页兜底。 */
  function resolveTotalPages(declaredTotal, rowsPerPage, pagination) {
    const candidates = []
    if (declaredTotal !== null && rowsPerPage > 0) {
      candidates.push(Math.ceil(declaredTotal / rowsPerPage))
    }
    if (pagination.maxPageItem !== null) candidates.push(pagination.maxPageItem)
    if (!pagination.hasNext && pagination.active !== null) candidates.push(pagination.active)
    return candidates.length > 0 ? Math.max(...candidates) : null
  }

  /** 读取结束后回到第 1 页；优先直接点第 1 页，失败时逐页点“上一页”。 */
  async function restoreFirstPage(deadline, checkPage) {
    try {
      checkPage()
      let pagination = readPagination()
      if (pagination.active === null) return pagination.hasNext ? null : 1
      if (pagination.active <= 1) return pagination.active

      const firstPageItem = pagination.pageItems.find((item) => parsePageNumber(elementText(item)) === 1)
      if (firstPageItem) {
        const previousFirstCode = readRows().firstCode
        if (clickLink(firstPageItem)) {
          const moved = await waitForPageChange(1, previousFirstCode, deadline, checkPage)
          if (moved.ok) return 1
          if (moved.login) return null
        }
      }

      for (let attempt = 0; attempt < WENCAI_MAX_PAGES; attempt += 1) {
        checkPage()
        if (Date.now() > deadline) break
        pagination = readPagination()
        if (pagination.active === null) return null
        if (pagination.active <= 1) return pagination.active
        if (!pagination.prev || isDisabled(pagination.prev)) return pagination.active
        const targetPage = pagination.active - 1
        const previousFirstCode = readRows().firstCode
        if (!clickLink(pagination.prev)) return pagination.active
        const moved = await waitForPageChange(targetPage, previousFirstCode, deadline, checkPage)
        if (!moved.ok) return pagination.active
      }
      return readPagination().active
    } catch {
      return null
    }
  }

  /**
   * 读取当前结果页的完整代码集合。返回 WencaiReadResult（见契约），不抛裸异常；
   * loginRequired / complete / reason 如实表达页面状态和完整性缺口。
   */
  async function startRead(onProgress, signal, requestId) {
    if (activeRead) {
      return Promise.reject(new Error('已有读取在进行中，请等这次读取结束。'))
    }
    activeRead = true

    const deadline = Date.now() + WENCAI_READ_TIMEOUT_MS
    const startedProgress = makeProgress('starting', 0, null, 0, null, '正在读取问财结果页…')
    const job = { requestId, state: 'running', progress: startedProgress }
    globalThis[JOB_KEY] = job

    let lastProgress = startedProgress
    const emit = (progress) => {
      lastProgress = progress
      job.progress = progress
      if (typeof onProgress === 'function') {
        try {
          onProgress(progress)
        } catch {
          // 进度观察者的异常不影响读取本身。
        }
      }
    }

    const codes = []
    const seen = new Set()
    let pagesRead = 0
    let totalPages = null
    let declaredTotal = null
    let query = readQuery()
    let loginRequired = false
    let restoredPage = null
    let incompleteReason = null
    const pageUrl = location.href
    const pageChanged = new Error('读取期间问财结果页已变化，请在当前结果页重新读取。')
    const checkPage = () => {
      signal?.throwIfAborted()
      if (location.href !== pageUrl) throw pageChanged
    }

    const addPageCodes = (pageCodes) => {
      let added = 0
      for (const code of pageCodes) {
        if (seen.has(code)) continue
        if (codes.length === WENCAI_MAX_CODES) {
          incompleteReason = `结果超过一次交接上限 ${WENCAI_MAX_CODES} 条，请缩小问财查询范围后重试。`
          break
        }
        seen.add(code)
        codes.push(code)
        added += 1
      }
      return added
    }

    const finish = (complete, phase) => {
      const result = {
        query,
        declaredTotal,
        codes,
        pagesRead,
        complete,
        reason: complete ? null : (incompleteReason ?? '读取不完整。'),
        loginRequired,
        restoredPage,
        readAt: new Date().toISOString(),
      }
      const message = complete
        ? `已读取全部 ${codes.length} 个代码${totalPages ? `（${totalPages} 页）` : ''}。`
        : result.reason
      const finalProgress = makeProgress(phase ?? 'done', pagesRead, totalPages, codes.length, declaredTotal, message)
      emit(finalProgress)
      job.state = 'done'
      job.progress = finalProgress
      job.result = result
      return result
    }

    const stopForLogin = () => {
      loginRequired = true
      incompleteReason = '页面跳转到了问财登录页，请在该页面完成登录后重新读取。'
      emit(makeProgress('failed', pagesRead, totalPages, codes.length, declaredTotal, incompleteReason))
      return finish(false, 'failed')
    }

    try {
      signal?.throwIfAborted()
      const initialProbe = probe()
      if (initialProbe.state === 'login') return stopForLogin()
      if (initialProbe.state === 'other') {
        incompleteReason = '当前不是问财选股结果页，请先打开问财结果页再读取。'
        emit(makeProgress('failed', 0, null, 0, null, incompleteReason))
        return finish(false, 'failed')
      }
      emit(makeProgress('starting', 0, null, 0, initialProbe.declaredTotal, '正在读取问财结果页…'))

      const ready = await waitForResultTable(deadline, checkPage)
      if (ready.kind === 'login') return stopForLogin()
      if (ready.kind !== 'results') {
        incompleteReason = ready.message
        emit(makeProgress('failed', 0, null, 0, parseDeclaredTotal(), incompleteReason))
        return finish(false, 'failed')
      }

      const firstPage = await ensureFirstPage(deadline, checkPage)
      if (firstPage.login) return stopForLogin()
      if (!firstPage.ok) {
        incompleteReason = firstPage.message
        emit(makeProgress('failed', 0, null, 0, parseDeclaredTotal(), incompleteReason))
        return finish(false, 'failed')
      }

      checkPage()
      let snapshot = pageSnapshot()
      if (snapshot.login) return stopForLogin()
      if (snapshot.codes.length === 0) {
        incompleteReason = '第 1 页没有可确认的股票代码，请检查结果表的股票代码列后重试。'
        emit(makeProgress('failed', 0, null, 0, parseDeclaredTotal(), incompleteReason))
        return finish(false, 'failed')
      }

      declaredTotal = parseDeclaredTotal()
      query = readQuery()
      if (declaredTotal !== null && declaredTotal > WENCAI_MAX_CODES) {
        incompleteReason = `结果超过一次交接上限 ${WENCAI_MAX_CODES} 条，请缩小问财查询范围后重试。`
        return finish(false, 'failed')
      }
      totalPages = resolveTotalPages(declaredTotal, snapshot.rows, readPagination())
      addPageCodes(snapshot.codes)
      pagesRead = 1
      emit(makeProgress(
        'reading',
        pagesRead,
        totalPages,
        codes.length,
        declaredTotal,
        `已读取第 1 页${totalPages ? `，共 ${totalPages} 页` : ''}。`,
      ))
      if (codes.length >= WENCAI_MAX_CODES && (totalPages === null || totalPages > 1)) {
        incompleteReason = `代码数已达到一次交接上限 ${WENCAI_MAX_CODES} 条，后面还有未读页，本次结果不完整。`
      }

      while (!incompleteReason && !loginRequired && (totalPages === null || pagesRead < totalPages)) {
        checkPage()
        if (Date.now() > deadline) {
          incompleteReason = '读取超过 6 分钟上限，已停止。'
          break
        }
        if (pagesRead >= WENCAI_MAX_PAGES) {
          incompleteReason = `读取页数达到上限 ${WENCAI_MAX_PAGES} 页，后面还有未读页，本次结果不完整。`
          break
        }
        const pagination = readPagination()
        if (!pagination.hasNext) {
          if (totalPages !== null && pagesRead < totalPages) {
            incompleteReason = `第 ${pagesRead} 页之后没有可用的“下一页”，但按结果总数应有 ${totalPages} 页。`
          } else {
            totalPages = pagesRead
          }
          break
        }

        const targetPage = pagesRead + 1
        const previousFirstCode = snapshot.firstCode
        if (!clickLink(pagination.next)) {
          incompleteReason = '点击“下一页”没有生效。'
          break
        }
        const moved = await waitForPageChange(targetPage, previousFirstCode, deadline, checkPage)
        if (moved.login) {
          loginRequired = true
          incompleteReason = '读取过程中页面跳转到了问财登录页，请登录后重新读取。'
          emit(makeProgress('failed', pagesRead, totalPages, codes.length, declaredTotal, incompleteReason))
          break
        }
        if (!moved.ok) {
          const last = moved.snapshot
          const observed = last
            ? `（当时分页显示第 ${last.active ?? '未知'} 页，读到 ${last.rows} 行）`
            : ''
          incompleteReason = moved.overallTimeout
            ? '读取超过 6 分钟上限，已停止。'
            : `第 ${targetPage} 页在 ${Math.round(WENCAI_PAGE_TIMEOUT_MS / 1000)} 秒内没有加载出可读取的结果行${observed}。`
          break
        }
        snapshot = moved.snapshot
        if (snapshot.rows === 0) {
          incompleteReason = `第 ${targetPage} 页没有可读取的结果行。`
          break
        }
        if (snapshot.codes.length === 0) {
          incompleteReason = `第 ${targetPage} 页没有可读取的股票代码。`
          break
        }
        const added = addPageCodes(snapshot.codes)
        if (added === 0) {
          incompleteReason = `第 ${targetPage} 页与已读页重复，没有新增代码，翻页可能没有生效。`
          break
        }
        pagesRead = targetPage
        emit(makeProgress(
          'reading',
          pagesRead,
          totalPages,
          codes.length,
          declaredTotal,
          `已读取第 ${pagesRead} 页${totalPages ? `，共 ${totalPages} 页` : ''}。`,
        ))
        if (codes.length >= WENCAI_MAX_CODES && (totalPages === null || pagesRead < totalPages)) {
          incompleteReason = `代码数已达到一次交接上限 ${WENCAI_MAX_CODES} 条，后面还有未读页，本次结果不完整。`
          break
        }
      }

      if (!loginRequired) {
        checkPage()
        emit(makeProgress('verifying', pagesRead, totalPages, codes.length, declaredTotal, '正在核对结果总数与读取页数…'))
        if (incompleteReason === null) {
          if (codes.length === 0) {
            incompleteReason = '没有读到任何股票代码，本次结果不能交接。'
          } else if (declaredTotal === null) {
            incompleteReason = '页面没有显示结果总数，无法核对是否读全。'
          } else if (codes.length !== declaredTotal) {
            incompleteReason = `页面声明 ${declaredTotal} 个结果，实际读到 ${codes.length} 个去重代码，相差 ${Math.abs(declaredTotal - codes.length)} 个。`
          } else if (totalPages !== null && pagesRead < totalPages) {
            incompleteReason = `应有 ${totalPages} 页，实际只读取了 ${pagesRead} 页。`
          }
          if (incompleteReason === null && parseDeclaredTotal() !== declaredTotal) {
            incompleteReason = '读取期间问财声明总数已变化，请在当前结果页重新读取。'
          }
        }
      }

      if (!loginRequired) {
        emit(makeProgress('restoring', pagesRead, totalPages, codes.length, declaredTotal, '正在回到第 1 页…'))
        restoredPage = await restoreFirstPage(deadline, checkPage)
        signal?.throwIfAborted()
        if (detectLogin()) return stopForLogin()
        checkPage()
      }

      return finish(!loginRequired && incompleteReason === null)
    } catch (error) {
      if (signal?.aborted) throw error
      if (error === pageChanged) {
        incompleteReason = pageChanged.message
        return finish(false, 'failed')
      }
      // 不把堆栈、URL 或页面内容发给插件；Desktop 只读取 job.error / job.progress。
      const message = '读取问财结果时发生页面错误，请刷新问财结果页后重试。'
      job.state = 'error'
      job.error = message
      job.progress = makeProgress(
        'failed',
        pagesRead,
        totalPages,
        codes.length,
        declaredTotal,
        lastProgress ? lastProgress.message : message,
      )
      throw new Error(message)
    } finally {
      activeRead = false
    }
  }

  globalThis.__dailyscreenWencai = { probe, startRead }
})()
