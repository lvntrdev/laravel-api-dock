import { LosslessNumber, stringifyFormJson } from '@/lib/losslessJson'
import type { TryItProfile } from '@/lib/tryIt'

export interface SampleFile {
  name: string
  filename: string
}

export interface SampleState {
  method: string
  baseUrl: string
  path: string
  query: Readonly<Record<string, string>>
  headers: Readonly<Record<string, string>>
  body?: unknown
  profile?: TryItProfile
  bodyType?: 'json' | 'multipart' | 'raw'
  /** The parsed text fields of a multipart body. */
  formFields?: unknown
  files?: readonly SampleFile[]
}

export type CurlState = SampleState

const PHP_INDENT = '    '
const JS_INDENT = '  '
// Methods the Laravel Http facade exposes as a direct call that carries a request body.
const LARAVEL_BODY_METHODS = new Set(['post', 'put', 'patch', 'delete'])
const LARAVEL_METHODS = new Set(['get', 'head', 'post', 'put', 'patch', 'delete'])

/** A piece of PHP source emitted verbatim by `phpLiteral`. */
class PhpRaw {
  constructor(readonly code: string) {}
}

export function buildCurlSample(state: SampleState): string {
  const url = appendQuery(joinUrl(state.baseUrl, state.path), state.query)
  const multipart = isMultipart(state)
  const headers = { ...state.headers }

  if (state.profile) {
    const headerName =
      state.profile.scheme === 'header'
        ? state.profile.credential_header || 'Authorization'
        : 'Authorization'
    const prefix = state.profile.scheme === 'bearer'
      ? 'Bearer '
      : state.profile.scheme === 'basic'
        ? 'Basic '
        : ''
    headers[headerName] = `${prefix}${state.profile.credential_hint}`
  }

  if (multipart) {
    // curl derives the boundary itself; a stale Content-Type would break it.
    dropHeader(headers, 'content-type')
  } else if (state.body !== undefined && !hasHeader(headers, 'content-type')) {
    headers['Content-Type'] = 'application/json'
  }

  const parts = [`curl --request ${state.method.toUpperCase()}`, shellQuote(url)]

  for (const [name, value] of Object.entries(headers)) {
    parts.push(`--header ${shellQuote(`${name}: ${value}`)}`)
  }

  if (multipart) {
    // `--form-string`: with `--form` a value starting with `@` or `<` uploads a local file.
    for (const [name, value] of flattenFormFields(state.formFields)) {
      parts.push(`--form-string ${shellQuote(`${name}=${value}`)}`)
    }

    // Quoted inside the form expression, so a `,` or `;` in the name stays part of it.
    for (const file of state.files ?? []) {
      parts.push(`--form ${shellQuote(`${file.name}=@${curlFormQuote(file.filename)}`)}`)
    }
  } else if (isRawBody(state)) {
    parts.push(`--data-raw ${shellQuote(String(state.body))}`)
  } else if (state.body !== undefined) {
    parts.push(`--data-raw ${shellQuote(stringifyFormJson(state.body, null))}`)
  }

  return parts.join(' \\\n  ')
}

