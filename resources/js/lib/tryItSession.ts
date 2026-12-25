import { ref } from 'vue'

import { isReference, resolveSchema } from '@/lib/schema'
import { blankSecrets, isSecretKey } from '@/lib/tryItToken'
import type { OpenApiDocument, ParameterObject, ReferenceObject, SchemaObject } from '@/types/openapi'

const STORAGE_KEY = 'api-dock:try-it'

/**
 * The typed-in drafts live in their own TAB-scoped key, alongside the responses in
 * `tryItResponses`. A draft IS the request the reader composed — a participant id, a
 * device token, a real payload — and there is no reason for it to outlive the tab on
 * disk, where the next person on the same browser profile would find it. Only the UI
 * preferences above stay in `localStorage`.
 */
const DRAFT_KEY = 'api-dock:try-it-draft'

/** What the reader typed into one operation's try-it form, keyed `<in>:<name>`. */
export interface TryItOperationInputs {
  parameters: Record<string, string>
  body: string
}

interface ApiTargetState {
  selectedProfileId: string
  selectedServer: string
  serverVariables: Record<string, string>
  plainBaseUrl: string
}

interface TryItSessionState extends ApiTargetState {
  identity: string
  apis?: Record<string, ApiTargetState>
}

/**
 * The part of a profile this module reads: where its credential goes. A stored profile
 * satisfies it structurally; its masked hint and scheme are never read or persisted.
 */
export interface ProfileTarget {
  id: string
  base_url: string
  server_variables?: Record<string, string>
}

/** The tab-scoped half: the form values the reader typed, per operation. */
interface TryItDraftState {
  identity: string
  operations: Record<string, TryItOperationInputs>
}

const EMPTY_TARGET: ApiTargetState = {
  selectedProfileId: '',
  selectedServer: '',
  serverVariables: {},
  plainBaseUrl: '',
}

const DEFAULT_STATE: TryItSessionState = {
  identity: '',
  ...EMPTY_TARGET,
}

/**
 * Bounds on the remembered form values. A reader who walks a large specification
 * would otherwise fill web storage one operation at a time, and a single pasted
 * body could take the whole quota by itself — losing every other stored value
 * with it, since the quota error drops the entire write.
 */
const MAX_OPERATIONS = 25

const MAX_BODY_LENGTH = 8_000

const MAX_PARAMETER_LENGTH = 2_000

// Security boundary: persist only the profile id, the selected server template, server
// variables, and the plain base URL — all of them non-secret. Credentials, credential
// header values, and credential_hint must never enter this module's state; a profile is
// read only through `ProfileTarget`.
const initialState = storedState()

const initialDrafts = storedDrafts()

let activeSessionApi = ''
let perApiTargets: Record<string, ApiTargetState> = { ...(initialState.apis ?? {}) }
let rootTargetState: ApiTargetState = {
  selectedProfileId: initialState.selectedProfileId,
  selectedServer: initialState.selectedServer,
  serverVariables: { ...initialState.serverVariables },
  plainBaseUrl: initialState.plainBaseUrl,
}

export const selectedProfileId = ref(initialState.selectedProfileId)
// The server template the reader picked, stored as its own url so a spec that reorders
// its servers cannot silently move the request to a different host.
export const selectedServer = ref(initialState.selectedServer)
export const serverVariables = ref<Record<string, string>>(initialState.serverVariables)
export const plainBaseUrl = ref(initialState.plainBaseUrl)
// The form values the reader typed per operation, so re-opening an endpoint does not
// start from an empty form again. Same boundary as everything else here: this map is
// the request the reader composed, never a credential — the credential lives in the
// server-side profile and only its masked hint is ever visible to this module.
export const operationInputs = ref<Record<string, TryItOperationInputs>>(initialDrafts.operations)

function snapshotActiveTarget(): void {
  const current: ApiTargetState = {
    selectedProfileId: selectedProfileId.value,
    selectedServer: selectedServer.value,
    serverVariables: { ...serverVariables.value },
    plainBaseUrl: plainBaseUrl.value,
  }

  if (activeSessionApi === '') {
    rootTargetState = current
  } else if (
    current.selectedProfileId === ''
    && current.selectedServer === ''
    && Object.keys(current.serverVariables).length === 0
    && current.plainBaseUrl === ''
  ) {
    delete perApiTargets[activeSessionApi]
  } else {
    perApiTargets[activeSessionApi] = current
  }
}

