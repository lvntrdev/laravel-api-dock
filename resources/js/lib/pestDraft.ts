import { encodesAsList, phpLiteral } from '@/lib/codeSamples'
import type { SampleFile } from '@/lib/codeSamples'
import { LosslessNumber, isLosslessPlainObject, parseFormJson, stringifyFormJson } from '@/lib/losslessJson'
import type { EditableParameter, TryItProfile } from '@/lib/tryIt'
import { apiKeyNames, isSecretParameter } from '@/lib/tryItSession'
import { blankSecrets, isSecretKey } from '@/lib/tryItToken'
import type { OpenApiDocument, ParameterObject } from '@/types/openapi'

/**
 * The request as it was sent, plus the response it got: what a Pest draft is built from.
 * `path` is app-relative with its parameters already substituted; `parameters` carry the
 * values that were sent, which is how a secret path value is found again in `path`.
 */
export interface PestDraftInput {
  method: string
  path: string
  query: Readonly<Record<string, string>>
  headers: Readonly<Record<string, string>>
  /** The editor text that was sent; `''` when the request had no body. */
  body: string
  bodyType?: 'json' | 'multipart'
  /** The multipart text fields: the parsed field tree, or flattened `[name, value]` pairs. */
  formFields?: unknown
  files?: readonly SampleFile[]
  profile?: TryItProfile | null
  parameters: readonly EditableParameter[]
  securitySchemes?: unknown
  schemaSecretNames?: ReadonlySet<string>
  document?: OpenApiDocument
  response: { status: number, body: string }
}

// Security boundary: the draft is written to be committed into the host app's repository.
// Nothing typed as a credential may reach it — the profile becomes a placeholder, header
// values survive only on the allowlist below, secret path/query values and secret body
// fields are blanked, and the response contributes its keys, never a value.
const PLACEHOLDER = '<redacted>'
const HEADER_ALLOWLIST = new Set(['accept', 'accept-language', 'content-type', 'x-requested-with'])
const JSON_VERBS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
const BODYLESS = new Set(['GET', 'HEAD'])
const TODO_BODY = '// TODO: request body omitted — it could not be checked for credentials.'
const INDENT = '    '
// Response keys are read this many levels deep; anything below contributes its key only.
const STRUCTURE_DEPTH = 4
// A payload nested deeper than this is not printed: a real request never needs it, and an
// unbounded one would make the draft (and the recursive printer) arbitrarily large.
const PAYLOAD_DEPTH = 64
// Wider than `isSecretParameter` for path and query only, because a wrong guess here costs
// a placeholder and a miss costs a committed credential: Laravel's own token guard reads
// `api_token`, which no exact-name list carries.
const SECRET_NAME_PART = /token|secret|passw|api[-_]?key|signature|credential/i

type Structure = (string | [string, Structure])[]

interface Payload {
  code?: string
  /** An empty root object: the JSON helpers accept an array only, and `[]` would encode as a list. */
  forceObject?: boolean
  omitted: boolean
  files: boolean
}

