import assert from 'node:assert/strict'
import {test} from 'node:test'
import {boardChoices, customGroup, monitorChoice, monitorDefaults, readMonitor, saveMonitor} from '../src/client/monitor-preferences.ts'
import {preferenceKey, saveSurfacePreference} from '../src/client/preferences.ts'

test('主区、右栏独立保存监控偏好，只有选择记忆位置时读上次访问', () => {
  const store:Record<string,string> = {}
  Object.defineProperty(globalThis, 'localStorage', {configurable:true, value:Object.assign(store,{
    getItem:(key:string)=>store[key]??null,
    setItem:(key:string,value:string)=>{store[key]=value},
    removeItem:(key:string)=>{delete store[key]},
  })})
  try {
    saveMonitor('main',{...monitorDefaults,limit:4,period:120,horizons:[30,5,5]})
    saveSurfacePreference('monitor-board','abc','main')
    saveSurfacePreference('daily-layout-abc','1','main')
    saveSurfacePreference('daily-layout-abc','2','session')
    assert.equal(monitorChoice('board','session'),'')
    assert.equal(monitorChoice('board','main'),'abc')
    store[preferenceKey('remember-position')]='off'
    assert.equal(monitorChoice('board','main'),'')
    delete store[preferenceKey('remember-position')]
    assert.deepEqual(readMonitor('main').horizons,[5,30])
    assert.deepEqual(readMonitor('session'),monitorDefaults)
    store[preferenceKey('remember-display')]='off'
    assert.equal(readMonitor('main').period,60)
    assert.equal(readMonitor('main').limit,4)
    assert.equal(readMonitor('main',true).period,120)
    assert.equal(readMonitor('session').limit,3)
    delete store[preferenceKey('remember-display')]
    store[preferenceKey('monitor','session')]='{"horizons":[99],"page":"prototype","layout":5,"period":-1,"limit":5}'
    assert.deepEqual(readMonitor('session'),monitorDefaults)
    store[preferenceKey('monitor','session')]='{'
    assert.deepEqual(readMonitor('session'),monitorDefaults)
    saveMonitor('main')
    assert.deepEqual(readMonitor('main'),monitorDefaults)
    assert.equal(monitorChoice('board','main'),'')
    assert.equal(store[preferenceKey('daily-layout-abc','main')],undefined)
    assert.equal(store[preferenceKey('daily-layout-abc','session')],'2')
  } finally { Reflect.deleteProperty(globalThis,'localStorage') }
})

test('隐藏与排序保留新增规则，忽略失效项，隐藏整组后可恢复组内顺序', () => {
  const prefs={...monitorDefaults,order:['steadyRise',customGroup,'steadyRise'],customOrder:['old','B','A'],hidden:['steadyRise','A']}
  const choices=boardChoices(prefs,['A','B','C'])
  assert.deepEqual(choices.tabs,['B','C','volumeMove'])
  assert.deepEqual(choices.more,['drawdownRepair'])
  assert.deepEqual(choices.visible,['B','C','volumeMove','drawdownRepair'])
  assert.deepEqual(boardChoices(prefs,[]).visible,['volumeMove','drawdownRepair'])
  prefs.hidden.push(customGroup,'volumeMove','drawdownRepair')
  assert.deepEqual(boardChoices(prefs,['A','B']).visible,[])
  assert.deepEqual(boardChoices(prefs,['A','B']).customOrder,['B','A'])
})

test('按实际榜单数截取前三或前四，未隐藏的其余榜单仍可切换', () => {
  const ids=['A','B']
  const builtins=['volumeMove','steadyRise','drawdownRepair']
  const three=boardChoices(monitorDefaults,ids)
  assert.deepEqual(three.tabs,builtins)
  assert.deepEqual(three.more,ids)
  const four=boardChoices({...monitorDefaults,limit:4},ids)
  assert.deepEqual(four.tabs,[...builtins,'A'])
  assert.deepEqual(four.more,['B'])
  assert.deepEqual(four.visible,three.visible)
  const hidden=boardChoices({...monitorDefaults,hidden:['steadyRise','A']},ids)
  assert.deepEqual(hidden.tabs,['volumeMove','drawdownRepair','B'])
  assert.deepEqual(hidden.more,[])
  assert.deepEqual(boardChoices({...monitorDefaults,hidden:[customGroup]},ids).visible,builtins)
})
