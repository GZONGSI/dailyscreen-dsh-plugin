import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dateRange, defaultDates, shiftSelection, timeMode, readDates, writeDates } from '../src/client/hub-time.ts'
import { preferenceKey } from '../src/client/preferences.ts'
import { saveMonitor } from '../src/client/monitor-preferences.ts'

const days = ['2026-12-18', '2026-12-21', '2026-12-22']
test('日历按业务模式区分自然日、交易日、固定日期与滚动范围', () => {
  const d = defaultDates()
  assert.equal(d.performance.mode, 60)
  assert.deepEqual(dateRange('business', d.business, days, '2026-12-28'), { start: '2026-11-29', end: '2026-12-28' })
  assert.deepEqual(dateRange('review', d.review, days, '2026-12-28'), { start: '2026-09-30', end: '2026-12-28' })
  assert.deepEqual(dateRange('performance', d.performance, days, '2026-12-28'), { start: days[0], end: days[2] })
  assert.deepEqual(dateRange('performance', { mode:2, anchor:'' }, days, '2026-12-28'), { start: days[1], end: days[2] })
  assert.deepEqual(shiftSelection('performance', { mode:'custom', start:days[1]!, anchor:days[2]! }, days, '2026-12-28', -1),
    { mode:'custom', start:days[0], anchor:days[1] })
  assert.equal(dateRange('local', d.local, days, '2026-12-28'), null)
  assert.equal(timeMode({section:'plans'},'local'), null)
  assert.equal(timeMode({section:'plans',detail:'p',history:true},'local'), 'history')
  assert.equal(timeMode({section:'rules',detail:'r'},'local'), 'rules')
  assert.equal(timeMode({section:'research'}, null), null)
})

test('日期偏好按模式与工作台面独立恢复，滚动窗口跟随新日期，重置不影响另一面', t => {
  const store = new Map<string,string>()
  const prior = Object.getOwnPropertyDescriptor(globalThis,'localStorage')
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
    getItem:(k:string)=>store.get(k)??null, setItem:(k:string,v:string)=>store.set(k,v),removeItem:(k:string)=>store.delete(k)
  }})
  t.after(()=>prior ? Object.defineProperty(globalThis,'localStorage',prior) : Reflect.deleteProperty(globalThis,'localStorage'))
  const main = readDates('main')
  main.business = { mode: 90, anchor:'' }
  main.performance = { mode:'custom', start:'2026-12-18',anchor:'2026-12-21' }
  main.local = {mode:30,anchor:''}
  main.review = {mode:'all',anchor:''}
  writeDates('main', main)
  const restored=readDates('main')
  assert.deepEqual(restored,main)
  assert.deepEqual(dateRange('business',restored.business,days,'2027-01-01'),{start:'2026-10-04',end:'2027-01-01'})
  assert.deepEqual(dateRange('performance',restored.performance,days,'2027-01-01'),{start:'2026-12-18',end:'2026-12-21'})
  assert.equal(restored.workspace.mode,'all')
  assert.deepEqual(readDates('session'),defaultDates())
  store.set(preferenceKey('remember-display'),'off')
  assert.deepEqual(readDates('main'),defaultDates())
  writeDates('main',defaultDates())
  store.delete(preferenceKey('remember-display'))
  assert.deepEqual(readDates('main'),main)
  saveMonitor('main')
  assert.deepEqual(readDates('main'),defaultDates())
})