export function buildLaravelSample(state: SampleState): string {
  const method = state.method.toLowerCase()
  const url = sampleUrl(state)
  const multipart = isMultipart(state)
  const headers = { ...state.headers }
  const calls: string[] = []
  const profile = state.profile

  if (multipart) {
    dropHeader(headers, 'content-type')
  }

  const hasBody = !multipart && state.body !== undefined
  const rawBody = isRawBody(state)
  // The Http helpers type their payload as an array, so an object that would encode as a list goes raw.
  const structured = hasBody && !rawBody && isStructured(state.body) && !encodesAsList(state.body)
    && LARAVEL_BODY_METHODS.has(method)
  let rawType = 'application/json'

  if (hasBody && !structured) {
    rawType = takeHeader(headers, 'content-type') ?? rawType
  }

  if (profile && (profile.scheme === 'header')) {
    headers[profile.credential_header || 'Authorization'] = profile.credential_hint
  }

  if (Object.keys(headers).length > 0) {
    calls.push(`withHeaders(${phpLiteral(headers, calls.length === 0 ? 0 : 1)})`)
  }

  if (profile?.scheme === 'bearer') {
    calls.push(`withToken(${phpString(profile.credential_hint)})`)
  } else if (profile?.scheme === 'basic') {
    calls.push(`withBasicAuth(${phpString(profile.credential_hint)}, '')`)
  }

  const level = calls.length === 0 ? 0 : 1

  if (multipart) {
    calls.push('asMultipart()')

    for (const file of state.files ?? []) {
      calls.push(
        `attach(${phpString(file.name)}, file_get_contents(${phpString(file.filename)}), ${phpString(file.filename)})`,
      )
    }

    const fields = flattenFormFields(state.formFields)
    // PendingRequest::delete() drops `bodyFormat` when `$data` is empty, stranding
    // `pendingFiles`; `get`/`head` treat their second argument as a query string.
    const verb = LARAVEL_BODY_METHODS.has(method) && !(method === 'delete' && fields.length === 0)
      ? method
      : null

    calls.push(
      verb
        ? `${verb}(${phpString(url)}${fields.length > 0 ? `, ${phpLiteral(Object.fromEntries(fields), 1)}` : ''})`
        : `send(${phpString(state.method.toUpperCase())}, ${phpString(url)}, ['multipart' => ${phpLiteral(fields.map(([name, contents]) => ({ name, contents })), 1)}])`,
    )
  } else if (structured) {
    calls.push(`${method}(${phpString(url)}, ${phpLiteral(state.body, level === 0 ? 0 : 1)})`)
  } else if (hasBody) {
    const serialized = rawBody ? String(state.body) : stringifyFormJson(state.body, null)
    calls.push(`withBody(${phpString(serialized)}, ${phpString(rawType)})`)
    calls.push(`send(${phpString(state.method.toUpperCase())}, ${phpString(url)})`)
  } else if (LARAVEL_METHODS.has(method)) {
    calls.push(`${method}(${phpString(url)})`)
  } else {
    calls.push(`send(${phpString(state.method.toUpperCase())}, ${phpString(url)})`)
  }

  return `$response = Http::${calls.join(`\n${PHP_INDENT}->`)};`
}

export function buildGuzzleSample(state: SampleState): string {
  const url = sampleUrl(state)
  const multipart = isMultipart(state)
  const headers = { ...state.headers }
  const options: Record<string, unknown> = {}

  if (state.profile) {
    const headerName =
      state.profile.scheme === 'header'
        ? state.profile.credential_header || 'Authorization'
        : 'Authorization'
    const prefix = state.profile.scheme === 'bearer'
      ? 'Bearer '
      : state.profile.scheme === 'basic'
        ? 'Basic '
        : ''
    headers[headerName] = `${prefix}${state.profile.credential_hint}`
  }

  if (multipart) {
    dropHeader(headers, 'content-type')
  }

  const hasBody = !multipart && state.body !== undefined
  const rawBody = isRawBody(state)
  const structured = hasBody && !rawBody && isStructured(state.body)

  if (hasBody && !structured && !hasHeader(headers, 'content-type')) {
    headers['Content-Type'] = 'application/json'
  }

  if (Object.keys(headers).length > 0) {
    options.headers = headers
  }

  if (multipart) {
    options.multipart = [
      ...flattenFormFields(state.formFields).map(([name, contents]) => ({ name, contents })),
      ...(state.files ?? []).map((file) => ({
        name: file.name,
        contents: new PhpRaw(`fopen(${phpString(file.filename)}, 'r')`),
        filename: file.filename,
      })),
    ]
  } else if (structured) {
    options.json = state.body
  } else if (hasBody) {
    options.body = rawBody ? String(state.body) : stringifyFormJson(state.body, null)
  }

  const args = [phpString(state.method.toUpperCase()), phpString(url)]

  if (Object.keys(options).length > 0) {
    args.push(phpLiteral(options, 0))
  }

  return `$response = (new \\GuzzleHttp\\Client())->request(${args.join(', ')});`
}

