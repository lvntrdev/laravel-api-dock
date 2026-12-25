<script lang="ts">
// Also serves <script setup> below: a second `ref` import there would be a duplicate binding.
import { ref } from 'vue'

// The reader's Form/JSON choice, shared by every operation panel for the page's lifetime.
// A design preference, not data: it is never written to storage.
const bodyView = ref<'json' | 'form'>('json')

/** Restores the default view; the preference outlives a mount by design, so tests reset it. */
export function resetBodyView(): void {
  bodyView.value = 'json'
}

export type SampleLanguage = 'curl' | 'laravel' | 'guzzle' | 'fetch' | 'pest' | 'aiExample'

// The code sample language the reader picked, kept like `bodyView`: one choice for the page.
const sampleLanguage = ref<SampleLanguage>('curl')

/** Restores cURL as the shown sample; tests reset it like the body view. */
export function resetSampleLanguage(): void {
  sampleLanguage.value = 'curl'
}
</script>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, shallowRef, useId, watch } from 'vue'

import JsonTree from '@/components/JsonTree.vue'
import SchemaForm from '@/components/SchemaForm.vue'
import { openSettings } from '@/lib/appView'
import { t } from '@/lib/i18n'
import { keepTabInside } from '@/lib/modalFocus'
import { operationDraftKey } from '@/lib/operations'
import { resolveSchema, resolveTarget, sampleFromSchema } from '@/lib/schema'
import {
  createProfile,
  loadProfiles,
  loadingProfiles,
  profileDenied,
  profileError,
  profiles,
} from '@/lib/tryItProfiles'
import { REDACTED, extractToken, hasSubmittedCredential, isSecretKey } from '@/lib/tryItToken'
import { vTooltip } from '@/lib/tooltip'
import { setStoredResponse, storedResponse } from '@/lib/tryItResponses'
import {
  buildCurlSample,
  buildFetchSample,
  buildGuzzleSample,
  buildLaravelSample,
  flattenFormFields,
} from '@/lib/codeSamples'
import type { SampleFile, SampleState } from '@/lib/codeSamples'
import { buildAiExampleDraft } from '@/lib/aiExampleDraft'
import { parseCurlForOperation } from '@/lib/curlImport'
import { buildPestDraft } from '@/lib/pestDraft'
import type { PestDraftInput } from '@/lib/pestDraft'
import {
  fieldKind,
  isFileSchema,
  isPlainObject,
  parseFormJson,
  stringifyFormJson,
} from '@/lib/schemaForm'
import { MAX_ISSUES, responseSchemaFor, validateAgainstSchema } from '@/lib/schemaValidation'
import type { SchemaIssue } from '@/lib/schemaValidation'
import {
  apiKeyNames,
  bodySecretNames,
  classifyInputs,
  ensureServerVariables,
  isSecretParameter,
  plainBaseUrl as storedPlainBaseUrl,
  selectedProfileId as storedSelectedProfileId,
  selectedServer as storedSelectedServer,
  serverVariables,
  setOperationInputs,
  setPlainBaseUrl,
  storedOperationInputs,
  switchProfile,
} from '@/lib/tryItSession'
import type { TryItOperationInputs } from '@/lib/tryItSession'
import {
  initialServerVariables,
  narrowServerVariables,
  operationParameters,
  operationServers,
  parameterRecord,
  resolveServerPreview,
  substitutePathParameters,
  withCurrentOrigin,
} from '@/lib/tryIt'
import type { EditableParameter } from '@/lib/tryIt'
import type {
  MediaTypeObject,
  OpenApiDocument,
  OperationEntry,
  RequestBodyObject,
  ServerObject,
} from '@/types/openapi'

const RESPONSE_BODY_LIMIT = 20_000
const RESPONSE_HEADER_LIMIT = 100
const BODYLESS_METHODS = new Set(['GET', 'HEAD'])
// Mirrors OutboundRequestGuard::SUPPORTED_METHODS on the PHP side. TRACE is absent
// there, so offering it here would only produce a 422 from the proxy.
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']
const FALLBACK_METHOD = 'GET'
// What ProxyController accepts as a part's Content-Type; anything else is left to its default.
const FILE_CONTENT_TYPE = /^[\w.+-]+\/[\w.+-]+$/
// The live samples follow the inputs; Pest and AiExample are built from the sent request.
const SAMPLE_BUILDERS: Record<Exclude<SampleLanguage, 'pest' | 'aiExample'>, (state: SampleState) => string> = {
  curl: buildCurlSample,
  laravel: buildLaravelSample,
  guzzle: buildGuzzleSample,
  fetch: buildFetchSample,
}
const SAMPLE_LANGUAGES: SampleLanguage[] = [...Object.keys(SAMPLE_BUILDERS) as SampleLanguage[], 'aiExample', 'pest']
// Every issue code the validator and the panel emit; each has a `validation.*` sentence.
const VALIDATION_CODES = [
  'type', 'required', 'enum', 'const', 'minimum', 'maximum', 'exclusiveMinimum',
  'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'pattern', 'format',
  'minItems', 'maxItems', 'uniqueItems', 'additional', 'variant', 'requiredParameter',
  'requiredFile',
] as const
type ValidationCode = typeof VALIDATION_CODES[number]

const props = withDefaults(
  defineProps<{
    document: OpenApiDocument
    operation: OperationEntry
    baseUrl?: string
    csrfToken?: string
    activeApi?: string
  }>(),
  {
    baseUrl: '/api-dock',
    csrfToken: '',
    activeApi: undefined,
  },
)

interface ProxyResult {
  status: number
  headers: Record<string, string>
  body: string
  truncated: boolean
  host: string
  url: string
  /** The upstream body was not text; the proxy replaced it with a placeholder. */
  binary?: boolean
}

type BodyKind = 'json' | 'multipart' | 'raw'

interface FormFilePart {
  name: string
  filename: string
  content_type?: string
  data: string
}

/** The Pest draft input taken at send time; `response` is filled in once it arrives. */
type SentSample = Omit<PestDraftInput, 'response'> & { response?: PestDraftInput['response'] }

interface ResponseCheck {
  state: 'issues' | 'valid' | 'noSchema' | 'binary' | 'notJson' | 'truncated'
  issues: SchemaIssue[]
}

