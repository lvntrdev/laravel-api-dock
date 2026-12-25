/**
 * Finds the credential a login response handed back, so the reader can turn it into a
 * bearer profile without writing a Postman-style capture script. This is a HEURISTIC on
 * purpose: it reads only field names an API commonly uses for the token itself, never a
 * value that merely looks token-shaped, so a body with no such field yields nothing
 * rather than a guess the reader would have to notice was wrong.
 */

import {
  LosslessNumber,
  isLosslessPlainObject,
  parseFormJson,
  stringifyFormJson,
} from '@/lib/losslessJson'

/** Field names that hold the credential, in the order they are preferred. */
const TOKEN_KEYS = [
  'access_token',
  'accessToken',
  'token',
  'id_token',
  'idToken',
  'jwt',
  'bearer',
  'plainTextToken', // Sanctum's NewAccessToken shape.
]

/** A nested `data`/`result` envelope is the common wrapper; deeper than this is guesswork. */
const MAX_DEPTH = 4

const MAX_TOKEN_LENGTH = 4_000

export function extractToken(body: string): string | null {
  let parsed: unknown

  try {
    parsed = JSON.parse(body) as unknown
  } catch {
    return null
  }

  return search(parsed, 0)
}

function search(value: unknown, depth: number): string | null {
  if (depth > MAX_DEPTH || !isRecord(value)) {
    return null
  }

  for (const key of TOKEN_KEYS) {
    const candidate = value[key]

    if (typeof candidate === 'string' && candidate !== '' && candidate.length <= MAX_TOKEN_LENGTH) {
      return candidate
    }

    // `access_token: { token: '…' }` — the named field wins over a sibling envelope, so
    // it is followed before the generic walk below.
    if (isRecord(candidate)) {
      const nested = search(candidate, depth + 1)

      if (nested !== null) {
        return nested
      }
    }
  }

  for (const nested of Object.values(value)) {
    const found = search(nested, depth + 1)

    if (found !== null) {
      return found
    }
  }

  return null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return isLosslessPlainObject(value)
}

/** What a masked value reads as in the stored copy of a response. */
export const REDACTED = '***'

/**
 * Field names that carry a credential rather than data — wider than `TOKEN_KEYS`,
 * because this list guards what is WRITTEN to web storage rather than what is offered
 * as a profile: a request body's `password` is a secret even though it is never a
 * bearer token.
 */
const SECRET_KEYS = new Set([
  ...TOKEN_KEYS,
  'tokens',
  'authorization',
  'password',
  'passwd',
  'passcode',
  'passphrase',
  'secret',
  'client_secret',
  'api_key',
  'apiKey',
  'api_token', // Laravel's token guard field.
  'refresh_token',
  'private_key',
  'recovery_code',
  'recovery_codes',
  'backup_code',
  'backup_codes',
  'otp',
  'totp',
  'hotp',
  'pin',
  'cvv',
  'cvc',
].map((name) => name.toLowerCase()))

const SECRET_SEGMENTS = new Set([
  'authorization',
  'password',
  'passwords',
  'passwd',
  'passcode',
  'passphrase',
  'passphrases',
  'pwd',
  'secret',
  'secrets',
  'otp',
  'totp',
  'hotp',
  'cvv',
  'cvc',
  'cvv2',
  'pin',
  'bearer',
  'jwt',
  'apikey',
  'privatekey',
  'secretkey',
  'credential',
  'credentials',
])

const SECRET_KEY_PREFIXES = new Set([
  'api',
  'private',
  'secret',
  'access',
  'signing',
  'encryption',
  'master',
  'client',
  'service',
  'auth',
])

const SECRET_CODE_PREFIXES = new Set([
  'recovery',
  'backup',
  'auth',
  'security',
  'unlock',
  'verification',
  'mfa',
  'twofactor',
  'otp',
  'totp',
])

const NON_SECRET_TOKEN_COUNT_SEGMENTS = new Set([
  'count',
  'total',
  'max',
  'min',
  'limit',
  'used',
  'remaining',
  'prompt',
  'completion',
  'input',
  'output',
])

const NON_SECRET_EXACT_KEYS = new Set([
  'token_type',
  'tokentype',
  'page_token',
  'pagetoken',
  'next_page_token',
  'nextpagetoken',
  'prev_page_token',
  'prevpagetoken',
  'previous_page_token',
  'previouspagetoken',
  'cursor_token',
  'cursortoken',
  'continuation_token',
  'continuationtoken',
  'sync_token',
  'synctoken',
])

const NON_SECRET_TOKEN_PREFIXES = new Set([
  'page',
  'cursor',
  'continuation',
  'sync',
])

const BOOLEAN_FLAG_PREFIXES = new Set(['has', 'is', 'requires', 'require', 'can'])
const BOOLEAN_FLAG_SUFFIXES = new Set(['enabled', 'disabled', 'required', 'expired', 'set', 'verified', 'present'])

