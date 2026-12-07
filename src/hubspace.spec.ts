import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'crypto'
import axios, { AxiosError, AxiosHeaders, AxiosResponse, InternalAxiosRequestConfig } from 'axios'

import { HubSpace, HubSpaceAuthError, HubSpaceTokens, findLoginFormAction, storeCookies } from './hubspace'

interface Reply {
  status?: number
  data?: unknown
  headers?: Record<string, string | string[]>
}
type Handler = (config: InternalAxiosRequestConfig, body: URLSearchParams | unknown) => Reply

/** An axios instance whose requests are answered by `handler`, with axios's normal status checks. */
function fakeHttp(handler: Handler) {
  const calls: { method: string; url: string; config: InternalAxiosRequestConfig }[] = []
  const http = axios.create({
    adapter: async (config) => {
      const url = config.url ?? ''
      calls.push({ method: (config.method ?? 'get').toUpperCase(), url, config })
      let body: unknown = config.data
      if (typeof body === 'string') {
        try {
          body = body.startsWith('{') ? JSON.parse(body) : new URLSearchParams(body)
        } catch {
          // leave as is
        }
      }
      const reply = handler(config, body)
      const response: AxiosResponse = {
        data: reply.data ?? '',
        status: reply.status ?? 200,
        statusText: '',
        headers: new AxiosHeaders(reply.headers as Record<string, string>),
        config,
      }
      const validate = config.validateStatus ?? ((s: number) => s >= 200 && s < 300)
      if (!validate(response.status)) {
        throw new AxiosError(`Request failed with status code ${response.status}`, 'ERR_BAD_RESPONSE', config, null, response)
      }
      return response
    },
  })
  return { http, calls }
}

const LOGIN_PAGE = `<html><form id="kc-form-login" onsubmit="return true;"
  action="https://accounts.hubspaceconnect.com/auth/realms/thd/login-actions/authenticate?session_code=abc&amp;execution=e1&amp;client_id=hubspace_android&amp;tab_id=t1&amp;client_data=cd" method="post"></form></html>`

/** A fake Hubspace that supports the whole login flow. */
function fakeHubspace(options: { acceptPassword?: boolean; refreshStatus?: number; rotateRefreshToken?: boolean } = {}) {
  const state = { tokenRequests: 0, passwordLogins: 0, accessTokenCount: 0, lastChallenge: '', put: undefined as unknown }
  const fake = fakeHttp((config, body): Reply => {
    const url = config.url ?? ''
    if (url.endsWith('/openid-connect/auth')) {
      state.lastChallenge = config.params.code_challenge
      return { data: LOGIN_PAGE, headers: { 'set-cookie': ['AUTH_SESSION_ID=sess1; Path=/; HttpOnly', 'KC_RESTART=r1; Path=/'] } }
    }
    if (url.includes('/login-actions/authenticate')) {
      assert.match(String(config.headers.Cookie), /AUTH_SESSION_ID=sess1/)
      assert.match(url, /client_data=cd/)
      state.passwordLogins++
      if (options.acceptPassword === false) {
        return { status: 200, data: '<span>Invalid username or password.</span>' }
      }
      return { status: 302, headers: { location: 'hubspace-app://loginredirect?state=x&session_state=s&code=CODE123' } }
    }
    if (url.endsWith('/openid-connect/token')) {
      state.tokenRequests++
      const params = body as URLSearchParams
      if (params.get('grant_type') === 'authorization_code') {
        assert.equal(params.get('code'), 'CODE123')
        const verifier = params.get('code_verifier') ?? ''
        const challenge = createHash('sha256').update(verifier).digest('base64url')
        assert.equal(challenge, state.lastChallenge, 'PKCE verifier must match the challenge')
        return { data: { access_token: `access-${++state.accessTokenCount}`, refresh_token: 'refresh-from-login', expires_in: 120 } }
      }
      if (options.refreshStatus) {
        return { status: options.refreshStatus, data: { error: 'invalid_grant' } }
      }
      return {
        data: {
          access_token: `access-${++state.accessTokenCount}`,
          refresh_token: options.rotateRefreshToken ? `refresh-rotated-${state.accessTokenCount}` : params.get('refresh_token'),
          expires_in: 120,
        },
      }
    }
    if (url.endsWith('/users/me')) {
      return { data: { accountAccess: [{ account: { accountId: 'acct-1' } }] } }
    }
    if (url.includes('/metadevices') && config.method === 'get') {
      assert.equal(config.headers.host, 'semantics2.afero.net')
      return {
        data: [
          { id: 'dev-1', typeId: 'metadevice.device', friendlyName: 'Porch', description: { device: {} }, state: { values: [] } },
          { id: 'room-1', typeId: 'metadevice.room', friendlyName: 'Room', description: { device: {} }, state: { values: [] } },
        ],
      }
    }
    if (url.includes('/state') && config.method === 'put') {
      state.put = body
      return { data: { values: [{ functionClass: 'power', value: 'on' }] } }
    }
    throw new Error(`Unexpected request ${config.method} ${url}`)
  })
  return { ...fake, state }
}

test('logs in with username and password, sends the session cookies, and saves tokens', async () => {
  const fake = fakeHubspace()
  const saved: HubSpaceTokens[] = []
  const hs = new HubSpace({ username: 'a@b.c', password: 'pw', http: fake.http, onTokens: (t) => saved.push(t) })

  const devices = await hs.getDevices()

  assert.deepEqual(
    devices.map((d) => d.id),
    ['dev-1'],
    'only real devices are returned',
  )
  assert.equal(fake.state.passwordLogins, 1)
  assert.deepEqual(saved.at(-1), { refreshToken: 'refresh-from-login', accountId: 'acct-1' })
})