/**
 * Scopes `selectedProfileId`, `selectedServer`, `serverVariables`, and `plainBaseUrl`
 * to the active API surface so logging into `v1` never redirects `v2` requests to
 * `v1`'s base URL or profile. Pass `''` (or `undefined`) for the default API surface.
 */
export function setActiveSessionApi(api?: string): void {
  const normalized = api?.trim() ?? ''
  if (normalized === activeSessionApi) {
    return
  }

  snapshotActiveTarget()
  activeSessionApi = normalized

  const next = normalized === ''
    ? rootTargetState
    : (perApiTargets[normalized] ?? EMPTY_TARGET)

  selectedProfileId.value = next.selectedProfileId
  selectedServer.value = next.selectedServer
  serverVariables.value = { ...next.serverVariables }
  plainBaseUrl.value = next.plainBaseUrl
}

/**
 * Which account this browser's stored state belongs to. An opaque stamp the server
 * derives per request — never the user id itself — so two accounts sharing a browser
 * cannot read each other's remembered requests. The guest stamp is `''`, and it
 * matches only another guest.
 */
let boundIdentity = ''

/**
 * Binds the store to the account the current request authenticated as, purging the
 * stored state when it belonged to anyone else. An envelope with NO identity is
 * purged too: it predates this check, so there is nothing to prove it was written
 * by whoever is reading now.
 */
export function bindIdentity(identity: string): void {
  boundIdentity = identity

  // Gated per store rather than once for both: the drafts are gone after a tab close
  // by design, and their missing envelope must not take the surviving preferences
  // with it.
  if (storedIdentity(localStore(), STORAGE_KEY) !== identity) {
    resetPreferences()
  } else if (readEnvelope(localStore(), STORAGE_KEY)?.operations !== undefined) {
    // Drafts an older version left on disk. Rewriting the envelope now is what
    // actually removes them: nothing else here writes until a preference changes.
    persistPreferences()
  }

  if (storedIdentity(sessionStore(), DRAFT_KEY) !== identity) {
    resetDrafts()
  }
}

export function setSelectedProfileId(profileId: string): void {
  selectedProfileId.value = profileId
  persistPreferences()
}

/**
 * The one way the selected profile changes — the try-it picker, the settings list, a
 * created or a deleted profile — so the request target always moves with the credential,
 * whichever panel is on screen.
 *
 * The values `previous` supplied are released first: leaving them in place would send
 * the next credential to the previous profile's target without any visible sign. Only
 * values still equal to what it supplied are released — a value the reader typed over is
 * their own choice. A released variable returns to `variableDefaults` (the server the
 * caller targets), or is removed when the caller does not know it. Then `next` applies its
 * own values, its base URL even when the document declares servers: otherwise the
 * environment the credential was saved for would be quietly ignored.
 *
 * `api` names the surface whose target changes. It defaults to the one on screen; a
 * caller that started on another surface (a profile save still pending when the reader
 * switched API) passes that one, so its credential and base URL never land on the
 * surface the reader moved to.
 */
export function switchProfile(
  next: ProfileTarget | undefined,
  previous: ProfileTarget | undefined,
  variableDefaults: Readonly<Record<string, string>>,
  api: string = activeSessionApi,
): void {
  const target = targetOf(api)
  const variables = { ...target.serverVariables }
  let baseUrl = target.plainBaseUrl

  if (previous && previous.id !== next?.id) {
    const nextVariables = next?.server_variables ?? {}

    for (const [name, value] of Object.entries(previous.server_variables ?? {})) {
      if (!Object.hasOwn(nextVariables, name) && variables[name] === value) {
        if (Object.hasOwn(variableDefaults, name)) {
          variables[name] = variableDefaults[name]
        } else {
          // Unknown to the caller (a list refresh knows no server): drop the value so every
          // consumer falls back to its own server's default, the same one the proxy uses.
          delete variables[name]
        }
      }
    }

    if (
      previous.base_url !== ''
      && (next?.base_url ?? '') === ''
      && normalizeTargetBaseUrl(baseUrl) === normalizeTargetBaseUrl(previous.base_url)
    ) {
      baseUrl = ''
    }
  }

  if (next && next.base_url !== '') {
    baseUrl = next.base_url
  }

  const updated: ApiTargetState = {
    ...target,
    selectedProfileId: next?.id ?? '',
    serverVariables: { ...variables, ...(next?.server_variables ?? {}) },
    plainBaseUrl: baseUrl,
  }

  if (api === activeSessionApi) {
    selectedProfileId.value = updated.selectedProfileId
    serverVariables.value = updated.serverVariables
    plainBaseUrl.value = updated.plainBaseUrl
  } else if (api === '') {
    rootTargetState = updated
  } else {
    perApiTargets[api] = updated
  }

  persistPreferences()
}