/**
 * Narrower set of request-body keys that represent an explicit authentication
 * submission (login, registration, OTP verification, or token refresh). Only
 * these — plus fields marked `format: password` / `writeOnly` in the request
 * schema — trigger automatic bearer-profile replacement when a 2xx response
 * returns a token.
 */
const AUTH_SUBMISSION_EXACT_KEYS = new Set([
  'password',
  'passwd',
  'passcode',
  'passphrase',
  'current_password',
  'new_password',
  'password_confirmation',
  'pwd',
  'secret',
  'client_secret',
  'refresh_token',
  'api_key',
  'apikey',
  'api_token',
  'private_key',
  'otp',
  'otp_code',
  'totp',
  'hotp',
  'pin',
  'recovery_code',
  'backup_code',
])

const AUTH_SUBMISSION_SEGMENTS = new Set([
  'password',
  'passwd',
  'passcode',
  'passphrase',
  'pwd',
  'otp',
  'totp',
  'hotp',
  'pin',
  'apikey',
  'privatekey',
])

function splitKeySegments(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function isBooleanStatusKeyName(segments: readonly string[]): boolean {
  if (segments.length < 2) {
    return false
  }

  const first = segments[0]
  const last = segments[segments.length - 1]

  return BOOLEAN_FLAG_PREFIXES.has(first) || BOOLEAN_FLAG_SUFFIXES.has(last)
}

export function isSecretKey(name: string): boolean {
  const lowered = name.trim().toLowerCase()
  if (lowered === '' || NON_SECRET_EXACT_KEYS.has(lowered)) {
    return false
  }

  const segments = splitKeySegments(name)
  if (isBooleanStatusKeyName(segments)) {
    return false
  }

  if (SECRET_KEYS.has(lowered)) {
    return true
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (SECRET_SEGMENTS.has(seg)) {
      return true
    }

    if (seg === 'token' || seg === 'tokens') {
      if (i > 0 && NON_SECRET_TOKEN_PREFIXES.has(segments[i - 1])) {
        continue
      }

      if (i + 1 < segments.length && segments[i + 1] === 'type') {
        continue
      }

      const hasMetricNeighbor = segments.some((s) => NON_SECRET_TOKEN_COUNT_SEGMENTS.has(s))
      if (!hasMetricNeighbor) {
        return true
      }
    }

    if ((seg === 'key' || seg === 'keys') && i > 0 && SECRET_KEY_PREFIXES.has(segments[i - 1])) {
      return true
    }

    if ((seg === 'code' || seg === 'codes') && i > 0 && SECRET_CODE_PREFIXES.has(segments[i - 1])) {
      return true
    }
  }

  return false
}

export function isAuthSubmissionKey(name: string): boolean {
  const lowered = name.trim().toLowerCase()
  if (lowered === '' || NON_SECRET_EXACT_KEYS.has(lowered)) {
    return false
  }

  const segments = splitKeySegments(name)
  if (isBooleanStatusKeyName(segments)) {
    return false
  }

  if (AUTH_SUBMISSION_EXACT_KEYS.has(lowered)) {
    return true
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (AUTH_SUBMISSION_SEGMENTS.has(seg)) {
      return true
    }

    if (seg === 'secret' && (segments.length === 1 || (i > 0 && segments[i - 1] === 'client'))) {
      return true
    }

    if (seg === 'token' && i > 0 && (segments[i - 1] === 'refresh' || segments[i - 1] === 'api')) {
      return true
    }

    if (seg === 'key' && i > 0 && (segments[i - 1] === 'api' || segments[i - 1] === 'private')) {
      return true
    }

    if (seg === 'code' && i > 0 && (segments[i - 1] === 'recovery' || segments[i - 1] === 'backup' || segments[i - 1] === 'otp')) {
      return true
    }
  }

  return false
}

/**
 * True only when the parsed request body actually submits a non-empty credential
 * value (a non-blank string or numeric PIN/OTP) under an authentication field
 * name. Metadata fields (`device_token`, `token_type`, `page_token`, `csrf_token`)
 * and boolean flags (`has_password: true`, `pin: false`) never qualify.
 */
export function hasSubmittedCredential(
  body: string,
  extraKeys: ReadonlySet<string> = new Set(),
): boolean {
  const extra = new Set([...extraKeys].map((name) => name.toLowerCase()))
  let parsed: unknown

  try {
    parsed = parseFormJson(body)
  } catch {
    return false
  }

  try {
    return containsSubmittedCredential(parsed, extra)
  } catch {
    return false
  }
}

function hasCredentialScalarValue(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.trim() !== ''
  }

  if (typeof value === 'number') {
    return Number.isFinite(value)
  }

  if (value instanceof LosslessNumber) {
    return value.raw !== ''
  }

  if (Array.isArray(value)) {
    return value.some((item) => hasCredentialScalarValue(item))
  }

  if (isRecord(value)) {
    return Object.values(value).some((nested) => hasCredentialScalarValue(nested))
  }

  return false
}