export function buildPestDraft(input: PestDraftInput): string {
  const method = input.method.toUpperCase()
  const apiKeys = apiKeyNames(input.securitySchemes)
  const path = redactPath(input.path, input.parameters, apiKeys, input.document)
  const uri = `${path}${queryString(input.query, input.parameters, apiKeys, input.document)}`
  const multipart = input.bodyType === 'multipart'
  const credential = credentialCall(input.profile)
  const headers = draftHeaders(input.headers, credential?.header, multipart)
  const payload: Payload = BODYLESS.has(method)
    ? { omitted: false, files: false }
    : requestPayload(input, multipart, input.schemaSecretNames ?? new Set())
  const status = Number.isInteger(input.response.status) ? input.response.status : 0
  const chain: string[] = []

  if (credential) {
    chain.push(credential.call)
  }

  const typeName = Object.keys(headers).find((name) => name.toLowerCase() === 'content-type')
  const contentType = typeName === undefined ? undefined : headers[typeName]
  const formCall = !BODYLESS.has(method)
    && (multipart || (payload.code === undefined && contentType !== undefined && !/[/+]json/i.test(contentType)))
  const args = [phpLiteral(uri), ...(payload.code === undefined ? [] : [payload.code])]

  if (!formCall && !BODYLESS.has(method)) {
    const helperHeaders: Record<string, string> = {}

    // The JSON helpers set their own Content-Type over `withHeaders()`; only their argument wins.
    if (typeName !== undefined && contentType !== undefined && contentType !== 'application/json') {
      helperHeaders[typeName] = contentType
      delete headers[typeName]
    }

    if (Object.keys(helperHeaders).length > 0 || payload.forceObject) {
      args.splice(1, 1, payload.code ?? '[]', phpLiteral(helperHeaders, 2))
    }

    if (payload.forceObject) {
      args.push('JSON_FORCE_OBJECT')
    }
  }

  if (Object.keys(headers).length > 0) {
    chain.push(`withHeaders(${phpLiteral(headers, 2)})`)
  }

  if (formCall) {
    chain.push(`${method.toLowerCase()}(${args.join(', ')})`)
  } else {
    chain.push(
      JSON_VERBS.has(method)
        ? `${method.toLowerCase()}Json(${args.join(', ')})`
        : `json(${[phpLiteral(method), ...args].join(', ')})`,
    )
  }

  const lines = [
    '// Pest draft generated by API Dock from a sent request. Credentials are placeholders',
    '// and header values outside a short allowlist are redacted; review it before committing.',
  ]

  if (payload.files) {
    lines.push('// Add to the top of the test file: use Illuminate\\Http\\UploadedFile;')
  }

  lines.push('', `it(${phpLiteral(`${method} ${path} returns ${status}`)}, function () {`)

  if (payload.omitted) {
    lines.push(`${INDENT}${TODO_BODY}`)
  }

  lines.push(`${INDENT}$response = $this${chain.map((call) => `\n${INDENT}${INDENT}->${call}`).join('')};`, '')

  const structure = responseStructure(input.response.body)

  if (structure.length > 0) {
    lines.push(
      `${INDENT}$response`,
      `${INDENT}${INDENT}->assertStatus(${status})`,
      `${INDENT}${INDENT}->assertJsonStructure(${renderStructure(structure, 2)});`,
    )
  } else {
    lines.push(`${INDENT}$response->assertStatus(${status});`)
  }

  lines.push('});')

  return lines.join('\n')
}

/** The profile as a placeholder call per scheme; its `credential_hint` is never read. */
function credentialCall(profile: TryItProfile | null | undefined): { call: string, header: string } | undefined {
  if (!profile) {
    return undefined
  }

  if (profile.scheme === 'bearer') {
    return { call: "withToken('<token>')", header: 'authorization' }
  }

  if (profile.scheme === 'basic') {
    return { call: "withBasicAuth('<username>', '<password>')", header: 'authorization' }
  }

  if (profile.scheme === 'header') {
    const name = profile.credential_header || 'Authorization'

    return { call: `withHeader(${phpLiteral(name)}, '<credential>')`, header: name.toLowerCase() }
  }

  return undefined
}

/** Fail-closed: a header keeps its value only on the allowlist, whatever its name suggests. */
function draftHeaders(
  headers: Readonly<Record<string, string>>,
  credentialHeader: string | undefined,
  multipart: boolean,
): Record<string, string> {
  const result: Record<string, string> = {}

  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase()

    // The credential call above already sets this header; a multipart boundary is the
    // test client's to write.
    if (lower === credentialHeader || (multipart && lower === 'content-type')) {
      continue
    }

    result[name] = HEADER_ALLOWLIST.has(lower) ? value : PLACEHOLDER
  }

  if (multipart) {
    result['Content-Type'] = 'multipart/form-data'
  }

  return result
}

/**
 * The path arrives substituted, so a secret path value is replaced where it appears —
 * encoded as the panel sends it, and raw. Over-replacing a short value is the safe side.
 */
function redactPath(
  path: string,
  parameters: readonly EditableParameter[],
  apiKeys: ReadonlySet<string>,
  document?: OpenApiDocument,
): string {
  let redacted = path

  for (const parameter of parameters) {
    if (parameter.in !== 'path' || !parameter.value || !isSecretValue(parameter, apiKeys, document)) {
      continue
    }

    for (const form of [encodeURIComponent(parameter.value), parameter.value]) {
      redacted = redacted.split(form).join(PLACEHOLDER)
    }
  }

  return redacted
}

