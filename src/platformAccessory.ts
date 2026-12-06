import { CharacteristicValue, PlatformAccessory, Service } from 'homebridge'

import { HubspaceHomebridgePlatform } from './platform'
import { describeError } from './errors'
import { HubSpaceDevice } from './hubspace'
import {
  PowerControl,
  findStateEntry,
  findStateValue,
  hasFunction,
  instanceLabel,
  parseBrightness,
  parsePower,
  powerControls,
  setLocalStateValue,
} from './deviceModel'

interface ServiceBinding {
  control: PowerControl
  service: Service
  hasBrightness: boolean
}

/**
 * One Hubspace device in HomeKit. HomeKit reads come from the state saved by the platform's last check,
 * so they answer instantly; changes are sent to Hubspace straight away.
 */
export class HubspacePlatformAccessory {
  private device: HubSpaceDevice
  private reachable = false
  private readonly bindings: ServiceBinding[] = []

  constructor(
    private readonly platform: HubspaceHomebridgePlatform,
    private readonly accessory: PlatformAccessory,
  ) {
    this.device = accessory.context.device as HubSpaceDevice
    const { Service: S, Characteristic: C } = this.platform

    const info = this.device.description?.device ?? {}
    this.accessory
      .getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, info.manufacturerName || 'Hubspace')
      .setCharacteristic(C.Model, info.model || info.defaultName || 'Hubspace device')
      .setCharacteristic(C.SerialNumber, this.device.deviceId || this.device.id)

    const controls = powerControls(this.device)
    const brightnessSupported = hasFunction(this.device, 'brightness')
    const keep = new Set<Service>()

    for (const control of controls) {
      const serviceType = this.serviceTypeFor(control)
      // A device with a single power control keeps the unnamed service earlier versions created.
      const subtype = controls.length > 1 ? control.instance || 'default' : undefined
      const name =
        controls.length > 1 && control.instance
          ? `${this.device.friendlyName} ${instanceLabel(control.instance)}`
          : this.device.friendlyName

      const service = subtype
        ? this.accessory.getServiceById(serviceType, subtype) || this.accessory.addService(serviceType, name, subtype)
        : this.accessory.getService(serviceType) || this.accessory.addService(serviceType, name)
      service.setCharacteristic(C.Name, name)
      keep.add(service)

      service
        .getCharacteristic(C.On)
        .onGet(() => this.getPower(control))
        .onSet((value) => this.setPower(control, value))

      const hasBrightness = control.kind === 'light' && brightnessSupported
      if (hasBrightness) {
        service
          .getCharacteristic(C.Brightness)
          .onGet(() => this.getBrightness(control))
          .onSet((value) => this.setBrightness(control, value))
      } else if (service.testCharacteristic(C.Brightness)) {
        // Earlier versions added Brightness to every device.
        service.removeCharacteristic(service.getCharacteristic(C.Brightness))
      }

      this.bindings.push({ control, service, hasBrightness })
    }

    // Remove services left over from earlier versions, which showed every device as a light.
    for (const service of [...this.accessory.services]) {
      if (service.UUID !== S.AccessoryInformation.UUID && !keep.has(service)) {
        this.accessory.removeService(service)
      }
    }
  }

  /** Called by the platform with the latest state from Hubspace. */
  update(device: HubSpaceDevice) {
    this.device = device
    this.reachable = true
    const C = this.platform.Characteristic
    for (const { control, service, hasBrightness } of this.bindings) {
      const on = parsePower(findStateValue(device, 'power', control.instance))
      if (on !== undefined) {
        service.updateCharacteristic(C.On, on)
      }
      if (hasBrightness) {
        const brightness = parseBrightness(findStateValue(device, 'brightness', control.instance))
        if (brightness !== undefined) {
          service.updateCharacteristic(C.Brightness, brightness)
        }
      }
    }
  }

  markUnreachable() {
    this.reachable = false
  }

  private serviceTypeFor(
    control: PowerControl,
  ): typeof Service.Lightbulb | typeof Service.Fan | typeof Service.Outlet | typeof Service.Switch {
    const S = this.platform.Service
    switch (control.kind) {
      case 'light':
        return S.Lightbulb
      case 'fan':
        return S.Fan
      case 'outlet':
        return S.Outlet
      default:
        return S.Switch
    }
  }

  private notResponding() {
    const { HapStatusError, HAPStatus } = this.platform.api.hap
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  private getPower(control: PowerControl): CharacteristicValue {
    if (!this.reachable) {
      throw this.notResponding()
    }
    return parsePower(findStateValue(this.device, 'power', control.instance)) ?? false
  }

  private async setPower(control: PowerControl, value: CharacteristicValue) {
    const power = value ? 'on' : 'off'
    await this.send(`turn ${power}`, [{ functionClass: 'power', functionInstance: control.instance, value: power }])
    setLocalStateValue(this.device, 'power', control.instance, power)
  }

  private getBrightness(control: PowerControl): CharacteristicValue {
    if (!this.reachable) {
      throw this.notResponding()
    }
    return parseBrightness(findStateValue(this.device, 'brightness', control.instance)) ?? 100
  }

  private async setBrightness(control: PowerControl, value: CharacteristicValue) {
    const brightness = parseBrightness(value) ?? 0
    if (brightness === 0) {
      // HomeKit uses brightness 0 to mean off.
      await this.setPower(control, false)
      return
    }
    const instance = findStateEntry(this.device, 'brightness', control.instance)?.functionInstance ?? ''
    await this.send(`set brightness to ${brightness}%`, [{ functionClass: 'brightness', functionInstance: instance, value: brightness }])
    setLocalStateValue(this.device, 'brightness', instance, brightness)
  }

  private async send(action: string, values: Parameters<HubspaceHomebridgePlatform['setDeviceState']>[1]) {
    try {
      await this.platform.setDeviceState(this.device, values)
      this.platform.log.debug(`${this.device.friendlyName}: ${action}`)
    } catch (err) {
      this.platform.log.error(`${this.device.friendlyName}: could not ${action}: ${describeError(err)}`)
      throw this.notResponding()
    }
  }
}
