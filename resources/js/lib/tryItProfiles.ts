import { ref } from 'vue'

import { t } from '@/lib/i18n'
import type { TryItProfile } from '@/lib/tryIt'
import {
  currentSessionApi,
  discardMissingProfile,
  selectedProfileIdOf,
  switchProfile,
} from '@/lib/tryItSession'

export interface StoredTryItProfile extends TryItProfile {
  server_variables?: Record<string, string>
}

/**
 * Where this installation keeps profiles, mirroring `AuthProfileStore::MODE_*`. The
 * panel never chooses it — the server states it on the mount element — and it changes
 * nothing but what the panel PROMISES the reader about a credential's lifetime.
 */
export type ProfileStorageMode = 'session' | 'persistent'

/**
 * Used when the mount element names the persistent mode without a lifetime, which an
 * older published `docs.blade.php` would. It matches the shipped config default
 * (`try_it.profile_persistence.ttl_minutes`), so the sentence keeps a plausible number
 * rather than a hole; the warning itself does not depend on it.
 */
export const DEFAULT_PROFILE_LIFETIME_MINUTES = 60 * 24 * 30

export interface ProfileCredentialInput {
  label: string
  baseUrl: string
  serverVariables: Record<string, string>
  scheme: TryItProfile['scheme']
  credential: string
  credentialHeader: string
  /**
   * Ties the profile to what produced it (an operation key for an auto-saved login). The
   * server atomically replaces every profile carrying the same source and reports their
   * ids in `replaced`. Manual profiles send none, so they are never replaced.
   */
  source?: string
}

export interface ProfileEndpoint {
  baseUrl: string
  csrfToken: string
}

/**
 * The profile list is shared: the settings panel manages it and every try-it panel
 * reads it, so one fetch serves the whole page. It is in-memory only — nothing here
 * is written to web storage, and the list never carries a usable credential anyway;
 * the server returns a masked hint.
 */
export const profiles = ref<StoredTryItProfile[]>([])
export const loadingProfiles = ref(false)
export const profileError = ref('')
export const profileDenied = ref('')

// Both panels load on mount, so two requests can be in flight at once. An older answer
// landing last would replace a newer list and then drop the selection through
// discardMissingProfile, so only the newest load generation is allowed to write, while
// concurrent `createProfile` / `deleteProfile` mutations are merged so neither existing
// server profiles nor newly created local profiles are dropped.
let loadGeneration = 0
let resetEpoch = 0
const locallyCreatedProfiles = new Map<string, StoredTryItProfile>()
const deletedOrReplacedIds = new Set<string>()