function queryString(
  query: Readonly<Record<string, string>>,
  parameters: readonly EditableParameter[],
  apiKeys: ReadonlySet<string>,
  document?: OpenApiDocument,
): string {
  const parts = Object.entries(query).map(([name, value]) => {
    // An undeclared query key is still judged by its name and the api key schemes.
    const parameter = parameters.find((candidate) => candidate.in === 'query' && candidate.name === name)
      ?? { name, in: 'query' }
    const shown = isSecretValue(parameter, apiKeys, document) ? PLACEHOLDER : encodeURIComponent(value)

    return `${encodeURIComponent(name)}=${shown}`
  })

  return parts.length > 0 ? `?${parts.join('&')}` : ''
}

function isSecretValue(
  parameter: ParameterObject,
  apiKeys: ReadonlySet<string>,
  document?: OpenApiDocument,
): boolean {
  return isSecretParameter(parameter, apiKeys, document) || SECRET_NAME_PART.test(parameter.name)
}

function requestPayload(input: PestDraftInput, multipart: boolean, secretNames: ReadonlySet<string>): Payload {
  if (!multipart) {
    if (input.body.trim() === '') {
      return { omitted: false, files: false }
    }

    const value = blankedJson(input.body, secretNames)

    return value === undefined
      ? { omitted: true, files: false }
      : { code: phpLiteral(value, 2), forceObject: !Array.isArray(value) && Object.keys(value).length === 0, omitted: false, files: false }
  }

  const fields = multipartFields(input, secretNames)
  const files = fileEntries(input.files ?? [])
  const entries = [
    ...Object.entries(fields ?? {})
      .filter(([name]) => !files.has(name))
      .flatMap(([name, value]) => formValue(value).map((item): [string, unknown] => [name, item]))
      .map(([name, value]) => `${phpLiteral(name)} => ${phpLiteral(value, 3, true)}`),
    ...[...files].map(([name, code]) => `${phpLiteral(name)} => ${code}`),
  ]
  const code = entries.length > 0
    ? `[\n${entries.map((entry) => `${INDENT.repeat(3)}${entry},`).join('\n')}\n${INDENT.repeat(2)}]`
    : undefined

  return { code, omitted: fields === undefined, files: files.size > 0 }
}

/**
 * A multipart value as the server receives it, like `flattenFormFields`: text only, booleans as
 * 1/0. Wrapped in a list so that a null or empty value, which sends no part, is an empty one.
 */
function formValue(value: unknown): unknown[] {
  if (value === null || value === undefined) {
    return []
  }

  // An array goes by its indexes too: a dropped item must not shift the ones after it.
  if (Array.isArray(value) || isPlainObject(value)) {
    const entries = Object.entries(value).flatMap(([key, item]) =>
      formValue(item).map((formItem): [string, unknown] => [key, formItem]))

    const fields = Object.fromEntries(entries)

    // `name[0]` arrives as an array item, so no `(object)` cast belongs in form data.
    return entries.length > 0 ? [encodesAsList(fields) ? Object.values(fields) : fields] : []
  }

  return [typeof value === 'boolean' ? (value ? '1' : '0') : String(value)]
}

/**
 * The text fields with every credential blanked, or `undefined` when they could not be
 * checked. Flattened pairs are judged per bracket segment, so `user[password]` is caught;
 * a field tree goes through `blankSecrets` like a JSON body.
 */
function multipartFields(input: PestDraftInput, secretNames: ReadonlySet<string>): Record<string, unknown> | undefined {
  const fields = input.formFields

  if (Array.isArray(fields) && fields.length === 0) {
    return {}
  }

  if (isPairList(fields)) {
    const extra = lowered(secretNames)

    return Object.fromEntries(fields.map(([name, value]) => [
      name,
      bracketSegments(name).some((segment) => isSecretKey(segment) || extra.has(segment.toLowerCase()))
        ? ''
        : String(value),
    ]))
  }

  let text: string

  try {
    text = fields === undefined || fields === null ? input.body : stringifyFormJson(fields, null)
  } catch {
    return undefined
  }

  if (text.trim() === '') {
    return {}
  }

  const value = blankedJson(text, secretNames)

  return isPlainObject(value) ? value : undefined
}