// What this reader last typed into THIS operation's form. Read once, at setup: the
// panel is remounted per operation (the detail view keys it on the operation), so
// there is no second operation to reload for.
const storageOperationKey = computed(() =>
  operationDraftKey(props.operation.key, props.activeApi),
)
const remembered = storedOperationInputs(storageOperationKey.value)
const method = ref(initialMethod())
const path = ref(props.operation.path)
const parameters = ref<EditableParameter[]>(
  operationParameters(props.document, props.operation).map((parameter) => ({
    ...parameter,
    value: remembered.parameters[parameterMemoryKey(parameter)] ?? parameter.value,
  })),
)
// The origin the page was opened on leads the list: on a multi-tenant host the
// spec names the apex, but the reader is demonstrably on a tenant subdomain.
const servers = withCurrentOrigin(
  operationServers(props.document, props.operation),
  window.location.origin,
)
// The target belongs to the settings panel now: it owns the picker, and the panel
// follows whichever server the session holds. An unknown value falls back to the first
// entry rather than sending the request nowhere.
const selectedServer = computed<ServerObject | undefined>(() =>
  servers.find((server) => server.url === storedSelectedServer.value) ?? servers[0],
)
ensureServerVariables(initialServerVariables(selectedServer.value))
const plainBaseUrl = computed({
  get: () => storedPlainBaseUrl.value,
  set: setPlainBaseUrl,
})
// Fixed per mount for the same reason. `raw` keeps today's text editor and nothing else.
const bodyKind = requestBodyKind()
const declaredContentType = bodyContentType()
const bodySchema = resolveSchema(bodyMedia()?.schema, props.document)
// A remembered body outranks the generated one: it is what the reader last sent.
const bodyText = ref(remembered.body !== '' ? remembered.body : initialBodyText())
// The body fields the schema marks as credentials, emptied in the stored draft like the
// built-in names. Computed once, like `remembered`: the panel is remounted per operation.
const schemaSecretNames = bodySecretNames(bodyMedia()?.schema, props.document)
const formAvailable = bodyKind !== 'raw' && bodySchema !== undefined
// Top-level binary properties of a multipart body. Their values are the files below, never
// fields of the JSON text, so they are left out of the field list and the schema check.
const fileFields = bodyKind === 'multipart'
  ? Object.entries(bodySchema?.properties ?? {})
    .filter(([, schema]) => isFileSchema(schema, props.document))
    .map(([name, schema]) => ({ name, multiple: fieldKind(schema, props.document) === 'array' }))
  : []
const fileFieldNames = new Set(fileFields.map((field) => field.name))
// Held in memory only: never in `bodyText`, the stored draft or any web storage.
const files = ref<Record<string, File[]>>({})
// A native file input keeps its own selection, so clearing `files` has to remount the form.
const bodyFormKey = ref(0)
const bodyTitleId = `try-it-body-${useId()}`
const sampleTabId = `try-it-sample-${useId()}`
// The picker switches through the same function as the settings list, so the previous
// profile's target is released the same way from either panel.
const selectedProfileId = computed({
  get: () => storedSelectedProfileId.value,
  set: (id: string) => switchProfile(
    profiles.value.find((profile) => profile.id === id),
    selectedProfile.value,
    variableDefaults(),
  ),
})
const sendDenied = ref('')
const sending = ref(false)
const requestError = ref('')
// The last response this operation gave, so coming back to the endpoint does not
// look like the request was never sent. Same read-once reasoning as the form values.
const rememberedResponse = storedResponse(storageOperationKey.value)
const responseResult = ref<ProxyResult | undefined>(rememberedResponse)
const elapsedMs = ref<number | undefined>(rememberedResponse?.elapsedMs)
const copied = ref<'sample' | 'body' | ''>('')
const savingToken = ref(false)
// Reset with every send below, so the confirmation belongs to the response on screen
// rather than to a profile made from an earlier one.
const tokenSaved = ref(false)
// Where the request on screen actually went, taken when it was sent: the reader can switch
// profile or server while a login is in flight, and its token belongs to the old target.
const sentTarget = ref<{ baseUrl: string, serverVariables: Record<string, string> }>()
// The request the Pest tab describes, taken at the same moment as `sentTarget`: the draft must
// stay the request that was sent, whatever the reader edits afterwards. Replaced, never
// mutated, so a shallow ref is enough and keeps the identity check in `sendRequest` exact.
const sentSample = shallowRef<SentSample>()
// Which dialog is open, if any. One at a time by construction: both use the same overlay,
// so the focus trap below has a single panel to keep the tab ring inside.
const expandedPanel = ref<'body' | 'headers' | 'request' | 'curl' | ''>('')
const curlInputText = ref('')
const curlImportError = ref('')
const curlTextarea = ref<HTMLTextAreaElement>()
const closeModalButton = ref<HTMLButtonElement>()
// The control that opened the dialog, captured on click rather than held as a ref per
// button: focus has to return to whichever one was used.
const modalTrigger = ref<HTMLElement>()
const modalPanel = ref<HTMLElement>()