export async function loadProfiles(target: ProfileEndpoint): Promise<void> {
  const epoch = resetEpoch
  const generation = ++loadGeneration
  loadingProfiles.value = true
  profileError.value = ''

  try {
    const response = await fetch(endpoint(target, '/try-it/profiles'), {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    const payload = await readPayload(response)

    if (epoch !== resetEpoch || generation !== loadGeneration) {
      return
    }

    if (!response.ok) {
      fail(response.status, payload, t('tryIt.profileLoadError'))
      return
    }

    // The list being replaced still knows a selected profile this one lost, so its
    // values can be released rather than left behind for the next credential.
    const known = profiles.value
    const fetched = Array.isArray(payload.profiles)
      ? payload.profiles
          .map(withServerVariableMap)
          .filter(isTryItProfile)
          .filter((profile) => !deletedOrReplacedIds.has(profile.id))
      : []

    const seenIds = new Set(fetched.map((profile) => profile.id))
    const merged = [...fetched]

    for (const [id, created] of locallyCreatedProfiles.entries()) {
      if (deletedOrReplacedIds.has(id)) {
        continue
      }

      if (!seenIds.has(id)) {
        merged.push(created)
        seenIds.add(id)
      }
    }

    profiles.value = merged
    discardMissingProfile(profiles.value.map((profile) => profile.id), known)
  } catch {
    if (epoch === resetEpoch && generation === loadGeneration) {
      profileError.value = t('tryIt.profileLoadError')
    }
  } finally {
    if (epoch === resetEpoch && generation === loadGeneration) {
      loadingProfiles.value = false
    }
  }
}

/**
 * Returns the created profile, or null when the request was refused. A created profile
 * is selected through `switchProfile`, so `variableDefaults` is what a variable the
 * previous profile supplied falls back to — the caller's server defaults.
 */
export async function createProfile(
  target: ProfileEndpoint,
  input: ProfileCredentialInput,
  variableDefaults: Readonly<Record<string, string>>,
): Promise<StoredTryItProfile | null> {
  if (input.credential === '') {
    profileError.value = t('tryIt.credentialRequired')

    return null
  }

  const epoch = resetEpoch
  // The surface the save started on. The reader can switch API while it is pending, and
  // the created profile belongs to this one: applied to whichever is on screen when the
  // response lands, it would point that API's requests at this one's base URL.
  const originApi = currentSessionApi()
  profileError.value = ''
  const requestBody = JSON.stringify({
    label: input.label || undefined,
    base_url: input.baseUrl || undefined,
    server_variables: input.serverVariables,
    scheme: input.scheme,
    credential: input.credential,
    credential_header: input.scheme === 'header' ? input.credentialHeader : undefined,
    source: input.source || undefined,
  })

  try {
    const response = await fetch(endpoint(target, '/try-it/profiles'), {
      method: 'POST',
      credentials: 'same-origin',
      headers: mutationHeaders(target),
      body: requestBody,
    })
    const payload = await readPayload(response)

    if (epoch !== resetEpoch) {
      return null
    }

    if (!response.ok) {
      fail(response.status, payload, t('tryIt.profileCreateError'))

      return null
    }

    const created = withServerVariableMap(payload.profile)

    if (!isTryItProfile(created)) {
      // A profile the server stored but the client cannot read is worse than a
      // failed write: the panel would look empty while the credential is live.
      profileError.value = t('tryIt.profileCreateError')

      return null
    }

    // Read before the list changes: a replaced profile may be the selected one, and its
    // base URL and variables must be released exactly as on a delete, or the new token
    // would be sent to the old profile's target.
    const previousId = selectedProfileIdOf(originApi)
    const previous = profiles.value.find((profile) => profile.id === previousId)
    const replaced = replacedIds(payload.replaced)

    for (const oldId of replaced) {
      deletedOrReplacedIds.add(oldId)
      locallyCreatedProfiles.delete(oldId)
    }
    deletedOrReplacedIds.delete(created.id)
    locallyCreatedProfiles.set(created.id, created)

    profiles.value = [
      ...profiles.value.filter((profile) => !replaced.includes(profile.id) && profile.id !== created.id),
      created,
    ]
    switchProfile(created, previous, variableDefaults, originApi)

    return created
  } catch {
    profileError.value = t('tryIt.profileCreateError')

    return null
  }
}

/** `variableDefaults`: same as for `createProfile`, used when the selected profile goes. */
export async function deleteProfile(
  target: ProfileEndpoint,
  id: string,
  variableDefaults: Readonly<Record<string, string>>,
): Promise<void> {
  const epoch = resetEpoch
  profileError.value = ''

  try {
    const response = await fetch(endpoint(target, `/try-it/profiles/${encodeURIComponent(id)}`), {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: mutationHeaders(target),
    })

    if (epoch !== resetEpoch) {
      return
    }

    if (!response.ok) {
      fail(response.status, await readPayload(response), t('tryIt.profileDeleteError'))

      return
    }

    deletedOrReplacedIds.add(id)
    locallyCreatedProfiles.delete(id)

    const known = profiles.value
    profiles.value = profiles.value.filter((profile) => profile.id !== id)
    // Only the deleted profile loses the selection: clearing it unconditionally would
    // send the next request unauthenticated against the still-selected profile's target.
    // Its base URL and variables are released with it, so the next profile chosen does
    // not inherit them.
    discardMissingProfile(profiles.value.map((profile) => profile.id), known, variableDefaults)
  } catch {
    if (epoch === resetEpoch) {
      profileError.value = t('tryIt.profileDeleteError')
    }
  }
}

export function resetProfiles(): void {
  // A request still in flight must not repopulate the list it was reset out of.
  resetEpoch += 1
  loadGeneration += 1
  locallyCreatedProfiles.clear()
  deletedOrReplacedIds.clear()
  profiles.value = []
  loadingProfiles.value = false
  profileError.value = ''
  profileDenied.value = ''
}

/**
 * PHP encodes an empty map as a JSON array, so a profile with no server variables
 * used to arrive as `server_variables: []`. The guard below reads that field as an
 * object and dropped the whole profile over it — silently emptying the list on
 * every load, which looked like credentials that would not persist. The server
 * now sends an object; this keeps an older one usable.
 */
function withServerVariableMap(value: unknown): unknown {
  if (!isRecord(value) || !Array.isArray(value.server_variables)) {
    return value
  }

  return { ...value, server_variables: {} }
}

export function isTryItProfile(value: unknown): value is StoredTryItProfile {
  if (!isRecord(value)) {
    return false
  }

  return (
    typeof value.id === 'string'
    && typeof value.label === 'string'
    && typeof value.base_url === 'string'
    && ['bearer', 'basic', 'header'].includes(String(value.scheme))
    && (typeof value.credential_header === 'string' || value.credential_header === null)
    && typeof value.credential_hint === 'string'
    && (value.server_variables === undefined || isStringRecord(value.server_variables))
  )
}

function endpoint(target: ProfileEndpoint, suffix: string): string {
  return `${target.baseUrl.replace(/\/$/, '')}${suffix}`
}

function mutationHeaders(target: ProfileEndpoint): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-CSRF-TOKEN': target.csrfToken,
  }
}

function fail(status: number, payload: Record<string, unknown>, fallback: string): void {
  const message = typeof payload.message === 'string' ? payload.message : fallback

  // A 403 is the feature being switched off, not a bad request: it disables the
  // surface rather than blaming the reader's input.
  if (status === 403) {
    profileDenied.value = message

    return
  }

  profileError.value = message
}

async function readPayload(response: Response): Promise<Record<string, unknown>> {
  try {
    const payload: unknown = await response.json()

    return isRecord(payload) ? payload : {}
  } catch {
    return {}
  }
}

function replacedIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === 'string')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
