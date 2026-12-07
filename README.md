<p align="center">
  <img src="https://github.com/homebridge/branding/raw/master/logos/homebridge-wordmark-logo-vertical.png" width="150">
</p>

# Hubspace plugin for Homebridge

Control Home Depot **Hubspace** devices from Apple Home (HomeKit): lights, ceiling fans, smart plugs and switches.

This plugin talks to the Hubspace cloud with the same login as the Hubspace app. Hubspace has no public API, so a change on Hubspace's side can break the plugin.

## What shows up in HomeKit

| Hubspace device | HomeKit accessory |
| --- | --- |
| Light (dimmable or not) | Lightbulb, with Brightness when the light can dim |
| Ceiling or exhaust fan | Fan (on/off) |
| Fan with a light | A Fan and a Lightbulb |
| Smart plug / outlet | Outlet (one per outlet on power strips) |
| Switch, or anything else with an on/off control | Switch |

Devices without an on/off control are skipped. Fan speed, color and color temperature aren't supported yet.

## Install

Search for **Hubspace** in the Homebridge UI, or run:

```bash
npm install -g homebridge-plugin-hubspace
```

To install this fork straight from GitHub:

```bash
npm install -g github:lebettega/homebridge-plugin-hubspace
```

## Configure

Use the plugin settings in the Homebridge UI, or add this to `config.json`:

```json
{
  "platforms": [
    {
      "platform": "hubspace",
      "name": "Hubspace",
      "username": "you@example.com",
      "password": "your-hubspace-password",
      "pollingInterval": 30
    }
  ]
}
```

| Option | Required | Description |
| --- | --- | --- |
| `username` | yes | The email you sign in to the Hubspace app with. |
| `password` | yes | Your Hubspace password. |
| `pollingInterval` | no | How often, in seconds, to read device state from Hubspace. Default 30, minimum 10. Changes made from HomeKit show right away; this only affects how fast changes made elsewhere (the Hubspace app, a wall switch) appear. |

After the first login, the plugin saves its Hubspace login token in the Homebridge storage folder (`hubspace/`), so restarts don't need a full password login. Delete that folder to force a fresh login.

The `refreshToken`, `accessToken` and `accountId` options from version 1.0 are no longer used and can be removed.

## How it works

- The plugin reads all devices from Hubspace once per polling interval and answers HomeKit from that saved state, so the Home app stays fast and Hubspace isn't flooded with requests.
- Changes from HomeKit are sent immediately, and the device is checked again two seconds later to confirm.
- If Hubspace can't be reached three times in a row, accessories show as **Not Responding** until it's back.
- If Hubspace is unreachable when Homebridge starts, the plugin keeps retrying, waiting longer each time, up to 10 minutes between tries.
- Accessories for devices removed from your Hubspace account are removed from HomeKit when Homebridge restarts.

## Upgrading from 1.0

Version 1.0 showed every device as a dimmable light. Version 1.1 shows plugs as outlets, switches as switches and fans as fans. Lights keep their existing HomeKit accessory, rooms and automations. Devices that change type, such as a plug that was showing as a light, get a new service, so check automations that used them.

## Troubleshooting

- **"Hubspace did not accept the login"**: check the email and password by signing in to the Hubspace app. Accounts that sign in with Google or Apple, or that need extra verification, aren't supported.
- **"Could not find the Hubspace login form"**: Hubspace changed its login page. Please open an issue.
- **A device is missing**: run Homebridge in debug mode (`-D`) and look for `Skipping "<name>"`. Then open an issue with the output of the test tool below.

### Test tool

The repo includes a small command-line tool for checking what Hubspace returns:

```bash
npm install && npm run build
export HUBSPACE_USERNAME='you@example.com'
export HUBSPACE_PASSWORD='your-password'
npm run cli -- list
npm run cli -- get "Porch Light"
npm run cli -- set "Porch Light" power on
```

## Development

```bash
npm install
npm run lint
npm test
npm run build
npm run watch   # builds, links, and runs Homebridge with the plugin, restarting on changes
```

Requires Node.js 20, 22 or 24, and Homebridge 1.8 or later (2.x supported).