// Either endpoint answering 403 means the same thing: try-it is switched off for this
// reader, so the panel refuses rather than offering a send that cannot land.
const disabledReason = computed(() => sendDenied.value || profileDenied.value)
// A base URL the reader (or their profile) supplied is a concrete host and outranks the
// spec's template: the template would otherwise send the credential to the default
// server while the screen names another one.
const usesBaseUrlOverride = computed(() => plainBaseUrl.value.trim() !== '')
const applicableServerVariables = computed(() =>
  narrowServerVariables(selectedServer.value, serverVariables.value),
)
const resolvedBaseUrl = computed(() => {
  if (usesBaseUrlOverride.value || !selectedServer.value) {
    return plainBaseUrl.value
  }

  // Resolved from the narrowed values, never the raw map: the preview must name the
  // same host the payload below resolves to.
  return resolveServerPreview(selectedServer.value.url, applicableServerVariables.value)
})
const pathParameters = computed(() => parameters.value.filter((item) => item.in === 'path'))
const queryParameters = computed(() => parameters.value.filter((item) => item.in === 'query'))
const headerParameters = computed(() => parameters.value.filter((item) => item.in === 'header'))
// The request area lists the operation's own parameters and nothing else — path first, because that
// is the order they appear in the URL the reader is looking at.
const visibleParameters = computed(() => [
  ...pathParameters.value,
  ...queryParameters.value,
  ...headerParameters.value,
])
const resolvedPath = computed(() => substitutePathParameters(path.value, parameters.value))
const bodyless = computed(() => BODYLESS_METHODS.has(method.value))
const hasBodyText = computed(() => !bodyless.value && bodyText.value.trim() !== '')
const bodyParse = computed<{ value?: unknown; error?: string }>(() => {
  if (!hasBodyText.value) {
    return {}
  }

  if (bodyKind === 'raw') {
    return { value: bodyText.value }
  }

  try {
    return { value: JSON.parse(bodyText.value) as unknown }
  } catch {
    return { error: t('tryIt.invalidJson') }
  }
})
const formModelValue = computed<unknown>(() => {
  if (!hasBodyText.value || bodyKind === 'raw') {
    return bodyParse.value.value
  }

  try {
    return parseFormJson(bodyText.value)
  } catch {
    return bodyParse.value.value
  }
})
const selectedProfile = computed(() =>
  profiles.value.find((profile) => profile.id === selectedProfileId.value),
)
// Invalid text has no value to edit, so the form steps aside and the JSON error stays visible.
const showForm = computed(() =>
  formAvailable && bodyView.value === 'form' && !bodyless.value && !bodyParse.value.error,
)
const selectedFileNames = computed(() =>
  Object.values(files.value).flat().map((file) => file.name).join(', '),
)
// Advice, not a gate: sending deliberately wrong data is a legitimate test. Only invalid
// JSON blocks, as before.
const requestIssues = computed<SchemaIssue[]>(() => {
  const issues: SchemaIssue[] = visibleParameters.value
    .filter((parameter) => parameter.required === true && parameter.value.trim() === '')
    .map((parameter) => ({ path: parameter.name, code: 'requiredParameter', expected: parameter.in }))

  if (bodyless.value || bodyParse.value.error || bodyKind === 'raw') {
    return issues
  }

  if (!hasBodyText.value && bodyKind !== 'multipart') {
    if (resolvedRequestBody()?.required === true) {
      issues.push({ path: '', code: 'required' })
    }

    return issues
  }

  // The declared schema, not the flattened `bodySchema`: `allOf` branches are checked one by one.
  issues.push(...validateAgainstSchema(
    withUncheckedFiles(bodyParse.value.value),
    bodyMedia()?.schema,
    props.document,
    'request',
  ))

  for (const name of bodySchema?.required ?? []) {
    if (fileFieldNames.has(name) && !files.value[name]?.length) {
      issues.push({ path: name, code: 'requiredFile' })
    }
  }

  return issues
})
// The state every live sample is built from: the same request `sendRequest` would send now,
// files by name only — their content is never part of a sample.
const sampleState = computed<SampleState>(() => {
  const multipart = !bodyless.value && bodyKind === 'multipart'
  const raw = !bodyless.value && bodyKind === 'raw'
  const body = !hasBodyText.value || bodyParse.value.error ? undefined : formModelValue.value

  return {
    method: method.value,
    baseUrl: resolvedBaseUrl.value,
    path: resolvedPath.value,
    query: parameterRecord(parameters.value, 'query'),
    headers: effectiveHeaders(parameterRecord(parameters.value, 'header'), body !== undefined),
    body,
    profile: selectedProfile.value,
    bodyType: multipart ? 'multipart' : (raw ? 'raw' : 'json'),
    formFields: multipart ? withoutFileFields(body) : undefined,
    files: multipart ? sampleFiles() : [],
  }
})
// `''` on the Pest / AiExample tabs until a sent request has its response.
const activeSample = computed(() => {
  if (sampleLanguage.value !== 'pest' && sampleLanguage.value !== 'aiExample') {
    return SAMPLE_BUILDERS[sampleLanguage.value](sampleState.value)
  }

  const sent = sentSample.value

  if (!sent?.response) {
    return ''
  }

  return sampleLanguage.value === 'pest'
    ? buildPestDraft({ ...sent, response: sent.response })
    : buildAiExampleDraft({ ...sent, operationPath: props.operation.path, response: sent.response })
})
const renderedBody = computed(() => prettyResponseBody(responseResult.value?.body ?? ''))
const bodyWasDomTruncated = computed(() => renderedBody.value.length > RESPONSE_BODY_LIMIT)
const visibleBody = computed(() => renderedBody.value.slice(0, RESPONSE_BODY_LIMIT))
const visibleBodyJson = computed<{ valid: boolean; value?: unknown }>(() => {
  try {
    return { valid: true, value: parseFormJson(visibleBody.value) }
  } catch {
    return { valid: false }
  }
})
// Offered on a successful response only: a 401 body naming a `token` field is describing
// what it wanted, not handing one over.
const capturedToken = computed(() => {
  const result = responseResult.value

  if (!result || result.status < 200 || result.status >= 300 || result.truncated) {
    return null
  }

  const token = extractToken(result.body)

  // A response restored from storage is the masked copy, so its "token" is the mask:
  // offering it would create a profile whose credential is three asterisks.
  return token === REDACTED ? null : token
})
const requestPayload = computed(() => {
  if (!bodyless.value && !bodyParse.value.error) {
    return bodyText.value
  }

  return JSON.stringify({
    ...parameterRecord(parameters.value, 'path'),
    ...parameterRecord(parameters.value, 'query'),
  }, null, 2) ?? '{}'
})
const modalTitle = computed(() => {
  if (expandedPanel.value === 'curl') {
    return t('tryIt.importCurlTitle')
  }

  if (expandedPanel.value === 'headers') {
    return t('tryIt.responseHeaders')
  }

  return expandedPanel.value === 'request' ? t('tryIt.request') : t('tryIt.responseBody')
})
// The FULL body the proxy returned, not the display slice: a cut-off copy would report
// missing fields that are really there.
const responseCheck = computed<ResponseCheck | undefined>(() => {
  const result = responseResult.value

  if (!result) {
    return undefined
  }

  const schema = responseSchemaFor(props.document, props.operation.operation, result.status)

  if (!schema) {
    return { state: 'noSchema', issues: [] }
  }

  if (result.binary) {
    return { state: 'binary', issues: [] }
  }

  if (result.truncated) {
    return { state: 'truncated', issues: [] }
  }

  let parsed: unknown

  try {
    parsed = JSON.parse(result.body) as unknown
  } catch {
    return { state: 'notJson', issues: [] }
  }

  const issues = validateAgainstSchema(parsed, schema, props.document, 'response')

  return { state: issues.length > 0 ? 'issues' : 'valid', issues }
})
const responseNote = computed(() => {
  const check = responseCheck.value

  if (!check || check.state === 'issues') {
    return ''
  }

  return t(`validation.${check.state}`, { status: responseResult.value?.status ?? '' })
})
const visibleResponseHeaders = computed(() =>
  Object.entries(responseResult.value?.headers ?? {}).slice(0, RESPONSE_HEADER_LIMIT),
)
// Every switch applies its profile itself; this covers only the load — the stored id
// resolving once the list arrives after mount (a reload straight onto an operation), so
// the profile still applies. There was no profile before it, so nothing is released. A
// changed id is a switch that already applied, and a refreshed list that still holds the
// same profile is not a load: re-applying on every remount would overwrite what the
// reader typed.
watch([storedSelectedProfileId, selectedProfile], ([id, profile], [previousId, previousProfile]) => {
  if (profile && !previousProfile && id === previousId) {
    switchProfile(profile, undefined, variableDefaults())
  }
})

// Remember the composed request as it is typed, so leaving the endpoint and coming
// back — or reloading the page — does not hand the reader an empty form again.
// `deep` because the values live inside the parameter objects, not in the array.
// Everything goes through `classifyInputs` first: the form on screen keeps the
// credential the reader typed, the copy that outlives the tab never receives it.
watch([parameters, bodyText], () => {
  setOperationInputs(storageOperationKey.value, classifyInputs(
    {
      parameters: Object.fromEntries(
        parameters.value.map((parameter) => [parameterMemoryKey(parameter), parameter.value]),
      ),
      body: bodyText.value,
    },
    parameters.value,
    props.document.components?.securitySchemes,
    schemaSecretNames,
    props.document,
  ))
}, { deep: true })

// One fetch per mount and no polling: the list is shared module state, so what the
// settings panel creates is already visible here.
onMounted(() => void loadProfiles({ baseUrl: props.baseUrl, csrfToken: props.csrfToken }))

