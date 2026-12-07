import axios, { AxiosInstance, AxiosResponse, isAxiosError } from 'axios'
import { createHash, randomBytes } from 'crypto'

const AUTH_BASE = 'https://accounts.hubspaceconnect.com/auth/realms/thd'
const API_BASE = 'https://api2.afero.net/v1'
// The Hubspace app sends its data requests to api2.afero.net with this Host header.
const DATA_HOST = 'semantics2.afero.net'
const CLIENT_ID = 'hubspace_android'
const REDIRECT_URI = 'hubspace-app://loginredirect'
const REQUEST_TIMEOUT_MS = 15_000
// Refresh the access token this long before it actually expires.
const TOKEN_EXPIRY_MARGIN_MS = 60_000
const DEFAULT_ACCESS_TOKEN_LIFETIME_S = 120

/** Thrown when Hubspace rejects the login or the login flow cannot be completed. */
export class HubSpaceAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HubSpaceAuthError'
  }
}

export interface HubSpaceTokens {
  refreshToken: string
  accountId: string
}

export interface HubSpaceOptions {
  username: string
  password: string
  /** Tokens saved from an earlier session, so a restart doesn't need a full password login. */
  tokens?: Partial<HubSpaceTokens>
  /** Called whenever the refresh token or account ID changes, so they can be saved. */
  onTokens?: (tokens: HubSpaceTokens) => void
  /** HTTP client to use; tests pass one with a fake adapter. */
  http?: AxiosInstance
}

export interface FunctionStateValue {
  functionClass: string
  functionInstance?: string | null
  value: unknown
}

export class HubSpace {
  private readonly username: string
  private readonly password: string
  private readonly onTokens?: (tokens: HubSpaceTokens) => void
  private readonly http: AxiosInstance

  private refreshToken: string
  private accountId: string
  private accessToken = ''
  private accessTokenExpiresAt = 0

  private loginInFlight?: Promise<void>
  private tokenInFlight?: Promise<string>

  constructor(options: HubSpaceOptions) {
    this.username = options.username
    this.password = options.password
    this.onTokens = options.onTokens
    this.refreshToken = options.tokens?.refreshToken ?? ''
    this.accountId = options.tokens?.accountId ?? ''
    this.http = options.http ?? axios.create({ timeout: REQUEST_TIMEOUT_MS })
  }

  get isLoggedIn() {
    return Boolean(this.refreshToken && this.accountId)
  }

  /**
   * Makes sure the client has a refresh token and account ID.
   * Uses saved tokens when there are some, unless `force` is set.
   */
  async login(force = false): Promise<void> {
    if (!force && this.isLoggedIn) {
      return
    }
    if (!this.loginInFlight) {
      this.loginInFlight = this.passwordLogin().finally(() => {
        this.loginInFlight = undefined
      })
    }
    return this.loginInFlight
  }

  /** Lists the account's devices, with their current state. */
  async getDevices(): Promise<HubSpaceDevice[]> {
    await this.login()
    const { data } = await this.apiRequest<HubSpaceDevice[]>('get', `/accounts/${this.accountId}/metadevices`, {
      params: { expansions: 'state' },
    })
    if (!Array.isArray(data)) {
      throw new Error('Unexpected response from Hubspace when listing devices')
    }
    return data.filter((device) => device.typeId === 'metadevice.device')
  }

  /** Changes one or more function values on a device, such as power or brightness. */
  async setState(deviceId: string, metadeviceId: string, values: FunctionStateValue[]): Promise<FunctionStateValue[]> {
    await this.login()
    const body = {
      metadeviceId,
      values: values.map((v) => {
        const value: FunctionStateValue = { functionClass: v.functionClass, value: v.value }
        if (v.functionInstance) {
          value.functionInstance = v.functionInstance
        }
        return value
      }),
    }
    const { data } = await this.apiRequest<{ values?: FunctionStateValue[] }>(
      'put',
      `/accounts/${this.accountId}/metadevices/${encodeURIComponent(deviceId)}/state`,
      { data: body },
    )
    return data?.values ?? []
  }

  async getAccountInfo() {
    const token = await this.getAccessToken()
    const { data } = await this.http.get(`${API_BASE}/users/me`, { headers: { Authorization: `Bearer ${token}` } })
    return data
  }

