import { API, Characteristic, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service } from 'homebridge'

import { PLATFORM_NAME, PLUGIN_NAME } from './settings'
import { HubspacePlatformAccessory } from './platformAccessory'
import { FunctionStateValue, HubSpace, HubSpaceDevice } from './hubspace'
import { describeError } from './errors'
import { accessoryUuid, powerControls } from './deviceModel'
import { TokenStore } from './tokenStore'

const DEFAULT_POLL_INTERVAL_S = 30
const MIN_POLL_INTERVAL_S = 10
// How soon to check a device again after changing it, to pick up its confirmed state.
const REFRESH_AFTER_SET_MS = 2_000
// After this many failed checks in a row, accessories show as "Not Responding".
const FAILURES_BEFORE_UNREACHABLE = 3
const STARTUP_RETRY_MIN_MS = 10_000
const STARTUP_RETRY_MAX_MS = 10 * 60_000

export class HubspaceHomebridgePlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service
  public readonly Characteristic: typeof Characteristic

  private readonly cachedAccessories = new Map<string, PlatformAccessory>()
  private readonly handlers = new Map<string, HubspacePlatformAccessory>()
  private readonly pollIntervalMs: number
  private client?: HubSpace
  private pollTimer?: NodeJS.Timeout
  private refreshInFlight?: Promise<void>
  private consecutiveFailures = 0
  private stopped = false

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Characteristic = this.api.hap.Characteristic
    this.Service = this.api.hap.Service

    const interval = Number(config.pollingInterval)
    this.pollIntervalMs =
      Math.max(MIN_POLL_INTERVAL_S, Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_POLL_INTERVAL_S) * 1000

    if (!config.username || !config.password) {
      this.log.error('Set your Hubspace email and password in the plugin settings.')
      return
    }

    const tokenStore = new TokenStore(this.api.user.storagePath(), String(config.username))
    this.client = new HubSpace({
      username: String(config.username),
      password: String(config.password),
      tokens: tokenStore.load(),
      onTokens: (tokens) => {
        try {
          tokenStore.save(tokens)
        } catch (err) {
          this.log.warn(`Could not save the Hubspace login to ${tokenStore.file}: ${describeError(err)}`)
        }
      },
    })

    this.api.on('didFinishLaunching', () => {
      void this.start()
    })
    this.api.on('shutdown', () => {
      this.stopped = true
      clearTimeout(this.pollTimer)
    })
  }

  /** Called by Homebridge for each accessory restored from its cache at startup. */
  configureAccessory(accessory: PlatformAccessory) {
    this.log.debug('Loading accessory from cache:', accessory.displayName)
    this.cachedAccessories.set(accessory.UUID, accessory)
  }

  /** Sends a change to Hubspace, then checks the device again shortly after. */
  async setDeviceState(device: HubSpaceDevice, values: FunctionStateValue[]) {
    if (!this.client) {
      throw new Error('Hubspace is not configured')
    }
    await this.client.setState(device.id, device.state?.metadeviceId ?? device.id, values)
    this.schedulePoll(REFRESH_AFTER_SET_MS)
  }

  private async start() {
    // Cached accessories show as "Not Responding" until Hubspace answers.
    for (const accessory of this.cachedAccessories.values()) {
      if (accessory.context.device && !this.handlers.has(accessory.UUID)) {
        this.handlers.set(accessory.UUID, new HubspacePlatformAccessory(this, accessory))
      }
    }

    let retryMs = STARTUP_RETRY_MIN_MS
    while (!this.stopped) {
      try {
        const devices = await this.client!.getDevices()
        this.syncAccessories(devices, true)
        this.log.info(`Connected to Hubspace: ${devices.length} device(s). Checking for changes every ${this.pollIntervalMs / 1000}s.`)
        break
      } catch (err) {
        this.log.error(`Could not load devices from Hubspace: ${describeError(err)}. Trying again in ${Math.round(retryMs / 1000)}s.`)
        await sleep(retryMs)
        retryMs = Math.min(retryMs * 2, STARTUP_RETRY_MAX_MS)
      }
    }
    this.schedulePoll()
  }

  private schedulePoll(delayMs = this.pollIntervalMs) {
    if (this.stopped) {
      return
    }
    clearTimeout(this.pollTimer)
    this.pollTimer = setTimeout(async () => {
      await this.refresh()
      this.schedulePoll()
    }, delayMs)
  }

  private refresh(): Promise<void> {
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.poll().finally(() => {
        this.refreshInFlight = undefined
      })
    }
    return this.refreshInFlight
  }

  private async poll() {
    try {
      const devices = await this.client!.getDevices()
      if (this.consecutiveFailures >= FAILURES_BEFORE_UNREACHABLE) {
        this.log.info('Hubspace is reachable again.')
      }
      this.consecutiveFailures = 0
      // Never remove accessories while polling: a device missing from one response shouldn't lose its HomeKit rooms.
      this.syncAccessories(devices, false)
    } catch (err) {
      this.consecutiveFailures++
      if (this.consecutiveFailures === 1) {
        this.log.warn(`Could not check Hubspace devices: ${describeError(err)}`)
      }
      if (this.consecutiveFailures === FAILURES_BEFORE_UNREACHABLE) {
        this.log.error(`Hubspace failed ${FAILURES_BEFORE_UNREACHABLE} checks in a row; accessories will show as Not Responding.`)
        for (const handler of this.handlers.values()) {
          handler.markUnreachable()
        }
      }
    }
  }

  private syncAccessories(devices: HubSpaceDevice[], removeStale: boolean) {
    const seen = new Set<string>()

    for (const device of devices) {
      if (powerControls(device).length === 0) {
        this.log.debug(`Skipping "${device.friendlyName}": no on/off control this plugin supports.`)
        continue
      }
      const uuid = accessoryUuid(device.id, this.api.hap.uuid)
      seen.add(uuid)

      let accessory = this.cachedAccessories.get(uuid)
      if (!accessory) {
        this.log.info('Adding new accessory:', device.friendlyName)
        accessory = new this.api.platformAccessory(device.friendlyName, uuid)
        accessory.context.device = device
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
        this.cachedAccessories.set(uuid, accessory)
      } else if (!this.handlers.has(uuid) || removeStale) {
        accessory.context.device = device
        this.api.updatePlatformAccessories([accessory])
      }

      let handler = this.handlers.get(uuid)
      if (!handler) {
        handler = new HubspacePlatformAccessory(this, accessory)
        this.handlers.set(uuid, handler)
      }
      handler.update(device)
    }

    // An empty list is more likely a Hubspace hiccup than an account with no devices, so keep everything then.
    if (removeStale && devices.length > 0) {
      for (const [uuid, accessory] of this.cachedAccessories) {
        if (!seen.has(uuid)) {
          this.log.info('Removing accessory no longer in Hubspace:', accessory.displayName)
          this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
          this.cachedAccessories.delete(uuid)
          this.handlers.delete(uuid)
        }
      }
    }
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms).unref())
}