function containsSubmittedCredential(value: unknown, extra: ReadonlySet<string>): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => containsSubmittedCredential(item, extra))
  }

  if (!isRecord(value)) {
    return false
  }

  return Object.entries(value).some(([key, nested]) => {
    const lowered = key.trim().toLowerCase()
    const isAuthField = !isBooleanStatusKeyName(splitKeySegments(key))
      && (isAuthSubmissionKey(key) || extra.has(lowered))

    if (isAuthField && hasCredentialScalarValue(nested)) {
      return true
    }

    return containsSubmittedCredential(nested, extra)
  })
}

/** True when the JSON body names a credential anywhere the walk reaches. */
export function hasSecretKey(body: string, extraKeys: ReadonlySet<string> = new Set()): boolean {
  const extra = new Set([...extraKeys].map((name) => name.toLowerCase()))
  const isBlanked = (key: string): boolean => isSecretKey(key) || extra.has(key.toLowerCase())
  let parsed: unknown

  try {
    parsed = parseFormJson(body)
  } catch {
    return false
  }

  try {
    return containsSecret(parsed, isBlanked)
  } catch {
    // The walk ran out of stack on a deeply nested body. Unwalked means unknown, and
    // unknown is treated as a credential: the caller drops the body rather than
    // storing one it could not read.
    return true
  }
}

/**
 * The same body with every credential field masked, for the RESPONSE side: the rest of
 * the payload is what makes a stored response worth keeping, and only the credential
 * has to go. A body that is not JSON is returned untouched — there is nothing to walk,
 * and rewriting it would corrupt what the reader saw.
 */
export function redactTokens(body: string): string {
  let parsed: unknown

  try {
    parsed = parseFormJson(body)
  } catch {
    // A body that LOOKS like JSON but does not parse — a truncated payload, most
    // often — can still carry a whole token before the cut. It cannot be walked, so
    // nothing of it is kept. Plain text and HTML have no structure to mask and are
    // returned as they were.
    return looksLikeJson(body) ? '' : body
  }

  try {
    return stringifyFormJson(redactValue(parsed), null)
  } catch {
    // Same stack exhaustion as above, on the response side: a body that could not be
    // masked is not stored at all.
    return ''
  }
}

/**
 * The same request body with every credential value emptied, for the REQUEST side.
 */
export function blankSecrets(body: string, extraKeys: ReadonlySet<string> = new Set()): string {
  const extra = new Set([...extraKeys].map((name) => name.toLowerCase()))
  const isBlanked = (key: string): boolean => isSecretKey(key) || extra.has(key.toLowerCase())
  let parsed: unknown

  try {
    parsed = parseFormJson(body)
  } catch {
    return namesCredential(body, extra) ? '' : body
  }

  try {
    if (!containsSecret(parsed, isBlanked)) {
      return body
    }

    return stringifyFormJson(
      blankValue(parsed, isBlanked),
      body.includes('\n') ? 2 : null,
    )
  } catch {
    return ''
  }
}

const INCOMPLETE_CREDENTIAL_PREFIXES = [
  'passw',
  'passphr',
  'passcod',
  'secret',
  'credent',
  'authoriz',
  'apikey',
  'api_key',
  'privatekey',
  'private_key',
  'recovery_cod',
  'backup_cod',
]

function namesCredential(body: string, extra: ReadonlySet<string>): boolean {
  if (body.includes('\\u')) {
    return true
  }

  const words = body.match(/[A-Za-z0-9_.-]+/g) ?? []

  for (const word of words) {
    const lowered = word.toLowerCase()
    if (isSecretKey(word) || (lowered !== '' && extra.has(lowered))) {
      return true
    }

    if (INCOMPLETE_CREDENTIAL_PREFIXES.some((prefix) => lowered.startsWith(prefix))) {
      return true
    }
  }

  return false
}

function looksLikeJson(body: string): boolean {
  const first = body.trimStart().charAt(0)

  return first === '{' || first === '['
}

function containsSecret(value: unknown, isBlanked: (key: string) => boolean = isSecretKey): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => containsSecret(item, isBlanked))
  }

  if (!isRecord(value)) {
    return false
  }

  return Object.entries(value).some(
    ([key, nested]) => isBlanked(key) || containsSecret(nested, isBlanked),
  )
}

function redactValue(value: unknown, forceMask = false): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, forceMask))
  }

  if (!isRecord(value)) {
    if (forceMask && value !== null && value !== undefined) {
      return REDACTED
    }

    return value
  }

  return Object.fromEntries(Object.entries(value).map(([key, nested]) => {
    const secret = forceMask || isSecretKey(key)

    if (
      secret
      && nested !== null
      && nested !== undefined
      && (nested instanceof LosslessNumber || typeof nested !== 'object')
    ) {
      return [key, REDACTED]
    }

    return [key, redactValue(nested, secret)]
  }))
}

function blankValue(value: unknown, isBlanked: (key: string) => boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => blankValue(item, isBlanked))
  }

  if (!isRecord(value)) {
    return value
  }

  return Object.fromEntries(Object.entries(value).map(([key, nested]) => {
    return [key, isBlanked(key) ? '' : blankValue(nested, isBlanked)]
  }))
}
