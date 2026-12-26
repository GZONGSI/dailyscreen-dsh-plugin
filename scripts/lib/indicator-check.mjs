/** 通过两端同源接口核对随包目录、真实样本与只读隔离。 */
export async function verifyIndicators(api, origin, assert) {
  const read = async indicator => {
    const result = await api('/dailyscreen/api/monitoring/daily/indicators', {
      method: 'POST', headers: { origin }, body: JSON.stringify({ indicator }),
    })
    if (result.status !== 200) throw new Error(JSON.stringify(result))
    return result.body
  }
  const { example, items } = await read({})
  assert(example.id === 'trendEfficiency' && items.length === 0, '独立库返回趋势效率模板，指标库为空')
  const { candidate } = await read({ definition: example })
  const report = candidate[0].report
  assert(report.minBars === 21 && report.randomCases === 32, '默认 21 根，32 次随机检验')
  assert(report.cases[3].value === 2 / 6 && report.cases[4].value === 0, '折返和横盘边界通过')
  assert(Math.abs(report.real['000039.SZ'].value - 0.35272727272727) < 1e-10 &&
    report.real['301661.SZ'].value === null, '真实样本和上市初期缺口通过')
  assert((await read({})).items.length === 0, '临时验证没有写入')
}
