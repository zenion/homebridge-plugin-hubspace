import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as hap from '@homebridge/hap-nodejs'

import { HubspacePlatformAccessory } from './platformAccessory'
import { HubSpaceDevice, FunctionStateValue } from './hubspace'

const UUID = '0a1b2c3d-0000-4000-8000-000000000001'

function makeDevice(deviceClass: string, values: HubSpaceDevice['state']['values'], functions: string[] = []): HubSpaceDevice {
  return {
    id: 'dev-1',
    deviceId: 'serial-1',
    typeId: 'metadevice.device',
    friendlyName: 'Porch',
    description: {
      device: { deviceClass, manufacturerName: 'Commercial Electric', model: 'X1' },
      functions: functions.map((f) => ({ functionClass: f })),
    },
    state: { metadeviceId: 'meta-1', values },
  }
}

/** A real HAP accessory plus a fake platform that records what would be sent to Hubspace. */
function setup(device: HubSpaceDevice, prepare?: (accessory: hap.Accessory & { context: Record<string, unknown> }) => void) {
  const accessory = new hap.Accessory('Porch', UUID) as hap.Accessory & { context: Record<string, unknown> }
  accessory.context = { device }
  prepare?.(accessory)
  const sent: FunctionStateValue[][] = []
  const errors: string[] = []
  const platform = {
    Service: hap.Service,
    Characteristic: hap.Characteristic,
    api: { hap },
    log: { debug() {}, info() {}, warn() {}, error: (msg: string) => errors.push(msg) },
    failNext: false,
    async setDeviceState(_device: HubSpaceDevice, values: FunctionStateValue[]) {
      if (platform.failNext) {
        platform.failNext = false
        throw new Error('network down')
      }
      sent.push(values)
    },
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handler = new HubspacePlatformAccessory(platform as any, accessory as any)
  return { accessory, handler, sent, errors, platform }
}

function serviceTypes(accessory: hap.Accessory) {
  return accessory.services.map((s) => s.UUID).filter((u) => u !== hap.Service.AccessoryInformation.UUID)
}

async function read(service: hap.Service, characteristic: typeof hap.Characteristic.On) {
  return service.getCharacteristic(characteristic).handleGetRequest()
}

test('a dimmable light becomes a Lightbulb with brightness', async () => {
  const device = makeDevice('light', [
    { functionClass: 'power', value: 'on' },
    { functionClass: 'brightness', value: 60 },
  ])
  const { accessory, handler } = setup(device)
  assert.deepEqual(serviceTypes(accessory), [hap.Service.Lightbulb.UUID])

  const bulb = accessory.getService(hap.Service.Lightbulb)!
  handler.update(device)
  assert.equal(await read(bulb, hap.Characteristic.On), true)
  assert.equal(await read(bulb, hap.Characteristic.Brightness), 60)

  const info = accessory.getService(hap.Service.AccessoryInformation)!
  assert.equal(info.getCharacteristic(hap.Characteristic.SerialNumber).value, 'serial-1')
})

test('reads report Not Responding until the first update from Hubspace', async () => {
  const device = makeDevice('light', [{ functionClass: 'power', value: 'on' }])
  const { accessory, handler } = setup(device)
  const bulb = accessory.getService(hap.Service.Lightbulb)!
  await assert.rejects(read(bulb, hap.Characteristic.On))
  handler.update(device)
  assert.equal(await read(bulb, hap.Characteristic.On), true)
  handler.markUnreachable()
  await assert.rejects(read(bulb, hap.Characteristic.On))
})

test('a smart plug becomes an Outlet, and the old Lightbulb service from v1.0 is removed', () => {
  const device = makeDevice('power-outlet', [{ functionClass: 'power', value: 'off' }])
  const { accessory } = setup(device, (acc) => {
    acc.addService(hap.Service.Lightbulb, 'Porch').getCharacteristic(hap.Characteristic.Brightness)
  })
  assert.deepEqual(serviceTypes(accessory), [hap.Service.Outlet.UUID])
})

test('an existing light keeps its service, but loses Brightness if it cannot dim', () => {
  const device = makeDevice('light', [{ functionClass: 'power', value: 'off' }])
  let original: hap.Service | undefined
  const { accessory } = setup(device, (acc) => {
    original = acc.addService(hap.Service.Lightbulb, 'Porch')
    original.getCharacteristic(hap.Characteristic.Brightness)
  })
  const bulb = accessory.getService(hap.Service.Lightbulb)!
  assert.equal(bulb, original, 'same service, so HomeKit rooms and automations are kept')
  assert.equal(bulb.testCharacteristic(hap.Characteristic.Brightness), false)
})

test('a fan with a light gets a Fan and a Lightbulb, each controlling its own power instance', async () => {
  const device = makeDevice(
    'ceiling-fan',
    [
      { functionClass: 'power', functionInstance: 'fan-power', value: 'on' },
      { functionClass: 'power', functionInstance: 'light-power', value: 'off' },
      { functionClass: 'brightness', value: 30 },
    ],
    ['brightness'],
  )
  const { accessory, handler, sent } = setup(device)
  assert.deepEqual(serviceTypes(accessory).sort(), [hap.Service.Fan.UUID, hap.Service.Lightbulb.UUID].sort())
  handler.update(device)

  const fan = accessory.getServiceById(hap.Service.Fan, 'fan-power')!
  const light = accessory.getServiceById(hap.Service.Lightbulb, 'light-power')!
  assert.equal(light.getCharacteristic(hap.Characteristic.Name).value, 'Porch Light Power')
  assert.equal(await read(fan, hap.Characteristic.On), true)
  assert.equal(await read(light, hap.Characteristic.On), false)
  assert.equal(fan.testCharacteristic(hap.Characteristic.Brightness), false)

  await light.getCharacteristic(hap.Characteristic.On).handleSetRequest(true)
  assert.deepEqual(sent.at(-1), [{ functionClass: 'power', functionInstance: 'light-power', value: 'on' }])
  assert.equal(await read(light, hap.Characteristic.On), true, 'shows the new state before the next poll')
})

test('brightness 0 turns the light off instead of being ignored', async () => {
  const device = makeDevice('light', [
    { functionClass: 'power', value: 'on' },
    { functionClass: 'brightness', value: 80 },
  ])
  const { accessory, handler, sent } = setup(device)
  handler.update(device)
  const bulb = accessory.getService(hap.Service.Lightbulb)!

  await bulb.getCharacteristic(hap.Characteristic.Brightness).handleSetRequest(0)
  assert.deepEqual(sent.at(-1), [{ functionClass: 'power', functionInstance: '', value: 'off' }])

  await bulb.getCharacteristic(hap.Characteristic.Brightness).handleSetRequest(45)
  assert.deepEqual(sent.at(-1), [{ functionClass: 'brightness', functionInstance: '', value: 45 }])
  assert.equal(await read(bulb, hap.Characteristic.Brightness), 45)
})

test('a failed change is logged and reported to HomeKit', async () => {
  const device = makeDevice('switch', [{ functionClass: 'power', value: 'off' }])
  const { accessory, handler, errors, platform } = setup(device)
  handler.update(device)
  const sw = accessory.getService(hap.Service.Switch)!
  platform.failNext = true
  await assert.rejects(sw.getCharacteristic(hap.Characteristic.On).handleSetRequest(true))
  assert.match(errors.at(-1) ?? '', /Porch: could not turn on: network down/)
  assert.equal(await read(sw, hap.Characteristic.On), false, 'state is not changed when the request failed')
})

test('update pushes new values to HomeKit', () => {
  const device = makeDevice('light', [
    { functionClass: 'power', value: 'off' },
    { functionClass: 'brightness', value: 10 },
  ])
  const { accessory, handler } = setup(device)
  handler.update(
    makeDevice('light', [
      { functionClass: 'power', value: 'on' },
      { functionClass: 'brightness', value: 90 },
    ]),
  )
  const bulb = accessory.getService(hap.Service.Lightbulb)!
  assert.equal(bulb.getCharacteristic(hap.Characteristic.On).value, true)
  assert.equal(bulb.getCharacteristic(hap.Characteristic.Brightness).value, 90)
})