export function buildFetchSample(state: SampleState): string {
  const url = sampleUrl(state)
  const multipart = isMultipart(state)
  const headers = { ...state.headers }
  const lines: string[] = []

  if (state.profile) {
    const headerName =
      state.profile.scheme === 'header'
        ? state.profile.credential_header || 'Authorization'
        : 'Authorization'
    const prefix = state.profile.scheme === 'bearer'
      ? 'Bearer '
      : state.profile.scheme === 'basic'
        ? 'Basic '
        : ''
    headers[headerName] = `${prefix}${state.profile.credential_hint}`
  }

  if (multipart) {
    // The browser writes the multipart Content-Type together with its boundary.
    dropHeader(headers, 'content-type')
  } else if (state.body !== undefined && !hasHeader(headers, 'content-type')) {
    headers['Content-Type'] = 'application/json'
  }

  if (multipart) {
    lines.push('const form = new FormData()')

    for (const [name, value] of flattenFormFields(state.formFields)) {
      lines.push(`form.append(${jsString(name)}, ${jsString(value)})`)
    }

    for (const file of state.files ?? []) {
      lines.push(
        `form.append(${jsString(file.name)}, new Blob([/* contents of ${commentSafe(file.filename)} */]), ${jsString(file.filename)})`,
      )
    }

    lines.push('')
  }

  const init = [`${JS_INDENT}method: ${jsString(state.method.toUpperCase())},`]

  if (Object.keys(headers).length > 0) {
    init.push(`${JS_INDENT}headers: {`)

    for (const [name, value] of Object.entries(headers)) {
      init.push(`${JS_INDENT}${JS_INDENT}${jsString(name)}: ${jsString(value)},`)
    }

    init.push(`${JS_INDENT}},`)
  }

  if (multipart) {
    init.push(`${JS_INDENT}body: form,`)
  } else if (isRawBody(state)) {
    init.push(`${JS_INDENT}body: ${jsString(String(state.body))},`)
  } else if (state.body !== undefined) {
    const hasLossless = containsLosslessNumber(state.body)
    if (hasLossless) {
      init.push(`${JS_INDENT}body: ${jsString(stringifyFormJson(state.body, null))},`)
    } else {
      const json = stringifyFormJson(state.body, 2).split('\n').join(`\n${JS_INDENT}`)
      init.push(`${JS_INDENT}body: JSON.stringify(${json}),`)
    }
  }

  lines.push(`const response = await fetch(${jsString(url)}, {`, ...init, '})')

  return lines.join('\n')
}

/**
 * Flattens a parsed multipart field tree to the `name => value` pairs a form
 * actually carries: bracket notation for nesting, booleans as 1/0, nulls dropped.
 */
export function flattenFormFields(value: unknown): [string, string][] {
  const pairs: [string, string][] = []

  const walk = (node: unknown, name: string | null): void => {
    if (node === null || node === undefined) {
      return
    }

    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, name === null ? String(index) : `${name}[${index}]`))

      return
    }

    if (node instanceof LosslessNumber) {
      if (name !== null) {
        pairs.push([name, node.raw])
      }

      return
    }

    if (typeof node === 'object') {
      for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
        walk(item, name === null ? key : `${name}[${key}]`)
      }

      return
    }

    if (name === null) {
      return
    }

    pairs.push([name, typeof node === 'boolean' ? (node ? '1' : '0') : String(node)])
  }

  walk(value, null)

  return pairs
}

