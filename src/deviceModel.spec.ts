import { test } from 'node:test'
import assert from 'node:assert/strict'

import { accessoryUuid, findStateValue, instanceLabel, parseBrightness, parsePower, powerControls, setLocalStateValue } from './deviceModel'
import { HubSpaceDevice } from './hubspace'

function device(deviceClass: string, values: HubSpaceDevice['state']['values'], functions: string[] = []): HubSpaceDevice {
  return {
    id: 'id',
    typeId: 'metadevice.device',
    friendlyName: 'Test',
    description: { device: { deviceClass }, functions: functions.map((functionClass) => ({ functionClass })) },
    state: { metadeviceId: 'id', values },
  }
}

test('maps device classes to HomeKit services', () => {
  const kinds = (cls: string) => powerControls(device(cls, [{ functionClass: 'power', value: 'on' }])).map((c) => c.kind)
  assert.deepEqual(kinds('light'), ['light'])
  assert.deepEqual(kinds('ceiling-fan'), ['fan'])
  assert.deepEqual(kinds('power-outlet'), ['outlet'])
  assert.deepEqual(kinds('switch'), ['switch'])
  assert.deepEqual(kinds('something-new'), ['switch'])
})

test('devices without a power function get no controls', () => {
  assert.deepEqual(powerControls(device('light', [{ functionClass: 'brightness', value: 50 }])), [])
})

test('each power instance becomes its own control, named by what it powers', () => {
  const fanLight = device('fan', [
    { functionClass: 'power', functionInstance: 'fan-power', value: 'on' },
    { functionClass: 'power', functionInstance: 'light-power', value: 'off' },
  ])
  assert.deepEqual(powerControls(fanLight), [
    { instance: 'fan-power', kind: 'fan' },
    { instance: 'light-power', kind: 'light' },
  ])

  const strip = device('power-outlet', [
    { functionClass: 'power', functionInstance: 'outlet-1', value: 'on' },
    { functionClass: 'power', functionInstance: 'outlet-2', value: 'off' },
  ])
  assert.deepEqual(
    powerControls(strip).map((c) => c.kind),
    ['outlet', 'outlet'],
  )
})

test('power functions are also found in the device description', () => {
  assert.equal(powerControls(device('light', [], ['power'])).length, 1)
})

test('findStateValue prefers the matching instance and falls back to the first value', () => {
  const d = device('light', [
    { functionClass: 'brightness', value: 40 },
    { functionClass: 'power', functionInstance: 'a', value: 'off' },
    { functionClass: 'power', functionInstance: 'b', value: 'on' },
  ])
  assert.equal(findStateValue(d, 'power', 'b'), 'on')
  assert.equal(findStateValue(d, 'brightness', 'light-power'), 40)
  assert.equal(findStateValue(d, 'color-temperature'), undefined)
})

test('setLocalStateValue updates or adds a value', () => {
  const d = device('light', [{ functionClass: 'power', value: 'off' }])
  setLocalStateValue(d, 'power', '', 'on')
  setLocalStateValue(d, 'brightness', '', 70)
  assert.equal(findStateValue(d, 'power'), 'on')
  assert.equal(findStateValue(d, 'brightness'), 70)
})

test('parses power and brightness values', () => {
  assert.equal(parsePower('on'), true)
  assert.equal(parsePower('OFF'), false)
  assert.equal(parsePower(undefined), undefined)
  assert.equal(parseBrightness('55'), 55)
  assert.equal(parseBrightness(150), 100)
  assert.equal(parseBrightness(-3), 0)
  assert.equal(parseBrightness(''), undefined)
  assert.equal(parseBrightness(null), undefined)
})

test('instanceLabel makes a readable name', () => {
  assert.equal(instanceLabel('light-power'), 'Light Power')
  assert.equal(instanceLabel('outlet_2'), 'Outlet 2')
})

test('accessoryUuid keeps valid UUIDs, so existing HomeKit setups survive the upgrade', () => {
  const uuid = { isValid: (id: string) => /^[0-9a-f-]{36}$/.test(id), generate: (d: string) => `generated:${d}` }
  assert.equal(accessoryUuid('0a1b2c3d-0000-4000-8000-000000000000', uuid), '0a1b2c3d-0000-4000-8000-000000000000')
  assert.equal(accessoryUuid('not-a-uuid', uuid), 'generated:not-a-uuid')
})
