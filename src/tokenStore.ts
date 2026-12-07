import { createHash } from 'crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { HubSpaceTokens } from './hubspace'

/**
 * Keeps the Hubspace refresh token and account ID on disk, so a Homebridge restart doesn't need a full password login.
 * There's one file per account, so changing the email in the config never reuses another account's tokens.
 */
export class TokenStore {
  readonly file: string

  constructor(storageDir: string, username: string) {
    const key = createHash('sha256').update(username.trim().toLowerCase()).digest('hex').slice(0, 16)
    this.file = join(storageDir, 'hubspace', `${key}.json`)
  }

  load(): HubSpaceTokens | undefined {
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'))
      if (typeof data?.refreshToken === 'string' && typeof data?.accountId === 'string' && data.refreshToken && data.accountId) {
        return { refreshToken: data.refreshToken, accountId: data.accountId }
      }
    } catch {
      // No saved tokens yet, or the file is unreadable: fall back to a password login.
    }
    return undefined
  }

  save(tokens: HubSpaceTokens) {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file, JSON.stringify(tokens), { mode: 0o600 })
  }
}
