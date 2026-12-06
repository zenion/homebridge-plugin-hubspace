/* eslint-disable no-console */
/**
 * A small command-line tool for trying the Hubspace API without Homebridge.
 *
 *   HUBSPACE_USERNAME=you@example.com HUBSPACE_PASSWORD=... node dist/hscli.js list
 *   node dist/hscli.js get "Porch Light" [power]
 *   node dist/hscli.js set "Porch Light" power on [functionInstance]
 */
import { HubSpace, HubSpaceDevice } from './hubspace'
import { describeError } from './errors'

const USAGE = `Usage:
  hscli list                                          List devices and their functions
  hscli get <device name> [function]                  Show a device's current state
  hscli set <device name> <function> <value> [instance]  Change a value (numbers are sent as numbers)

Set HUBSPACE_USERNAME and HUBSPACE_PASSWORD in the environment.`

async function main(argv: string[]) {
  const [command, ...args] = argv
  if (!command || command === 'help' || command === '--help') {
    console.log(USAGE)
    return
  }

  const username = process.env.HUBSPACE_USERNAME
  const password = process.env.HUBSPACE_PASSWORD
  if (!username || !password) {
    throw new Error('Set HUBSPACE_USERNAME and HUBSPACE_PASSWORD in the environment.')
  }
  const hs = new HubSpace({ username, password })

  const findDevice = async (name: string): Promise<HubSpaceDevice> => {
    const devices = await hs.getDevices()
    const device = devices.find((d) => d.friendlyName === name)
    if (!device) {
      throw new Error(`No device named "${name}". Devices: ${devices.map((d) => d.friendlyName).join(', ')}`)
    }
    return device
  }

  switch (command) {
    case 'list': {
      const devices = await hs.getDevices()
      for (const d of devices) {
        const functions = [...new Set((d.description.functions ?? []).map((f) => f.functionClass))].join(', ')
        console.log(`${d.friendlyName}  [${d.description.device.deviceClass ?? 'unknown'}]  id=${d.id}\n  functions: ${functions}`)
      }
      break
    }
    case 'get': {
      const [name, functionClass] = args
      if (!name) {
        throw new Error(USAGE)
      }
      const device = await findDevice(name)
      const values = functionClass ? device.state.values.filter((v) => v.functionClass === functionClass) : device.state.values
      console.log(JSON.stringify({ id: device.id, metadeviceId: device.state.metadeviceId, values }, null, 2))
      break
    }
    case 'set': {
      const [name, functionClass, rawValue, functionInstance] = args
      if (!name || !functionClass || rawValue === undefined) {
        throw new Error(USAGE)
      }
      const value = rawValue.trim() !== '' && !Number.isNaN(Number(rawValue)) ? Number(rawValue) : rawValue
      const device = await findDevice(name)
      const result = await hs.setState(device.id, device.state.metadeviceId, [{ functionClass, functionInstance, value }])
      console.log(JSON.stringify(result, null, 2))
      break
    }
    default:
      throw new Error(`Unknown command "${command}".\n\n${USAGE}`)
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(describeError(err))
  process.exitCode = 1
})