/**
 * PHP short-array source for a JSON-like value; `indent` is the nesting level of the opening line.
 * A nested object that PHP would encode as a list (`{}`, `{"0": …}`) is cast with `(object)`; a root
 * one stays an array, because the Http and Pest JSON helpers type their payload as one.
 */
export function phpLiteral(
  value: unknown,
  indent = 0,
  nested = false,
  constantExpression = false,
): string {
  if (value instanceof PhpRaw) {
    return value.code
  }

  if (value instanceof LosslessNumber) {
    return /^-?\d+$/.test(value.raw) ? value.raw : phpString(value.raw)
  }

  if (value === null || value === undefined) {
    return 'null'
  }

  if (typeof value === 'boolean') {
    return value ? 'true' : 'false'
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'null'
  }

  if (typeof value === 'string') {
    return phpString(value)
  }

  const inner = PHP_INDENT.repeat(indent + 1)
  const outer = PHP_INDENT.repeat(indent)

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '[]'
    }

    const items = value.map(
      (item) => `${inner}${phpLiteral(item, indent + 1, true, constantExpression)},`,
    )

    return `[\n${items.join('\n')}\n${outer}]`
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    const cast = nested && !constantExpression && encodesAsList(value) ? '(object) ' : ''

    if (entries.length === 0) {
      return `${cast}[]`
    }

    const items = entries.map(
      ([key, item]) =>
        `${inner}${phpString(key)} => ${phpLiteral(item, indent + 1, true, constantExpression)},`,
    )

    return `${cast}[\n${items.join('\n')}\n${outer}]`
  }

  return 'null'
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

/** A curl `-F` filename in double quotes, backslash and double quote escaped as curl reads them. */
function curlFormQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function phpString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function jsString(value: string): string {
  return `'${value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')}'`
}

function commentSafe(value: string): string {
  return value.replace(/\*\//g, '* /')
}

function isMultipart(state: SampleState): boolean {
  return state.bodyType === 'multipart'
}

function isRawBody(state: SampleState): boolean {
  return state.bodyType === 'raw' && state.body !== undefined
}

function isStructured(body: unknown): boolean {
  return typeof body === 'object' && body !== null && !(body instanceof LosslessNumber)
}

/** True for an object whose PHP array is a list: no keys at all, or exactly `0..n-1`. */
export function encodesAsList(value: unknown): boolean {
  return isStructured(value) && !Array.isArray(value)
    && Object.keys(value as object).every((key, index) => key === String(index))
}

function containsLosslessNumber(value: unknown): boolean {
  if (value instanceof LosslessNumber) {
    return true
  }

  if (Array.isArray(value)) {
    return value.some((item) => containsLosslessNumber(item))
  }

  if (typeof value === 'object' && value !== null) {
    return Object.values(value).some((item) => containsLosslessNumber(item))
  }

  return false
}

function sampleUrl(state: SampleState): string {
  return appendQuery(joinUrl(state.baseUrl, state.path), state.query)
}

function joinUrl(baseUrl: string, path: string): string {
  if (baseUrl === '') {
    return path
  }

  return `${baseUrl.replace(/\/$/, '')}/${path.replace(/^\//, '')}`
}

function appendQuery(url: string, query: Readonly<Record<string, string>>): string {
  const search = new URLSearchParams(query).toString()

  if (search === '') {
    return url
  }

  return `${url}${url.includes('?') ? '&' : '?'}${search}`
}

function hasHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
  return Object.keys(headers).some((header) => header.toLowerCase() === name)
}

function dropHeader(headers: Record<string, string>, name: string): void {
  for (const header of Object.keys(headers)) {
    if (header.toLowerCase() === name) {
      delete headers[header]
    }
  }
}

function takeHeader(headers: Record<string, string>, name: string): string | undefined {
  const found = Object.keys(headers).find((header) => header.toLowerCase() === name)

  if (found === undefined) {
    return undefined
  }

  const value = headers[found]
  delete headers[found]

  return value
}