/** The API surface the live target refs belong to right now (`''` is the default one). */
export function currentSessionApi(): string {
  return activeSessionApi
}

/** The profile selected on `api`, whether or not that surface is the one on screen. */
export function selectedProfileIdOf(api: string): string {
  return targetOf(api).selectedProfileId
}

function targetOf(api: string): ApiTargetState {
  if (api === activeSessionApi) {
    return {
      selectedProfileId: selectedProfileId.value,
      selectedServer: selectedServer.value,
      serverVariables: serverVariables.value,
      plainBaseUrl: plainBaseUrl.value,
    }
  }

  return api === '' ? rootTargetState : (perApiTargets[api] ?? EMPTY_TARGET)
}

function normalizeTargetBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

export function setSelectedServer(serverUrl: string): void {
  selectedServer.value = serverUrl
  persistPreferences()
}

export function setServerVariables(values: Record<string, string>): void {
  serverVariables.value = {
    ...serverVariables.value,
    ...values,
  }
  persistPreferences()
}

export function ensureServerVariables(defaults: Record<string, string>): void {
  const missing = Object.fromEntries(
    Object.entries(defaults).filter(([name]) => !Object.hasOwn(serverVariables.value, name)),
  )

  if (Object.keys(missing).length > 0) {
    setServerVariables(missing)
  }
}

export function setServerVariable(name: string, value: string): void {
  setServerVariables({ [name]: value })
}

export function setPlainBaseUrl(baseUrl: string): void {
  plainBaseUrl.value = baseUrl
  persistPreferences()
}

export function storedOperationInputs(operationKey: string): TryItOperationInputs {
  const stored = operationInputs.value[operationKey]

  return {
    parameters: { ...(stored?.parameters ?? {}) },
    body: stored?.body ?? '',
  }
}

/**
 * Narrows a form snapshot to the inputs that may outlive the tab. Pure, and applied by
 * the caller BEFORE `setOperationInputs`: the panel keeps showing everything the reader
 * typed, only the copy that survives a reload is cut down.
 *
 * Header parameters go as a class — an api key, a bearer value and a signed hash all
 * arrive that way, and none of them belongs in web storage. The body keeps every field
 * but its credentials, which restore empty: a login form comes back with the email
 * filled in and only the password left to retype. `schemaSecretNames` — the fields the
 * body schema marks, from `bodySecretNames` — are credentials here too, besides the
 * names `blankSecrets` knows on its own.
 */
export function classifyInputs(
  inputs: TryItOperationInputs,
  parameters: readonly ParameterObject[],
  securitySchemes: unknown,
  schemaSecretNames: ReadonlySet<string> = new Set(),
  document?: OpenApiDocument,
): TryItOperationInputs {
  const apiKeys = apiKeyNames(securitySchemes)
  const secretKeys = new Set(
    parameters
      .filter((parameter) => isSecretParameter(parameter, apiKeys, document))
      .map((parameter) => `${parameter.in}:${parameter.name}`),
  )

  return {
    // The `header:` prefix is checked on the key itself, not only through the list
    // above: a key whose parameter the current document no longer declares still
    // names its location, and it must not slip through on that gap.
    parameters: Object.fromEntries(
      Object.entries(inputs.parameters)
        .filter(([key]) => !key.startsWith('header:') && !secretKeys.has(key)),
    ),
    body: blankSecrets(inputs.body, schemaSecretNames),
  }
}

