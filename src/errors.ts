import { isAxiosError } from 'axios'
import { HubSpaceAuthError } from './hubspace'

/** A short, readable description of an error for the Homebridge log. Never includes request bodies or tokens. */
export function describeError(err: unknown): string {
  if (err instanceof HubSpaceAuthError) {
    return err.message
  }
  if (isAxiosError(err)) {
    if (err.response) {
      return `HTTP ${err.response.status} from ${err.config?.url?.split('?')[0] ?? 'Hubspace'}`
    }
    return err.code ? `${err.code} (${err.message})` : err.message
  }
  return err instanceof Error ? err.message : String(err)
}