async function sendRequest(): Promise<void> {
  if (bodyParse.value.error || disabledReason.value) {
    return
  }

  sending.value = true
  requestError.value = ''
  responseResult.value = undefined
  elapsedMs.value = undefined
  tokenSaved.value = false
  const multipart = !bodyless.value && bodyKind === 'multipart'
  const sendsTextBody = !multipart && hasBodyText.value
  const headers = effectiveHeaders(parameterRecord(parameters.value, 'header'), sendsTextBody)
  sentTarget.value = { baseUrl: resolvedBaseUrl.value, serverVariables: { ...applicableServerVariables.value } }
  // Copies throughout: parameter values are edited in place, and the draft must not follow them.
  const snapshot: SentSample = {
    method: method.value,
    path: appPath(sentTarget.value.baseUrl, resolvedPath.value),
    query: parameterRecord(parameters.value, 'query'),
    headers,
    body: sendsTextBody || multipart ? bodyText.value : '',
    bodyType: multipart ? 'multipart' : 'json',
    formFields: multipart ? withoutFileFields(formModelValue.value) : undefined,
    files: multipart ? sampleFiles() : [],
    profile: selectedProfile.value ? { ...selectedProfile.value } : null,
    parameters: parameters.value.map((parameter) => ({ ...parameter })),
    securitySchemes: props.document.components?.securitySchemes,
    schemaSecretNames,
    document: props.document,
  }
  sentSample.value = snapshot
  // Read now for the same reason: an edit while the request is pending is not what was sent.
  const sentCredential = !bodyless.value && hasSubmittedCredential(bodyText.value, schemaSecretNames)
  // Dropped before the request goes out: a failed send must not leave the previous
  // response behind to be shown again on the next visit as if it were this one's.
  setStoredResponse(storageOperationKey.value, undefined)
  // Built in full before the files are read below, from the same moment as the snapshot:
  // an edit while they are encoded must not reach the request.
  const payload: Record<string, unknown> = {
    method: method.value,
    path: resolvedPath.value,
    query: parameterRecord(parameters.value, 'query'),
    headers,
  }

  // An override is already a concrete host, so the template is not consulted at all —
  // substituting into a server the reader has replaced would send the request somewhere
  // they did not ask for.
  if (usesBaseUrlOverride.value || !selectedServer.value) {
    payload.url = plainBaseUrl.value
  } else {
    payload.server = selectedServer.value.url
    payload.server_variables = applicableServerVariables.value
    payload.server_variable_spec = selectedServer.value.variables ?? {}
  }

  if (multipart) {
    // The proxy builds the multipart body itself; `body` would be ignored, so it is not sent.
    payload.body_type = 'multipart'
    payload.form_fields = flattenFormFields(withoutFileFields(formModelValue.value ?? {}))
      .map(([name, value]) => ({ name, value }))
  } else if (sendsTextBody) {
    // The editor text, not the parsed value: the proxy re-encodes anything it receives as
    // structured JSON, which turns `{}` into `[]` and unquotes a bare string. bodyParse above
    // only gates sending; what goes out is exactly what the reader sees.
    payload.body = bodyText.value
  }

  // The resolved profile, not the persisted id: while the list is still loading or after a failed
  // load the panel shows no profile at all, and sending the id anyway would apply a credential to a
  // request the reader sees as unauthenticated.
  if (selectedProfile.value) {
    payload.profile = selectedProfile.value.id
  }

  // Encoded before the clock starts: the time shown is the request's, not the encoding's.
  if (multipart) {
    try {
      payload.form_files = await readFormFiles()
    } catch {
      requestError.value = t('tryIt.fileReadError')
      sending.value = false
      return
    }
  }

  const startedAt = performance.now()

  try {
    const response = await fetch(endpoint('/try-it'), {
      method: 'POST',
      credentials: 'same-origin',
      headers: mutationHeaders(),
      body: JSON.stringify(payload),
    })
    const responsePayload = await readPayload(response)
    elapsedMs.value = Math.round((performance.now() - startedAt) * 10) / 10

    if (!response.ok) {
      handleFailure(response.status, responsePayload, t('tryIt.proxyHttpError', { status: response.status }))
      return
    }

    responseResult.value = normalizeProxyResult(responsePayload)

    // Only onto the snapshot this send took: a newer send (or an operation change) owns the tab now.
    if (sentSample.value === snapshot) {
      sentSample.value = {
        ...snapshot,
        response: {
          status: responseResult.value.status,
          // A cut-off or placeholder body has no structure worth asserting.
          body: responseResult.value.truncated || responseResult.value.binary ? '' : responseResult.value.body,
        },
      }
    }
    const apiKeys = apiKeyNames(props.document.components?.securitySchemes)
    const secretPathValues = snapshot.parameters
      .filter(
        (param) =>
          param.in === 'path'
          && param.value !== ''
          && (isSecretParameter(param, apiKeys, props.document) || isSecretKey(param.name)),
      )
      .map((param) => param.value)

    setStoredResponse(
      storageOperationKey.value,
      {
        ...responseResult.value,
        elapsedMs: elapsedMs.value ?? 0,
      },
      secretPathValues,
    )

    // A request that sent a credential and got a token back is a login, a register or a
    // refresh: the token is taken as the profile on its own. Any other response that
    // merely carries a `token` field — a device token, a reset token — only offers the
    // button, since taking it would silently switch the credential every request uses.
    if (capturedToken.value !== null && sentCredential) {
      await useTokenAsProfile()
    }
  } catch {
    elapsedMs.value = Math.round((performance.now() - startedAt) * 10) / 10
    requestError.value = t('tryIt.sendError')
  } finally {
    sending.value = false
  }
}

async function copySample(): Promise<void> {
  if (activeSample.value === '') {
    return
  }

  await navigator.clipboard.writeText(activeSample.value)
  copied.value = 'sample'
}

/** Arrow keys move between the language tabs, as in a WAI-ARIA tab list. */
function moveSampleTab(event: KeyboardEvent): void {
  const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0

  if (step === 0) {
    return
  }

  event.preventDefault()
  const index = SAMPLE_LANGUAGES.indexOf(sampleLanguage.value)
  sampleLanguage.value = SAMPLE_LANGUAGES[(index + step + SAMPLE_LANGUAGES.length) % SAMPLE_LANGUAGES.length]
  const list = (event.currentTarget as HTMLElement)
  void nextTick(() => list.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus())
}

// The clipboard gets the whole body, not the slice the DOM renders: the character limit
// exists to keep the page responsive, and silently copying a cut-off payload would be worse
// than the scroll it saves.
async function copyResponseBody(): Promise<void> {
  await navigator.clipboard.writeText(renderedBody.value)
  copied.value = 'body'
}

/**
 * Turns the token this response returned into a bearer profile and selects it, so every
 * following request carries it. The credential goes straight to the profile endpoint —
 * it is never written to web storage, and the panel only ever sees the masked hint back.
 */