/**
 * The property names a request-body schema marks as credentials (`format: password` or
 * `writeOnly`), at any depth: nested objects, array items, map values and union variants.
 * Pure, and name-based like `blankSecrets` — a name marked anywhere is emptied wherever
 * it appears, which errs toward storing less.
 *
 * Each `$ref` is walked once: the names under a component are the same wherever it is
 * reached from, and that is also what ends a self-referencing schema.
 */
export function bodySecretNames(
  schema: SchemaObject | ReferenceObject | undefined,
  document: OpenApiDocument,
): Set<string> {
  const names = new Set<string>()
  // A `$ref` by its pointer, an inline schema by identity: either is walked once.
  const walked = new Set<unknown>()

  const walk = (candidate: SchemaObject | ReferenceObject | undefined): void => {
    if (candidate === undefined || !isRecord(candidate)) {
      return
    }

    // A pure `$ref` is walked once by pointer; one carrying OAS 3.1 sibling keys is
    // distinct from the bare target and is tracked by its own object identity.
    const identity = isReference(candidate) && Object.keys(candidate).length === 1
      ? candidate.$ref
      : candidate

    if (walked.has(identity)) {
      return
    }

    walked.add(identity)

    const resolved = resolveSchema(candidate, document)

    if (resolved === undefined) {
      return
    }

    for (const [name, property] of Object.entries(resolved.properties ?? {})) {
      if (isMarkedSecret(property, document)) {
        names.add(name)
      }

      walk(property)
    }

    walk(resolved.items)

    if (typeof resolved.additionalProperties === 'object') {
      walk(resolved.additionalProperties)
    }

    for (const variant of [...(resolved.anyOf ?? []), ...(resolved.oneOf ?? [])]) {
      walk(variant)
    }
  }

  walk(schema)

  return names
}

/** A nullable credential is usually written as a union (`anyOf: [{format: password},
 * {type: null}]`), so a marked variant marks the property as well. */
function isMarkedSecret(schema: SchemaObject | ReferenceObject, document: OpenApiDocument): boolean {
  const resolved = resolveSchema(schema, document)

  if (resolved === undefined) {
    return false
  }

  const variants = [...(resolved.anyOf ?? []), ...(resolved.oneOf ?? [])]
    .map((variant) => resolveSchema(variant, document))

  return [resolved, ...variants].some(
    (target) => target?.format === 'password' || target?.writeOnly === true,
  )
}

export function isSecretParameter(
  parameter: ParameterObject,
  apiKeys: ReadonlySet<string>,
  document?: OpenApiDocument,
): boolean {
  const secretBySchema = document !== undefined
    ? parameter.schema !== undefined && isMarkedSecret(parameter.schema, document)
    : isInlineSecretSchema(parameter.schema)

  return parameter.in === 'header'
    || secretBySchema
    // A declared api key travels as a plain parameter; the scheme is what names it.
    || apiKeys.has(parameter.name)
    || isSecretKey(parameter.name)
}

function isInlineSecretSchema(schema: SchemaObject | ReferenceObject | undefined): boolean {
  if (schema === undefined || isReference(schema)) {
    return false
  }

  const variants = [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]
    .filter((variant): variant is SchemaObject => !isReference(variant))

  return [schema, ...variants].some(
    (target) => target.format === 'password' || target.writeOnly === true,
  )
}

export function apiKeyNames(securitySchemes: unknown): ReadonlySet<string> {
  const names = new Set<string>()

  if (!isRecord(securitySchemes)) {
    return names
  }

  for (const scheme of Object.values(securitySchemes)) {
    if (isRecord(scheme) && scheme.type === 'apiKey' && typeof scheme.name === 'string') {
      names.add(scheme.name)
    }
  }

  return names
}

/**
 * Replaces one operation's remembered form values. The whole entry is rewritten
 * rather than merged: a parameter the reader cleared has to disappear, and a
 * merge would keep resurrecting it.
 */
