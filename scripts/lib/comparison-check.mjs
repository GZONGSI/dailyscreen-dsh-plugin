/** 覆盖和漏选查看同一个比较快照，版本对照只读完整名单。 */
export async function checkOverlap({ check, click, capture, surface }) {
  await check(
    `const matrix=find('[aria-label=同额入选重叠]')
    if(!matrix || matrix.querySelectorAll('tbody tr').length!==3) return false
    const cells=[...matrix.querySelectorAll('tbody td button')]
    if(![0,4,8].every(i=>cells[i]?.innerText==='20'))return false
    const b=cells.find((e,i)=>i%4!==0&&!e.disabled)
    if(!b)return false;b.click();return true`,
    'D2 原发布三个方案每个入选 20，打开重叠证券日',
  )
  await check(
    `const b=find('.ps-dialog .db-sample');if(!b)return false;b.click();return true`,
    'D2 打开相同判定日的并排证据',
  )
  await check(
    `return page.querySelectorAll('.ps-proofs .ps-proof').length===3 &&
    find('.ps-proofs').innerText.includes('原发布') && find('.ps-proofs').innerText.includes('入选')`,
    'D2 原发布的三侧名次、读数和结论',
  )
  await capture('重叠依据-' + surface)
  await click('返回统计')
  await click('漏选分析')
  await check(
    `return !!find('[aria-label=漏选原因]') && text.includes('合计阅读 58 个证券日')
    && !text.includes('计算中…')`,
    'D2 切换漏选保留原快照和合并阅读数',
  )
  await click('覆盖与重叠')
}

export async function checkMisses({ check, click, capture, surface }) {
  await click('漏选分析')
  await check(
    `const table=find('[aria-label=漏选原因]')
    if(!table)return false
    const rows=[...table.querySelectorAll('tbody tr')]
    if(!rows.every(row=>[1,2,3].reduce((n,i)=>n+Number(row.cells[i].innerText),0)===1483))return false
    table.scrollIntoView({block:'center'});return rows.length===3`,
    'D2 三份名单达标已选、超额和未入名单均合计 1483',
  )
  await capture('漏选分析-' + surface)
  await check(
    `const b=find('[aria-label^=共同漏选]')
    if (!b||b.disabled)return false;b.click();return true`,
    'D2 查看共同漏选',
  )
  await check(
    `return page.querySelectorAll('.ps-dialog .db-sample').length===50`,
    'D2 首屏只加载五十个共同漏选样本',
  )
  await click('返回统计')
  await click('覆盖与重叠')
}

export async function checkVersions({ check, click, fill, capture, fits, surface }) {
  await click('参数与版本对照')
  await check(
    `const plans=[...page.querySelectorAll('.ih-comparison-plans input')]
    const last=plans.find(b=>b.value==='drawdownRepair')
    if(!last?.checked)return false;last.click();return true`,
    'D3 选取两个不同方案进行对照',
  )
  await click('比较所选方案')
  await check(
    `return page.querySelectorAll('.ps-versions article').length===2 &&
    !!find('[aria-label=完整名单对照]') && !find('[aria-label="每天前 N 只"]')`,
    'D3 完整名单不截前 N，展示两侧实际版本与范围',
    45000,
  )
  await click('同一方案双版本')
  await check(
    `const select=find('[aria-label=对照方案]')
    const plan=[...select?.options??[]].find(o=>o.text.includes('参数对照回踩'))
    if(!plan)return false;select.value=plan.value;select.dispatchEvent(new Event('change',{bubbles:true}));return true`,
    'D3 直接对照暂停方案的两个版本',
  )
  await check(
    `return find('[aria-label=基准版本]')?.value==='1' && find('[aria-label=对照版本]')?.value==='2'`,
    'D3 两个不同版本可选',
  )
  await click('比较所选方案')
  await check(
    `const sides=[...page.querySelectorAll('.ps-versions article')]
    const added=find('[aria-label=完整名单对照] [aria-label^=新增]')
    if(!sides[0]?.innerText.includes('缩量上限 0.7')||!sides[1]?.innerText.includes('缩量上限 0.8')||
      !added||added.disabled)return false
    added.scrollIntoView({block:'center'});return true`,
    'D3 量比 0.70 与 0.80 按相同日期回算',
    60000,
  )
  await capture('版本对照-' + surface)
  await check(`find('[aria-label=完整名单对照] [aria-label^=新增]').click();return true`, 'D3 打开新增样本')
  await fill('[aria-label=样本判定日]', '2026-12-23')
  await check(
    `const rows=page.querySelectorAll('.ps-dialog .db-sample')
    if(rows.length!==3||!rows[0].innerText.includes('12-23'))return false;rows[0].click();return true`,
    'D3 与试调同日新增三只',
  )
  await check(
    `const proofs=[...page.querySelectorAll('.ps-proof')].map(e=>e.innerText)
    return proofs[0]?.includes('方案 v1') && proofs[0].includes('< 0.7') &&
      proofs[1]?.includes('方案 v2') && proofs[1].includes('< 0.8')`,
    'D3 核对双版本当时阈值',
  )
  await capture('版本依据-' + surface)
  await click('返回统计')
  await fits()
}