async function useTokenAsProfile(): Promise<void> {
  const token = capturedToken.value

  if (token === null || savingToken.value) {
    return
  }

  savingToken.value = true
  const endpointTarget = { baseUrl: props.baseUrl, csrfToken: props.csrfToken }
  const requestTarget = sentTarget.value
    ?? { baseUrl: resolvedBaseUrl.value, serverVariables: applicableServerVariables.value }
  // The profile endpoint caps a label at 64 characters and this action has no label
  // field to shorten it in, so a long path is cut here rather than answered with 422.
  // The label is for display only; it decides nothing about replacement.
  const label = t('tryIt.tokenProfileLabel', { path: props.operation.path }).slice(0, 64)
  // Every login creates a profile, so the server replaces the one the previous login of
  // this operation made — in the same request, keyed by the operation rather than the
  // label — instead of letting them pile up and push the reader's own profiles out past
  // `max_profiles`. A key past the server's 255-character limit sends no source and so
  // replaces nothing.
  const source = storageOperationKey.value.length <= 255 ? storageOperationKey.value : undefined

  try {
    const created = await createProfile(endpointTarget, {
      label,
      baseUrl: requestTarget.baseUrl,
      serverVariables: requestTarget.serverVariables,
      scheme: 'bearer',
      credential: token,
      credentialHeader: '',
      source,
    }, variableDefaults())

    tokenSaved.value = created !== null
  } finally {
    savingToken.value = false
  }
}

function updateBodyFromForm(value: unknown): void {
  bodyText.value = stringifyFormJson(value === undefined ? null : value)
}

function updateFiles(next: Record<string, File[]>): void {
  files.value = next
}

/** The body value without its file properties: those travel as file parts. */
function withoutFileFields(value: unknown): unknown {
  if (fileFieldNames.size === 0 || !isPlainObject(value)) {
    return value
  }

  return Object.fromEntries(Object.entries(value).filter(([name]) => !fileFieldNames.has(name)))
}

/**
 * The body value for the schema check: the key of a selected file is present but `undefined`, which
 * the validator skips. So is a required one's, selected or not: `requiredFile` reports that.
 */
function withUncheckedFiles(value: unknown): unknown {
  if (fileFieldNames.size === 0 || !isPlainObject(value)) {
    return value
  }

  const present = [...fileFieldNames].filter((name) =>
    files.value[name]?.length || bodySchema?.required?.includes(name))

  return { ...withoutFileFields(value) as object, ...Object.fromEntries(present.map((name) => [name, undefined])) }
}

/** The chosen files as the samples name them: the part name `readFormFiles` sends, and the file name. */
function sampleFiles(): SampleFile[] {
  return fileFields.flatMap((field) => (files.value[field.name] ?? []).map((file) => ({
    name: field.multiple ? `${field.name}[]` : field.name,
    filename: file.name,
  })))
}

/** An array property is sent PHP-style (`name[]`), so the server receives every file. */
async function readFormFiles(): Promise<FormFilePart[]> {
  const parts: FormFilePart[] = []
  // Taken before the first read: a new selection while encoding is not what was sent.
  const chosen = files.value

  for (const field of fileFields) {
    for (const file of chosen[field.name] ?? []) {
      parts.push({
        name: field.multiple ? `${field.name}[]` : field.name,
        filename: file.name,
        ...(FILE_CONTENT_TYPE.test(file.type) ? { content_type: file.type } : {}),
        data: await readBase64(file),
      })
    }
  }

  return parts
}

/**
 * The operation path behind the base URL's own path, as the app routes it: with a server of
 * `https://example.test/api` the proxy reaches `/api/users/42`, not `/users/42`.
 */
function appPath(baseUrl: string, path: string): string {
  try {
    const prefix = new URL(baseUrl, window.location.origin).pathname.replace(/\/+$/, '')

    return `${prefix}/${path.replace(/^\//, '')}`
  } catch {
    return path
  }
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = String(reader.result)
      resolve(url.slice(url.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.readAsDataURL(file)
  })
}

function issueText(issue: SchemaIssue): string {
  const params = {
    path: issue.path === '' ? t('validation.root') : issue.path,
    expected: issue.expected ?? '',
    actual: issue.actual ?? '',
  }

  return isValidationCode(issue.code)
    ? t(`validation.${issue.code}`, params)
    : t('validation.unknown', { ...params, code: issue.code })
}

function isValidationCode(code: string): code is ValidationCode {
  return (VALIDATION_CODES as readonly string[]).includes(code)
}

function openModal(panel: 'body' | 'headers' | 'request' | 'curl', event: MouseEvent): void {
  modalTrigger.value = event.currentTarget as HTMLElement
  if (panel === 'curl') {
    curlInputText.value = ''
    curlImportError.value = ''
  }
  expandedPanel.value = panel
}

function applyCurlImport(): void {
  const parsed = parseCurlForOperation(curlInputText.value, props.document, props.operation)
  if (!parsed) {
    curlImportError.value = t('tryIt.importCurlInvalid')
    return
  }

  // The command is the whole request: what it leaves out is cleared, never kept from the last one.
  // Except a credential header, which the import refuses to carry; the reader's own stays.
  // A method the proxy cannot send becomes the harmless one, never the operation's own verb.
  method.value = parsed.method ?? FALLBACK_METHOD
  applyInputs({
    parameters: {
      ...Object.fromEntries(
        parameters.value
          .filter((parameter) => parameter.in !== 'header' || !isSecretKey(parameter.name))
          .map((parameter) => [parameterMemoryKey(parameter), '']),
      ),
      ...parsed.parameters,
    },
    body: '',
  })
  // Set directly: `applyInputs` leaves the body alone when the imported method carries none.
  bodyText.value = parsed.body ?? ''
  files.value = {}
  bodyFormKey.value += 1

  curlInputText.value = ''
  curlImportError.value = ''
  closeBodyModal()
}

function closeBodyModal(): void {
  expandedPanel.value = ''
}

function handleModalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    closeBodyModal()
    return
  }

  if (event.key === 'Tab' && modalPanel.value) {
    keepTabInside(event, modalPanel.value)
  }
}

watch(expandedPanel, async (panel) => {
  if (panel !== '') {
    window.addEventListener('keydown', handleModalKeydown)
    // Focus moves into the modal so the keyboard reader lands on the primary control
    // instead of continuing through the page behind the overlay.
    await nextTick()
    if (panel === 'curl' && curlTextarea.value) {
      curlTextarea.value.focus()
    } else {
      closeModalButton.value?.focus()
    }
    return
  }

  window.removeEventListener('keydown', handleModalKeydown)
  // Focus returns to the control that opened the dialog. The button can be gone — a new
  // response closes the modal and re-renders this area — so it is only refocused while it
  // is still on the page.
  await nextTick()

  if (modalTrigger.value?.isConnected) {
    modalTrigger.value.focus()
  }
})

// The panel is remounted per operation, but a draft of one endpoint must never be offered
// under another even if that ever changes.
watch(() => props.operation.key, () => {
  sentSample.value = undefined
})

// A fresh response replaces what the modal is showing, so leaving it open would put the
// previous run's body on screen under the new run's status line.
watch(responseResult, closeBodyModal)

onUnmounted(() => window.removeEventListener('keydown', handleModalKeydown))

function updateParameter(parameter: EditableParameter, event: Event): void {
  parameter.value = (event.target as HTMLInputElement).value
}

function applyInputs(inputs: TryItOperationInputs): void {
  for (const parameter of parameters.value) {
    const key = parameterMemoryKey(parameter)

    if (Object.hasOwn(inputs.parameters, key)) {
      parameter.value = inputs.parameters[key]
    }
  }

  if (!bodyless.value) {
    bodyText.value = inputs.body
  }
}

defineExpose({ applyInputs })

