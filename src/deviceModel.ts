import { HubSpaceDevice } from './hubspace'

/** The HomeKit service a Hubspace power control is shown as. */
export type ServiceKind = 'light' | 'fan' | 'outlet' | 'switch'

/** One on/off control of a device. Most devices have one; power strips and fan/light combos have several. */
export interface PowerControl {
  /** The Hubspace functionInstance, or '' when the device has a single unnamed power function. */
  instance: string
  kind: ServiceKind
}

function normalizeInstance(instance: string | null | undefined) {
  return instance ?? ''
}

/** The kind of HomeKit service a device's class maps to. */
export function kindForDeviceClass(deviceClass: string | undefined): ServiceKind {
  const cls = (deviceClass ?? '').toLowerCase()
  if (cls.includes('light')) {
    return 'light'
  }
  if (cls.includes('fan')) {
    return 'fan'
  }
  if (cls.includes('outlet') || cls.includes('plug')) {
    return 'outlet'
  }
  return 'switch'
}

/** Lists the device's power functions, each with the HomeKit service it should appear as. */
export function powerControls(device: HubSpaceDevice): PowerControl[] {
  const instances: string[] = []
  const add = (instance: string | null | undefined) => {
    const normalized = normalizeInstance(instance)
    if (!instances.includes(normalized)) {
      instances.push(normalized)
    }
  }
  for (const value of device.state?.values ?? []) {
    if (value.functionClass === 'power') {
      add(value.functionInstance)
    }
  }
  for (const fn of device.description?.functions ?? []) {
    if (fn.functionClass === 'power') {
      add(fn.functionInstance)
    }
  }

  const deviceKind = kindForDeviceClass(device.description?.device?.deviceClass)
  return instances.map((instance) => {
    const name = instance.toLowerCase()
    let kind = deviceKind
    if (name.includes('light')) {
      kind = 'light'
    } else if (name.includes('fan')) {
      kind = 'fan'
    }
    return { instance, kind }
  })
}

export function hasFunction(device: HubSpaceDevice, functionClass: string): boolean {
  return (
    (device.state?.values ?? []).some((v) => v.functionClass === functionClass) ||
    (device.description?.functions ?? []).some((f) => f.functionClass === functionClass)
  )
}

/**
 * Finds the state entry of a function. When `instance` is given, the entry for that instance is preferred,
 * and the first entry of the function class is used otherwise.
 */
export function findStateEntry(device: HubSpaceDevice, functionClass: string, instance?: string) {
  const values = (device.state?.values ?? []).filter((v) => v.functionClass === functionClass)
  if (instance !== undefined) {
    const exact = values.find((v) => normalizeInstance(v.functionInstance) === instance)
    if (exact) {
      return exact
    }
  }
  return values[0]
}

export function findStateValue(device: HubSpaceDevice, functionClass: string, instance?: string): unknown {
  return findStateEntry(device, functionClass, instance)?.value
}

/** Updates the saved state right after a change, so HomeKit shows it before the next poll. */
export function setLocalStateValue(device: HubSpaceDevice, functionClass: string, instance: string, value: unknown) {
  if (!device.state) {
    return
  }
  device.state.values = device.state.values ?? []
  const existing = device.state.values.find((v) => v.functionClass === functionClass && normalizeInstance(v.functionInstance) === instance)
  if (existing) {
    existing.value = value
  } else {
    device.state.values.push({ functionClass, functionInstance: instance || undefined, value })
  }
}

export function parsePower(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'string') {
    const v = value.toLowerCase()
    if (v === 'on') {
      return true
    }
    if (v === 'off') {
      return false
    }
  }
  return undefined
}

/** Parses a brightness value into a whole number from 0 to 100. */
export function parseBrightness(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (!Number.isFinite(n)) {
    return undefined
  }
  return Math.min(100, Math.max(0, Math.round(n)))
}

/** Turns an instance name like "light-power" into a label like "Light Power". */
export function instanceLabel(instance: string): string {
  return instance
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ')
}

/**
 * The HomeKit ID for a device. Earlier versions used the Hubspace ID directly, so a valid UUID is kept as it is,
 * which preserves rooms and automations. Anything else gets an ID generated from it.
 */
export function accessoryUuid(deviceId: string, uuid: { isValid(id: string): boolean; generate(data: string): string }): string {
  return uuid.isValid(deviceId) ? deviceId : uuid.generate(deviceId)
}