  /** Sends an authenticated request to the device API, and retries once with a new token after a 401. */
  private async apiRequest<T>(
    method: 'get' | 'put',
    path: string,
    options: { params?: Record<string, string>; data?: unknown } = {},
  ): Promise<AxiosResponse<T>> {
    const send = async () => {
      const token = await this.getAccessToken()
      return this.http.request<T>({
        method,
        url: `${API_BASE}${path}`,
        params: options.params,
        data: options.data,
        headers: { Authorization: `Bearer ${token}`, host: DATA_HOST },
      })
    }
    try {
      return await send()
    } catch (err) {
      if (isAxiosError(err) && err.response?.status === 401) {
        this.accessToken = ''
        this.accessTokenExpiresAt = 0
        return send()
      }
      throw err
    }
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.accessTokenExpiresAt - TOKEN_EXPIRY_MARGIN_MS) {
      return this.accessToken
    }
    if (!this.tokenInFlight) {
      this.tokenInFlight = this.refreshAccessToken().finally(() => {
        this.tokenInFlight = undefined
      })
    }
    return this.tokenInFlight
  }

  private async refreshAccessToken(): Promise<string> {
    if (!this.refreshToken) {
      await this.login(true)
      return this.accessToken
    }
    try {
      const { data } = await this.http.post(
        `${AUTH_BASE}/protocol/openid-connect/token`,
        new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: CLIENT_ID,
          scope: 'openid email offline_access profile',
          refresh_token: this.refreshToken,
        }),
      )
      this.storeTokenResponse(data)
      return this.accessToken
    } catch (err) {
      // 400 (invalid_grant) or 401 means the refresh token expired or was revoked: log in again with the password.
      if (isAxiosError(err) && (err.response?.status === 400 || err.response?.status === 401)) {
        this.refreshToken = ''
        await this.login(true)
        return this.accessToken
      }
      throw err
    }
  }

  private storeTokenResponse(data: { access_token?: string; refresh_token?: string; expires_in?: number }) {
    if (!data?.access_token) {
      throw new HubSpaceAuthError('Hubspace did not return an access token')
    }
    this.accessToken = data.access_token
    this.accessTokenExpiresAt = Date.now() + (data.expires_in ?? DEFAULT_ACCESS_TOKEN_LIFETIME_S) * 1000
    // The server may hand out a new refresh token each time; the old one can stop working.
    if (data.refresh_token && data.refresh_token !== this.refreshToken) {
      this.refreshToken = data.refresh_token
      this.notifyTokens()
    }
  }

  private notifyTokens() {
    if (this.onTokens && this.isLoggedIn) {
      this.onTokens({ refreshToken: this.refreshToken, accountId: this.accountId })
    }
  }

  /** Full login with username and password, the same way the Hubspace Android app does it. */
  private async passwordLogin(): Promise<void> {
    const codeVerifier = base64Url(randomBytes(64))
    const codeChallenge = base64Url(createHash('sha256').update(codeVerifier).digest())
    // A fresh set of cookies for each login, so an old session can't change what the login page returns.
    const cookies = new Map<string, string>()

    const authResp = await this.http.get<string>(`${AUTH_BASE}/protocol/openid-connect/auth`, {
      params: {
        response_type: 'code',
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        scope: 'openid offline_access',
      },
      responseType: 'text',
    })
    storeCookies(cookies, authResp.headers['set-cookie'])

    const formAction = findLoginFormAction(String(authResp.data))
    if (!formAction) {
      throw new HubSpaceAuthError('Could not find the Hubspace login form. Hubspace may have changed its login page.')
    }

    const loginResp = await this.http.post(formAction, new URLSearchParams({ username: this.username, password: this.password }), {
      headers: { Cookie: cookieHeader(cookies) },
      maxRedirects: 0,
      responseType: 'text',
      validateStatus: (status) => status === 200 || status === 302,
    })
    if (loginResp.status !== 302) {
      throw new HubSpaceAuthError(
        'Hubspace did not accept the login. Check the email and password. Accounts that need extra verification are not supported.',
      )
    }

    const code = getRedirectParam(loginResp.headers.location, 'code')
    if (!code) {
      const error = getRedirectParam(loginResp.headers.location, 'error')
      throw new HubSpaceAuthError(`Hubspace login failed${error ? `: ${error}` : ''}`)
    }

    const { data } = await this.http.post(
      `${AUTH_BASE}/protocol/openid-connect/token`,
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: CLIENT_ID,
        code_verifier: codeVerifier,
        code,
        redirect_uri: REDIRECT_URI,
      }),
    )
    if (!data?.refresh_token) {
      throw new HubSpaceAuthError('Hubspace did not return a refresh token')
    }
    this.refreshToken = ''
    this.storeTokenResponse(data)

    const accountInfo = await this.getAccountInfo()
    const accountId = accountInfo?.accountAccess?.[0]?.account?.accountId
    if (!accountId) {
      throw new HubSpaceAuthError('Could not find a Hubspace account for this login')
    }
    this.accountId = accountId
    this.notifyTokens()
  }
}

function base64Url(buffer: Buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Finds the URL the login form posts to. */
export function findLoginFormAction(html: string): string | undefined {
  const match =
    html.match(/<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/i) ??
    html.match(/<form[^>]*action="([^"]+)"[^>]*id="kc-form-login"/i) ??
    html.match(/action="([^"]*login-actions\/authenticate[^"]*)"/i)
  if (!match) {
    return undefined
  }
  return match[1].replace(/&amp;/g, '&')
}

export function storeCookies(cookies: Map<string, string>, setCookie: string[] | string | undefined) {
  const headers = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []
  for (const header of headers) {
    const pair = header.split(';')[0]
    const eq = pair.indexOf('=')
    if (eq > 0) {
      cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }
}

function cookieHeader(cookies: Map<string, string>) {
  return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ')
}

function getRedirectParam(location: unknown, name: string): string | undefined {
  if (typeof location !== 'string') {
    return undefined
  }
  try {
    const url = new URL(location)
    return url.searchParams.get(name) ?? new URLSearchParams(url.hash.replace(/^#/, '')).get(name) ?? undefined
  } catch {
    return undefined
  }
}

export interface HubSpaceDeviceFunction {
  id?: string
  functionClass: string
  functionInstance?: string | null
  type?: string
  values?: {
    name: string
    range?: { min?: number; max?: number; step?: number }
  }[]
}

export interface HubSpaceDevice {
  id: string
  deviceId?: string
  typeId: string
  friendlyName: string
  description: {
    device: {
      defaultName?: string
      manufacturerName?: string
      model?: string
      type?: string
      deviceClass?: string
    }
    functions?: HubSpaceDeviceFunction[]
  }
  state: {
    metadeviceId: string
    values: {
      functionClass: string
      functionInstance?: string | null
      value: unknown
      lastUpdateTime?: number
    }[]
  }
}