// What a variable the previous profile supplied returns to on a switch: the default of
// the server this request targets.
function variableDefaults(): Record<string, string> {
  return initialServerVariables(selectedServer.value)
}

function endpoint(suffix: string): string {
  return `${props.baseUrl.replace(/\/$/, '')}${suffix}`
}

function mutationHeaders(): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-CSRF-TOKEN': props.csrfToken,
  }
}

function handleFailure(status: number, payload: Record<string, unknown>, fallback: string): void {
  const message = typeof payload.message === 'string' ? payload.message : fallback

  if (status === 403) {
    sendDenied.value = message
    return
  }

  if (status >= 400) {
    requestError.value = message
  }
}

async function readPayload(response: Response): Promise<Record<string, unknown>> {
  try {
    const payload: unknown = await response.json()
    return isRecord(payload) ? payload : {}
  } catch {
    return {}
  }
}

function normalizeProxyResult(payload: Record<string, unknown>): ProxyResult {
  return {
    status: typeof payload.status === 'number' ? payload.status : 0,
    headers: isRecord(payload.headers)
      ? Object.fromEntries(
          Object.entries(payload.headers).map(([name, value]) => [name, String(value)]),
        )
      : {},
    body: typeof payload.body === 'string'
      ? payload.body
      : (JSON.stringify(payload.body ?? '') ?? ''),
    truncated: payload.truncated === true,
    binary: payload.binary === true,
    host: typeof payload.host === 'string' ? payload.host : '',
    url: typeof payload.url === 'string' ? payload.url : '',
  }
}

function prettyResponseBody(body: string): string {
  try {
    return stringifyFormJson(parseFormJson(body), 2)
  } catch {
    return body
  }
}

/**
 * Two parameters may share a name across locations — a `page` query and a `page`
 * header are different inputs — so the remembered value is keyed by both.
 */
function parameterMemoryKey(parameter: { in: string; name: string }): string {
  return `${parameter.in}:${parameter.name}`
}

function initialMethod(): string {
  const candidate = props.operation.method.toUpperCase()

  // A spec operation may declare a method the proxy cannot send (trace); the select
  // must never start on a value that is missing from METHODS.
  return METHODS.includes(candidate) ? candidate : FALLBACK_METHOD
}

function resolvedRequestBody(): RequestBodyObject | undefined {
  return resolveTarget<RequestBodyObject>(props.document, props.operation.operation.requestBody)
}

function requestBodyContent(): Record<string, MediaTypeObject> {
  return resolvedRequestBody()?.content ?? {}
}

function baseMediaType(mediaType: string): string {
  return mediaType.split(';')[0].trim().toLowerCase()
}

function mediaKeyOf(content: Record<string, MediaTypeObject>, type: string): string | undefined {
  return Object.keys(content).find((key) => baseMediaType(key) === type)
}

function jsonMediaKeyOf(content: Record<string, MediaTypeObject>): string | undefined {
  const keys = Object.keys(content)

  return keys.find((key) => baseMediaType(key) === 'application/json')
    ?? keys.find((key) => baseMediaType(key).endsWith('+json'))
}

/**
 * JSON (including `+json` vendor types) wins over multipart when an operation accepts both.
 * Operations declaring no requestBody at all stay `json` so an ad-hoc JSON body still works,
 * while an empty editor sends no body; `raw` is reserved for declared non-JSON media types.
 */
function requestBodyKind(): BodyKind {
  const content = requestBodyContent()

  if (Object.keys(content).length === 0 || jsonMediaKeyOf(content) !== undefined) {
    return 'json'
  }

  return mediaKeyOf(content, 'multipart/form-data') !== undefined ? 'multipart' : 'raw'
}

/** The media type the body editor is filled from: JSON, else multipart, else the first one. */
function bodyMedia(): MediaTypeObject | undefined {
  const content = requestBodyContent()
  const key = jsonMediaKeyOf(content) ?? mediaKeyOf(content, 'multipart/form-data')

  return key !== undefined ? content[key] : Object.values(content)[0]
}

/** The declared Content-Type to send with the body; none for plain JSON, the default everywhere. */
function bodyContentType(): string | undefined {
  const content = requestBodyContent()

  if (bodyKind === 'raw') {
    return Object.keys(content)[0]
  }

  const key = bodyKind === 'json' ? jsonMediaKeyOf(content) : undefined

  return key === 'application/json' || key?.includes('*') ? undefined : key
}

function effectiveHeaders(
  headers: Record<string, string>,
  hasTextBody: boolean,
): Record<string, string> {
  if (!hasTextBody || !declaredContentType) {
    return headers
  }

  const hasContentType = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')

  return hasContentType ? headers : { ...headers, 'Content-Type': declaredContentType }
}