export function setOperationInputs(operationKey: string, inputs: TryItOperationInputs): void {
  if (operationKey === '') {
    return
  }

  // An empty value is KEPT: clearing a prefilled parameter is how a reader omits
  // it, and dropping the entry would restore the generated value on the next mount.
  const parameters = Object.fromEntries(
    Object.entries(inputs.parameters)
      .filter(([name, value]) => name !== '' && value.length <= MAX_PARAMETER_LENGTH),
  )
  const body = inputs.body.length <= MAX_BODY_LENGTH ? inputs.body : ''
  const next = { ...operationInputs.value }

  if (Object.keys(parameters).length === 0 && body === '') {
    delete next[operationKey]
  } else {
    // Re-inserted, so the operation the reader is on is always the newest entry
    // and the eviction below drops the one untouched longest.
    delete next[operationKey]
    next[operationKey] = { parameters, body }
  }

  const keys = Object.keys(next)

  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_OPERATIONS))) {
    delete next[key]
  }

  operationInputs.value = next
  persistDrafts()
}

/**
 * Drops a selected profile the list no longer has. When the caller still knows it —
 * deleted here, or gone from a refreshed list — its values are released like on any
 * other switch. A persisted id the first load cannot resolve has nothing to release
 * against, so only the id goes.
 */
export function discardMissingProfile(
  profileIds: readonly string[],
  known: readonly ProfileTarget[] = [],
  variableDefaults: Readonly<Record<string, string>> = {},
): void {
  const id = selectedProfileId.value
  let changedInactive = false

  const pruneTarget = (target: ApiTargetState): ApiTargetState => {
    if (target.selectedProfileId === '' || profileIds.includes(target.selectedProfileId)) {
      return target
    }

    changedInactive = true
    const lost = known.find((profile) => profile.id === target.selectedProfileId)
    const nextVars = { ...target.serverVariables }

    if (lost) {
      for (const [name, value] of Object.entries(lost.server_variables ?? {})) {
        if (nextVars[name] === value) {
          delete nextVars[name]
        }
      }
    }

    const nextBaseUrl =
      lost
      && lost.base_url !== ''
      && normalizeTargetBaseUrl(target.plainBaseUrl) === normalizeTargetBaseUrl(lost.base_url)
        ? ''
        : target.plainBaseUrl

    return {
      ...target,
      selectedProfileId: '',
      serverVariables: nextVars,
      plainBaseUrl: nextBaseUrl,
    }
  }

  if (activeSessionApi !== '') {
    rootTargetState = pruneTarget(rootTargetState)
  }

  for (const [apiKey, target] of Object.entries(perApiTargets)) {
    if (apiKey === activeSessionApi) {
      continue
    }

    perApiTargets[apiKey] = pruneTarget(target)
  }

  if (id !== '' && !profileIds.includes(id)) {
    switchProfile(undefined, known.find((profile) => profile.id === id), variableDefaults)
  } else if (changedInactive) {
    persistPreferences()
  }
}

export function resetTryItSession(): void {
  activeSessionApi = ''
  resetPreferences()
  resetDrafts()
}

function resetPreferences(): void {
  rootTargetState = { ...EMPTY_TARGET, serverVariables: {} }
  perApiTargets = {}
  selectedProfileId.value = DEFAULT_STATE.selectedProfileId
  selectedServer.value = DEFAULT_STATE.selectedServer
  serverVariables.value = {}
  plainBaseUrl.value = DEFAULT_STATE.plainBaseUrl
  remove(localStore(), STORAGE_KEY)
}

function resetDrafts(): void {
  operationInputs.value = {}
  remove(sessionStore(), DRAFT_KEY)
}

/**
 * The identity on a stored envelope, or `null` when there is no envelope or it
 * carries none. `null` is deliberately distinct from `''`: a guest must not inherit
 * an unstamped envelope a logged-in reader may have left behind.
 */
function storedIdentity(storage: Storage | undefined, key: string): string | null {
  const envelope = readEnvelope(storage, key)

  return envelope !== undefined && typeof envelope.identity === 'string'
    ? envelope.identity
    : null
}

function parseApiTargetState(candidate: unknown): ApiTargetState {
  if (!isRecord(candidate)) {
    return { ...EMPTY_TARGET, serverVariables: {} }
  }

  return {
    selectedProfileId: typeof candidate.selectedProfileId === 'string'
      ? candidate.selectedProfileId
      : '',
    selectedServer: typeof candidate.selectedServer === 'string' ? candidate.selectedServer : '',
    serverVariables: stringRecord(candidate.serverVariables),
    plainBaseUrl: typeof candidate.plainBaseUrl === 'string' ? candidate.plainBaseUrl : '',
  }
}