/** `blankSecrets`, then parsed; `undefined` for anything that cannot be printed safely. */
function blankedJson(text: string, secretNames: ReadonlySet<string>): Record<string, unknown> | unknown[] | undefined {
  const blanked = blankSecrets(text, secretNames)

  if (blanked === '') {
    return undefined
  }

  let value: unknown

  try {
    value = parseFormJson(blanked)
  } catch {
    // Text that is not JSON has no keys to blank, so there is nothing safe to print.
    return undefined
  }

  if (!(Array.isArray(value) || isPlainObject(value)) || !withinDepth(value, PAYLOAD_DEPTH)) {
    return undefined
  }

  return value
}

/** Part name => `UploadedFile::fake()` call; `name[]` parts become one array. */
function fileEntries(files: readonly SampleFile[]): Map<string, string> {
  const grouped = new Map<string, { multiple: boolean, calls: string[] }>()

  for (const file of files) {
    const multiple = file.name.endsWith('[]')
    const name = multiple ? file.name.slice(0, -2) : file.name
    const entry = grouped.get(name) ?? { multiple, calls: [] }

    entry.multiple ||= multiple
    entry.calls.push(`UploadedFile::fake()->create(${phpLiteral(file.filename)}, 1)`)
    grouped.set(name, entry)
  }

  return new Map([...grouped].map(([name, entry]) => [
    name,
    entry.multiple || entry.calls.length > 1 ? `[${entry.calls.join(', ')}]` : entry.calls[0],
  ]))
}

/** The response's KEYS as an `assertJsonStructure` list; values never enter it. */
function responseStructure(body: string): Structure {
  let value: unknown

  try {
    value = JSON.parse(body) as unknown
  } catch {
    return []
  }

  return structureOf(value, 1)
}

function structureOf(value: unknown, level: number): Structure {
  if (Array.isArray(value)) {
    const items = value.filter(isPlainObject)

    if (items.length === 0 || items.length !== value.length) {
      return []
    }

    // `'*'` asserts every item, so only the structure every item shares is listed, at every depth.
    const nested = items
      .map((item) => level < STRUCTURE_DEPTH ? structureOf(item, level + 1) : Object.keys(item))
      .reduce(sharedStructure)

    return nested.length > 0 ? [['*', nested]] : []
  }

  if (!isPlainObject(value)) {
    return []
  }

  return Object.entries(value).map(([key, item]) => {
    const nested = level < STRUCTURE_DEPTH ? structureOf(item, level + 1) : []

    return nested.length > 0 ? [key, nested] : key
  })
}

/** The part of two structures both have; a key whose children differ keeps only the shared ones, down to the key alone. */
function sharedStructure(left: Structure, right: Structure): Structure {
  return left.flatMap((entry): Structure => {
    const key = typeof entry === 'string' ? entry : entry[0]
    const other = right.find((candidate) => (typeof candidate === 'string' ? candidate : candidate[0]) === key)

    if (other === undefined) {
      return []
    }

    if (typeof entry === 'string' || typeof other === 'string') {
      return [key]
    }

    const children = sharedStructure(entry[1], other[1])

    return [children.length > 0 ? [key, children] : key]
  })
}

function renderStructure(structure: Structure, indent: number): string {
  const inner = INDENT.repeat(indent + 1)
  const items = structure.map((item) => typeof item === 'string'
    ? `${inner}${phpLiteral(item)},`
    : `${inner}${phpLiteral(item[0])} => ${renderStructure(item[1], indent + 1)},`)

  return `[\n${items.join('\n')}\n${INDENT.repeat(indent)}]`
}

/** Iterative, so a body nested past the JS stack is measured rather than crashing. */
function withinDepth(value: unknown, limit: number): boolean {
  const pending: [unknown, number][] = [[value, 0]]

  while (pending.length > 0) {
    const [node, depth] = pending.pop() as [unknown, number]

    if (typeof node !== 'object' || node === null || node instanceof LosslessNumber) {
      continue
    }

    if (depth >= limit) {
      return false
    }

    for (const child of Object.values(node)) {
      pending.push([child, depth + 1])
    }
  }

  return true
}

function isPairList(value: unknown): value is [string, unknown][] {
  return Array.isArray(value)
    && value.length > 0
    && value.every((entry) => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string')
}

function bracketSegments(name: string): string[] {
  return name.split(/[[\]]+/).filter((segment) => segment !== '')
}

function lowered(names: ReadonlySet<string>): Set<string> {
  return new Set([...names].map((name) => name.toLowerCase()))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return isLosslessPlainObject(value)
}