function initialBodyText(): string {
  const content = requestBodyContent()
  const media = bodyMedia()
  // Scramble writes the body schema as a `$ref` and never fills the media type's own
  // `example`, so the declared example almost always lives one hop away.
  const schema = resolveSchema(media?.schema, props.document)
  const declared = media?.example ?? schema?.example ?? schema?.default

  if (declared !== undefined) {
    if (bodyKind === 'raw' && typeof declared === 'string') {
      return declared
    }

    return JSON.stringify(declared, null, 2) ?? '{}'
  }

  // Hand-written AI examples carry a real payload; they beat a generated skeleton.
  const aiRequest = props.operation.operation['x-ai-examples']?.[0]?.request

  // Same reasoning as the sample below: an array or scalar example is a body too.
  if (aiRequest !== undefined && aiRequest !== null) {
    if (bodyKind === 'raw' && typeof aiRequest === 'string') {
      return aiRequest
    }

    return JSON.stringify(aiRequest, null, 2) ?? '{}'
  }

  if (bodyKind === 'raw') {
    return ''
  }

  // An operation declaring no requestBody at all (`DELETE /users/{id}`, `POST /logout`)
  // starts bodyless rather than fabricating an empty `{}` JSON object.
  if (Object.keys(content).length === 0) {
    return ''
  }

  // A top-level array or scalar is a valid JSON body: taking only objects would
  // hand the reader `{}` for a schema that generated the right shape.
  const sample = schema ? sampleFromSchema(media?.schema, props.document) : undefined

  return JSON.stringify(sample ?? {}, null, 2) ?? '{}'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
</script>

<template>
  <section class="panel try-it-panel" data-api-dock-panel="try-it">
    <span v-if="loadingProfiles" class="panel-status">{{ t('tryIt.loadingProfiles') }}</span>

    <div v-if="disabledReason" class="panel-disabled" role="status" data-testid="try-it-disabled">
      <strong>{{ t('tryIt.disabled') }}</strong>
      <p>{{ disabledReason }}</p>
    </div>

    <template v-else>
      <div class="try-it-card">
        <div class="try-it-request-bar">
          <label class="try-it-control try-it-control--method">
            <span class="sr-only">{{ t('tryIt.method') }}</span>
            <select v-model="method" data-testid="method-input">
              <option v-for="candidate in METHODS" :key="candidate">{{ candidate }}</option>
            </select>
          </label>
          <label class="try-it-control try-it-control--path">
            <span class="sr-only">{{ t('tryIt.path') }}</span>
            <input v-model="path" data-testid="path-input" type="text">
          </label>
          <label class="try-it-control try-it-control--profile">
            <span class="sr-only">{{ t('tryIt.authenticationProfile') }}</span>
            <select v-model="selectedProfileId" data-testid="profile-select">
              <option value="">{{ t('tryIt.noProfile') }}</option>
              <option v-for="profile in profiles" :key="profile.id" :value="profile.id">
                {{ profile.label }} · {{ profile.credential_hint }}
              </option>
            </select>
          </label>
          <button
            class="try-it-profile-add"
            data-testid="toggle-profile-form"
            type="button"
            :title="t('tryIt.createShortLivedProfile')"
            :aria-label="t('tryIt.createShortLivedProfile')"
            @click="openSettings"
          ><i class="pi pi-plus" /></button>
          <button
            class="try-it-profile-add"
            data-testid="open-curl-import"
            type="button"
            :title="t('tryIt.importCurlTitle')"
            :aria-label="t('tryIt.importCurlTitle')"
            @click="openModal('curl', $event)"
          ><i class="pi pi-upload" /></button>
          <button
            class="button button--primary try-it-send"
            data-testid="send-request"
            type="button"
            :disabled="sending || !!bodyParse.error"
            @click="sendRequest"
          >{{ sending ? t('tryIt.sending') : t('tryIt.send') }}</button>
        </div>

        <p
          v-if="requestError || profileError"
          class="field-error try-it-request-error"
          role="alert"
        >{{ requestError || profileError }}</p>

        <div v-if="requestIssues.length" class="schema-issues schema-issues--request" data-testid="request-issues">
          <span class="schema-issues__title">{{ t('validation.requestIssues', { count: requestIssues.length }) }}</span>
          <ul class="schema-issues__list">
            <li v-for="(issue, index) in requestIssues" :key="index">{{ issueText(issue) }}</li>
          </ul>
        </div>

        <div class="try-it-options">
          <div v-if="visibleParameters.length" class="try-it-parameters">
            <label v-for="parameter in visibleParameters" :key="`${parameter.in}:${parameter.name}`" class="try-it-parameter">
              <span class="try-it-parameter__label">{{ parameter.name }}<em v-if="parameter.required" class="try-it-parameter__required" :title="t('operation.required')">*</em></span>
              <input :value="parameter.value" :data-testid="`parameter-${parameter.in}-${parameter.name}`" type="text" @input="updateParameter(parameter, $event)">
            </label>
          </div>

          <div v-if="!bodyless" class="try-it-body-editor">
            <div class="try-it-body-editor__header">
              <span :id="bodyTitleId" class="try-it-body-editor__title">{{ showForm ? t('tryIt.formBody') : t('tryIt.jsonBody') }}</span>
              <div v-if="formAvailable" class="try-it-body-view" role="group" :aria-label="t('tryIt.bodyView')">
                <button
                  type="button"
                  class="try-it-body-view__option"
                  data-testid="body-view-json"
                  :aria-pressed="!showForm"
                  @click="bodyView = 'json'"
                >JSON</button>
                <button
                  type="button"
                  class="try-it-body-view__option"
                  data-testid="body-view-form"
                  :aria-pressed="showForm"
                  :disabled="!!bodyParse.error"
                  :title="bodyParse.error || undefined"
                  @click="bodyView = 'form'"
                >{{ t('tryIt.bodyViewForm') }}</button>
              </div>
            </div>
            <div v-if="showForm" class="try-it-body-form" role="group" :aria-labelledby="bodyTitleId" data-testid="body-form">
              <SchemaForm
                :key="bodyFormKey"
                :schema="bodySchema"
                :document="document"
                :model-value="formModelValue"
                :files="files"
                :allow-files="bodyKind === 'multipart'"
                @update:model-value="updateBodyFromForm"
                @update:files="updateFiles"
              />
            </div>
            <div v-else class="field body-editor">
              <textarea v-model="bodyText" :aria-labelledby="bodyTitleId" data-testid="body-editor" rows="10" spellcheck="false"></textarea>
              <small v-if="bodyParse.error" class="field-error" role="alert" data-testid="body-error">{{ bodyParse.error }}</small>
            </div>
            <small v-if="fileFields.length && !showForm" class="try-it-body-editor__hint" data-testid="body-files-hint">{{ selectedFileNames ? t('tryIt.filesSelected', { names: selectedFileNames }) : t('tryIt.filesInFormView') }}</small>
          </div>
        </div>

        <div class="code-sample">
          <div class="code-sample__tabs" role="tablist" :aria-label="t('tryIt.codeSamples')" @keydown="moveSampleTab">
            <button
              v-for="language in SAMPLE_LANGUAGES"
              :id="`${sampleTabId}-${language}`"
              :key="language"
              type="button"
              role="tab"
              class="code-sample__tab"
              :data-testid="`sample-${language}`"
              :aria-selected="sampleLanguage === language"
              :aria-controls="sampleTabId"
              :tabindex="sampleLanguage === language ? 0 : -1"
              @click="sampleLanguage = language; copied = ''"
            >{{ t(`tryIt.sample.${language}`) }}</button>
          </div>
          <pre
            v-if="activeSample !== ''"
            :id="sampleTabId"
            role="tabpanel"
            :aria-labelledby="`${sampleTabId}-${sampleLanguage}`"
            :data-testid="sampleLanguage === 'curl' ? 'curl-sample' : `sample-code-${sampleLanguage}`"
          >{{ activeSample }}</pre>
          <p
            v-else
            :id="sampleTabId"
            role="tabpanel"
            class="code-sample__hint"
            :aria-labelledby="`${sampleTabId}-${sampleLanguage}`"
            data-testid="pest-hint"
          >{{ sampleLanguage === 'aiExample' ? t('tryIt.aiExampleHint') : t('tryIt.pestHint') }}</p>
          <button v-if="activeSample !== ''" type="button" class="code-copy-button" :title="copied === 'sample' ? t('tryIt.copied') : t('tryIt.copySample')" :aria-label="copied === 'sample' ? t('tryIt.copied') : t('tryIt.copySample')" data-testid="copy-sample" @click="copySample">
            <i :class="copied === 'sample' ? 'pi pi-check' : 'pi pi-copy'" />
          </button>
          <p v-if="sampleLanguage === 'pest' || sampleLanguage === 'aiExample'" class="credential-note" data-testid="pest-review-note">{{ t('tryIt.pestReviewNote') }}</p>
          <p v-else-if="selectedProfile" class="credential-note">{{ t('tryIt.credentialNote', { hint: selectedProfile.credential_hint }) }}</p>
        </div>
      </div>

      <div v-if="responseResult" class="proxy-response" aria-live="polite">
        <div class="proxy-response__summary">
          <strong>{{ t('operation.response') }}</strong>
          <span class="status-code" :data-success="responseResult.status >= 200 && responseResult.status < 300">{{ responseResult.status }}</span>
          <code>{{ responseResult.url }}</code>
          <span class="proxy-response__timing">{{ elapsedMs }} ms</span>
          <button
            v-if="responseCheck"
            type="button"
            class="schema-check"
            :data-state="responseCheck.state"
            data-testid="response-check"
            @click="openModal('body', $event)"
          >{{ responseCheck.state === 'issues' ? t('validation.responseIssueCount', { count: responseCheck.issues.length }) : responseCheck.state === 'valid' ? t('validation.responseValidShort') : t('validation.responseUncheckedShort') }}</button>
          <button v-if="capturedToken" type="button" class="code-copy-button" :disabled="savingToken" v-tooltip="tokenSaved ? t('tryIt.tokenProfileCreated') : t('tryIt.useTokenAsProfile')" :aria-label="tokenSaved ? t('tryIt.tokenProfileCreated') : t('tryIt.useTokenAsProfile')" data-testid="use-token-as-profile" @click="useTokenAsProfile">
            <i :class="tokenSaved ? 'pi pi-check' : 'pi pi-key'" />
          </button>
          <button type="button" class="code-copy-button" v-tooltip="t('tryIt.request')" :aria-label="t('tryIt.request')" data-testid="expand-request" @click="openModal('request', $event)">
            <i class="pi pi-send" />
          </button>
          <button v-if="visibleResponseHeaders.length" type="button" class="code-copy-button" v-tooltip="t('tryIt.responseHeaders')" :aria-label="t('tryIt.responseHeaders')" data-testid="expand-response-headers" @click="openModal('headers', $event)">
            <i class="pi pi-list" />
          </button>
        </div>
        <p v-if="responseResult.truncated" class="truncation-notice">{{ t('tryIt.proxyTruncated') }}</p>
        <div class="proxy-response__columns">
          <div class="proxy-response__result">
            <div class="proxy-response__result-header">
              <span class="panel-label">{{ t('tryIt.responseBody') }}</span>
              <div class="proxy-response__result-actions">
                <button type="button" class="code-copy-button" v-tooltip="copied === 'body' ? t('tryIt.copied') : t('tryIt.copyResponseBody')" :aria-label="copied === 'body' ? t('tryIt.copied') : t('tryIt.copyResponseBody')" data-testid="copy-response-body" @click="copyResponseBody">
                  <i :class="copied === 'body' ? 'pi pi-check' : 'pi pi-copy'" />
                </button>
                <button type="button" class="code-copy-button" v-tooltip="t('tryIt.expandResponseBody')" :aria-label="t('tryIt.expandResponseBody')" data-testid="expand-response-body" @click="openModal('body', $event)">
                  <i class="pi pi-window-maximize" />
                </button>
              </div>
            </div>
            <JsonTree v-if="visibleBodyJson.valid" class="proxy-response__json" data-testid="response-body" :value="visibleBodyJson.value" />
            <pre v-else data-testid="response-body">{{ visibleBody }}</pre>
            <p v-if="bodyWasDomTruncated" class="truncation-notice">{{ t('tryIt.responseBodyTruncated', { limit: RESPONSE_BODY_LIMIT }) }}</p>
          </div>
        </div>
      </div>

      <Teleport to="body">
        <div v-if="expandedPanel" class="body-modal" data-testid="response-body-modal" @click.self="closeBodyModal">
          <div ref="modalPanel" class="body-modal__panel" role="dialog" aria-modal="true" :aria-label="modalTitle">
            <header class="body-modal__header">
              <span class="panel-label">{{ modalTitle }}</span>
              <div class="proxy-response__result-actions">
                <button v-if="expandedPanel === 'body'" type="button" class="code-copy-button" v-tooltip="copied === 'body' ? t('tryIt.copied') : t('tryIt.copyResponseBody')" :aria-label="copied === 'body' ? t('tryIt.copied') : t('tryIt.copyResponseBody')" data-testid="copy-response-body-modal" @click="copyResponseBody">
                  <i :class="copied === 'body' ? 'pi pi-check' : 'pi pi-copy'" />
                </button>
                <button type="button" class="code-copy-button" v-tooltip="t('common.close')" :aria-label="t('common.close')" ref="closeModalButton" data-testid="close-response-body-modal" @click="closeBodyModal">
                  <i class="pi pi-times" />
                </button>
              </div>
            </header>
            <div class="body-modal__content">
              <template v-if="expandedPanel === 'curl'">
                <form class="curl-import-form" @submit.prevent="applyCurlImport">
                  <p class="settings-section__hint">{{ t('tryIt.importCurlHint') }}</p>
                  <label class="field">
                    <span class="sr-only">{{ t('tryIt.importCurlTitle') }}</span>
                    <textarea
                      ref="curlTextarea"
                      v-model="curlInputText"
                      data-testid="curl-import-textarea"
                      rows="6"
                      spellcheck="false"
                      :placeholder="t('tryIt.importCurlPlaceholder')"
                    />
                  </label>
                  <p v-if="curlImportError" class="field-error" role="alert" data-testid="curl-import-error">
                    {{ curlImportError }}
                  </p>
                  <div class="curl-import-form__actions">
                    <button type="button" class="button button--quiet" @click="closeBodyModal">
                      {{ t('common.cancel') }}
                    </button>
                    <button type="submit" class="button button--primary" data-testid="curl-import-apply">
                      {{ t('tryIt.importCurlApply') }}
                    </button>
                  </div>
                </form>
              </template>
              <template v-else-if="expandedPanel === 'headers'">
                <div class="response-headers" data-testid="response-headers-expanded">
                  <div v-for="([name, value]) in visibleResponseHeaders" :key="name"><code>{{ name }}</code><span>{{ value }}</span></div>
                </div>
                <p v-if="Object.keys(responseResult?.headers ?? {}).length > RESPONSE_HEADER_LIMIT" class="truncation-notice">{{ t('tryIt.responseHeadersTruncated', { limit: RESPONSE_HEADER_LIMIT }) }}</p>
              </template>
              <template v-else-if="expandedPanel === 'request'">
                <pre data-testid="request-expanded">{{ requestPayload }}</pre>
              </template>
              <template v-else>
                <div v-if="responseCheck" class="schema-issues schema-issues--response" :data-state="responseCheck.state" data-testid="response-issues">
                  <template v-if="responseCheck.state === 'issues'">
                    <span class="schema-issues__title">{{ t('validation.responseIssues', { count: responseCheck.issues.length }) }}</span>
                    <ul class="schema-issues__list">
                      <li v-for="(issue, index) in responseCheck.issues" :key="index">{{ issueText(issue) }}</li>
                    </ul>
                    <p v-if="responseCheck.issues.length >= MAX_ISSUES" class="schema-issues__note">{{ t('common.showingFirst', { limit: MAX_ISSUES }) }}</p>
                  </template>
                  <p v-else class="schema-issues__note">{{ responseNote }}</p>
                </div>
                <JsonTree v-if="visibleBodyJson.valid" data-testid="response-body-expanded" :value="visibleBodyJson.value" />
                <pre v-else data-testid="response-body-expanded">{{ visibleBody }}</pre>
              </template>
            </div>
            <p v-if="expandedPanel === 'body' && bodyWasDomTruncated" class="truncation-notice body-modal__notice">{{ t('tryIt.responseBodyTruncated', { limit: RESPONSE_BODY_LIMIT }) }}</p>
          </div>
        </div>
      </Teleport>
    </template>
  </section>
</template>