function storedState(): TryItSessionState {
  const candidate = readEnvelope(localStore(), STORAGE_KEY)

  if (candidate === undefined) {
    return { ...DEFAULT_STATE, serverVariables: {} }
  }

  const apis: Record<string, ApiTargetState> = {}
  if (isRecord(candidate.apis)) {
    for (const [apiKey, rawTarget] of Object.entries(candidate.apis)) {
      if (apiKey !== '' && isRecord(rawTarget)) {
        apis[apiKey] = parseApiTargetState(rawTarget)
      }
    }
  }

  return {
    identity: typeof candidate.identity === 'string' ? candidate.identity : '',
    ...parseApiTargetState(candidate),
    ...(Object.keys(apis).length > 0 ? { apis } : {}),
  }
}

function storedDrafts(): TryItDraftState {
  const candidate = readEnvelope(sessionStore(), DRAFT_KEY)

  if (candidate === undefined) {
    return { identity: '', operations: {} }
  }

  return {
    identity: typeof candidate.identity === 'string' ? candidate.identity : '',
    operations: operationRecord(candidate.operations),
  }
}

function persistPreferences(): void {
  snapshotActiveTarget()

  const nonEmptyApis = Object.fromEntries(
    Object.entries(perApiTargets).filter(([, target]) => {
      return (
        target.selectedProfileId !== ''
        || target.selectedServer !== ''
        || Object.keys(target.serverVariables).length > 0
        || target.plainBaseUrl !== ''
      )
    }),
  )

  const envelope: TryItSessionState = {
    identity: boundIdentity,
    selectedProfileId: rootTargetState.selectedProfileId,
    selectedServer: rootTargetState.selectedServer,
    serverVariables: rootTargetState.serverVariables,
    plainBaseUrl: rootTargetState.plainBaseUrl,
    ...(Object.keys(nonEmptyApis).length > 0 ? { apis: nonEmptyApis } : {}),
  }

  write(localStore(), STORAGE_KEY, envelope)
}

function persistDrafts(): void {
  write(sessionStore(), DRAFT_KEY, {
    identity: boundIdentity,
    operations: operationInputs.value,
  } satisfies TryItDraftState)
}

/** Storage can be unavailable — or throw on access — without making the try-it
 * session unavailable, so every store is reached through these four wrappers. */
function localStore(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

function sessionStore(): Storage | undefined {
  try {
    return typeof sessionStorage === 'undefined' ? undefined : sessionStorage
  } catch {
    return undefined
  }
}

function readEnvelope(
  storage: Storage | undefined,
  key: string,
): Record<string, unknown> | undefined {
  try {
    const serialized = storage?.getItem(key) ?? null

    if (serialized === null) {
      return undefined
    }

    const candidate: unknown = JSON.parse(serialized)

    return isRecord(candidate) ? candidate : undefined
  } catch {
    return undefined
  }
}

function write(storage: Storage | undefined, key: string, value: unknown): void {
  try {
    storage?.setItem(key, JSON.stringify(value))
  } catch {
    // A full or blocked quota must not break the panel that is using it.
  }
}

function remove(storage: Storage | undefined, key: string): void {
  try {
    storage?.removeItem(key)
  } catch {
    // Same: an unavailable store is already in the state a purge wants.
  }
}

function stringRecord(candidate: unknown): Record<string, string> {
  if (!isRecord(candidate)) {
    return {}
  }

  return Object.fromEntries(
    Object.entries(candidate).filter((entry): entry is [string, string] => {
      return typeof entry[1] === 'string'
    }),
  )
}

function operationRecord(candidate: unknown): Record<string, TryItOperationInputs> {
  if (!isRecord(candidate)) {
    return {}
  }

  const operations: Record<string, TryItOperationInputs> = {}

  for (const [key, value] of Object.entries(candidate).slice(-MAX_OPERATIONS)) {
    if (!isRecord(value)) {
      continue
    }

    const body = typeof value.body === 'string' && value.body.length <= MAX_BODY_LENGTH
      ? value.body
      : ''
    const parameters = stringRecord(value.parameters)

    if (Object.keys(parameters).length === 0 && body === '') {
      continue
    }

    operations[key] = { parameters, body }
  }

  return operations
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