test('reuses the access token instead of fetching a new one for every request', async () => {
  const fake = fakeHubspace()
  const hs = new HubSpace({ username: 'a@b.c', password: 'pw', http: fake.http })
  await hs.getDevices()
  await hs.getDevices()
  await hs.getDevices()
  assert.equal(fake.state.tokenRequests, 1, 'only the login token request')
})

test('starts from saved tokens without a password login', async () => {
  const fake = fakeHubspace()
  const hs = new HubSpace({ username: 'a@b.c', password: 'pw', http: fake.http, tokens: { refreshToken: 'saved', accountId: 'acct-1' } })
  await hs.getDevices()
  assert.equal(fake.state.passwordLogins, 0)
  assert.equal(fake.state.tokenRequests, 1)
})

test('saves a rotated refresh token', async () => {
  const fake = fakeHubspace({ rotateRefreshToken: true })
  const saved: HubSpaceTokens[] = []
  const hs = new HubSpace({
    username: 'a@b.c',
    password: 'pw',
    http: fake.http,
    tokens: { refreshToken: 'saved', accountId: 'acct-1' },
    onTokens: (t) => saved.push(t),
  })
  await hs.getDevices()
  assert.deepEqual(saved, [{ refreshToken: 'refresh-rotated-1', accountId: 'acct-1' }])
})

test('logs in again with the password when the saved refresh token is rejected', async () => {
  const fake = fakeHubspace({ refreshStatus: 400 })
  const hs = new HubSpace({ username: 'a@b.c', password: 'pw', http: fake.http, tokens: { refreshToken: 'expired', accountId: 'acct-1' } })
  const devices = await hs.getDevices()
  assert.equal(devices.length, 1)
  assert.equal(fake.state.passwordLogins, 1)
})

test('reports a wrong password clearly', async () => {
  const fake = fakeHubspace({ acceptPassword: false })
  const hs = new HubSpace({ username: 'a@b.c', password: 'wrong', http: fake.http })
  await assert.rejects(hs.getDevices(), (err: unknown) => err instanceof HubSpaceAuthError && /did not accept the login/.test(err.message))
})

test('reports a changed login page clearly', async () => {
  const fake = fakeHttp(() => ({ data: '<html>maintenance</html>' }))
  const hs = new HubSpace({ username: 'a@b.c', password: 'pw', http: fake.http })
  await assert.rejects(hs.login(), (err: unknown) => err instanceof HubSpaceAuthError && /login form/.test(err.message))
})

test('retries once with a new access token after a 401', async () => {
  let deviceCalls = 0
  let tokens = 0
  const fake = fakeHttp((config) => {
    const url = config.url ?? ''
    if (url.endsWith('/token')) {
      return { data: { access_token: `t${++tokens}`, expires_in: 3600 } }
    }
    deviceCalls++
    if (deviceCalls === 1) {
      return { status: 401 }
    }
    assert.equal(config.headers.Authorization, 'Bearer t2')
    return { data: [] }
  })
  const hs = new HubSpace({ username: 'a@b.c', password: 'pw', http: fake.http, tokens: { refreshToken: 'r', accountId: 'acct-1' } })
  assert.deepEqual(await hs.getDevices(), [])
  assert.equal(deviceCalls, 2)
})

test('setState sends the device id and only includes functionInstance when there is one', async () => {
  const fake = fakeHubspace()
  const hs = new HubSpace({ username: 'a@b.c', password: 'pw', http: fake.http, tokens: { refreshToken: 'r', accountId: 'acct-1' } })
  await hs.setState('dev-1', 'meta-1', [
    { functionClass: 'power', functionInstance: '', value: 'on' },
    { functionClass: 'power', functionInstance: 'outlet-2', value: 'off' },
  ])
  assert.deepEqual(fake.state.put, {
    metadeviceId: 'meta-1',
    values: [
      { functionClass: 'power', value: 'on' },
      { functionClass: 'power', functionInstance: 'outlet-2', value: 'off' },
    ],
  })
  assert.match(fake.calls.at(-1)!.url, /\/accounts\/acct-1\/metadevices\/dev-1\/state$/)
})

test('concurrent requests share one login', async () => {
  const fake = fakeHubspace()
  const hs = new HubSpace({ username: 'a@b.c', password: 'pw', http: fake.http })
  await Promise.all([hs.getDevices(), hs.getDevices(), hs.getDevices()])
  assert.equal(fake.state.passwordLogins, 1)
})

test('findLoginFormAction decodes the form URL', () => {
  assert.equal(
    findLoginFormAction(LOGIN_PAGE),
    'https://accounts.hubspaceconnect.com/auth/realms/thd/login-actions/authenticate?session_code=abc&execution=e1&client_id=hubspace_android&tab_id=t1&client_data=cd',
  )
  assert.equal(findLoginFormAction('<form action="/other"></form>'), undefined)
})

test('storeCookies keeps only name and value', () => {
  const cookies = new Map<string, string>()
  storeCookies(cookies, ['A=1; Path=/; HttpOnly', 'B=x=y; Secure'])
  storeCookies(cookies, 'A=2')
  assert.deepEqual(
    [...cookies],
    [
      ['A', '2'],
      ['B', 'x=y'],
    ],
  )
})
