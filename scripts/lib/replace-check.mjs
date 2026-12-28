/** 从已启用的旧包直接覆盖安装。在同一宿主核对运行版本，不能靠重启或停用恢复。 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import path from 'node:path'
import { dismissHostPrompt } from './browser.mjs'
import { closeHeadlessBrowser, connectBrowser, freePort, launchHeadlessBrowser, pollValue } from './headless-browser.mjs'
import { hostPageUrl, loginToHost, requestJson, stopSession } from './isolation.mjs'

async function installFromManager({ origin, token, devRoot, tarball }) {
  const port = await freePort()
  const profileDir = mkdtempSync(path.join(devRoot, 'browser-replace-'))
  const browser = launchHeadlessBrowser({ port, profileDir, extraArgs: ['--disable-extensions'] })
  let cdp
  try {
    cdp = await connectBrowser(port)
    const target = await cdp.send('Target.createTarget', { url: await hostPageUrl(cdp, origin, token) })
    const { sessionId } = (await cdp.send('Target.attachToTarget', { targetId: target.result.targetId, flatten: true })).result
    const evaluate = async expression => {
      const { result } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)
      if (result?.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description)
      return result?.result?.value
    }
    const wait = async (expression, title, timeout = 15000) => {
      assert.ok(await pollValue(() => evaluate(expression), timeout, 150), '插件管理器未完成' + title)
    }
    const click = label => wait(`(() => {
      const button = [...document.querySelectorAll('button:enabled, [role=menuitem]')]
        .find(b => b.offsetWidth && [b.innerText?.trim().split('\\n')[0], b.ariaLabel, b.title].includes(${JSON.stringify(label)}))
      button?.click()
      return !!button
    })()`, '点击「' + label + '」')
    await wait('document.body?.innerText.includes("工作区")', '加载工作区')
    await dismissHostPrompt(evaluate)
    await click('DailyScreen')
    await wait('!!document.querySelector(".dailyscreen-workbench")', '打开旧版工作台')
    await dismissHostPrompt(evaluate)
    await click('插件')
    await click('选择添加插件方式')
    await click('安装第三方插件')
    await wait(`(() => {
      const input = document.querySelector('input[aria-label="包名或地址"]')
      input?.focus()
      return document.activeElement === input
    })()`, '聚焦本地包路径')
    await cdp.send('Input.insertText', { text: tarball }, sessionId)
    await click('安装')
    await wait('document.body.innerText.includes("立即启用")', '安装候选包', 60000)
    await click('立即启用')
    await wait('document.body.innerText.includes("停用插件") && document.body.innerText.includes("运行中")', '启用')
  } finally {
    await closeHeadlessBrowser({ browser, cdp, profileDir, rootDir: devRoot })
  }
}

export async function verifyReplacement({ dsh, devRoot, launchHost, meta }) {
  const from = process.env.DAILYSCREEN_REPLACE_FROM ?? '0.9.0-core.231'
  assert.match(from, /^0\.9\.0-core\.\d+$/)
  assert.notEqual(from, meta.version, '基线与候选包不能同版')
  const baseline = path.join(path.dirname(dsh.tarball), `${meta.name}-${from}.tgz`)
  assert.ok(existsSync(baseline), '缺少覆盖升级基线包 ' + baseline)
  assert.ok(existsSync(dsh.tarball), '请先运行 pnpm run pack:plugin')
  dsh.ensureProfile()
  dsh.installTarball(baseline, { reuse: true })
  const host = launchHost()
  try {
    const origin = await host.origin()
    const { token, cookie } = await loginToHost(origin, host)
    const status = async () => (await requestJson(origin, '/dailyscreen/api/status', undefined, cookie)).body
    const before = await pollValue(async () => {
      const result = await status()
      return result?.plugin && result
    }, 30000)
    assert.equal(before?.plugin.version, from)
    assert.equal(before.isolation.hostPid, host.child.pid)
    console.log(`已启用旧包 ${from}，宿主 PID ${host.child.pid}`)
    await installFromManager({ origin, token, devRoot, tarball: dsh.tarball })
    dsh.checkInstalled(dsh.tarball)
    let after
    await pollValue(async () => {
      after = await status()
      return after?.plugin?.version === meta.version
    }, 10000)
    assert.equal(after?.plugin?.version, meta.version, '管理器已安装新版，宿主运行版本仍未切换')
    assert.equal(after.isolation.hostPid, before.isolation.hostPid)
    console.log(`直接覆盖后运行版本 ${after.plugin.version}，宿主 PID ${after.isolation.hostPid}，未停用或重启`)
  } finally {
    await stopSession(host)
  }
}
