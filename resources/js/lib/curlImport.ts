import { parseFormJson, stringifyFormJson } from '@/lib/losslessJson'
import { resolveTarget } from '@/lib/schema'
import { isSecretKey } from '@/lib/tryItToken'
import type { OpenApiDocument, OperationEntry, ParameterObject } from '@/types/openapi'

export interface ParsedCurlImport {
  /** What curl would send, named or implied; absent only when `-X` names an unsupported method. */
  method?: string
  url: string
  parameters: Record<string, string>
  body?: string
}

const SUPPORTED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'])

const DATA_LONG_FLAGS = new Set([
  '--data',
  '--data-raw',
  '--data-binary',
  '--data-ascii',
  '--data-urlencode',
  '--json',
])

const VALUE_LONG_FLAGS = new Set([
  '--user',
  '--user-agent',
  '--referer',
  '--cookie',
  '--cookie-jar',
  '--output',
  '--output-dir',
  '--form',
  '--form-string',
  '--connect-timeout',
  '--max-time',
  '--max-redirs',
  '--max-filesize',
  '--cacert',
  '--cert',
  '--cert-type',
  '--key',
  '--key-type',
  '--pass',
  '--capath',
  '--crlfile',
  '--pinnedpubkey',
  '--proxy',
  '--proxy-user',
  '--proxy-header',
  '--proxy-cacert',
  '--proxy-cert',
  '--proxy-key',
  '--noproxy',
  '--socks4',
  '--socks4a',
  '--socks5',
  '--socks5-hostname',
  '--resolve',
  '--connect-to',
  '--interface',
  '--local-port',
  '--dns-servers',
  '--dns-interface',
  '--dns-ipv4-addr',
  '--dns-ipv6-addr',
  '--doh-url',
  '--dump-header',
  '--write-out',
  '--trace',
  '--trace-ascii',
  '--upload-file',
  '--config',
  '--netrc-file',
  '--unix-socket',
  '--abstract-unix-socket',
  '--retry',
  '--retry-delay',
  '--retry-max-time',
  '--limit-rate',
  '--speed-time',
  '--speed-limit',
  '--keepalive-time',
  '--expect100-timeout',
  '--happy-eyeballs-timeout-ms',
  '--proto',
  '--proto-default',
  '--proto-redir',
  '--ciphers',
  '--tls13-ciphers',
  '--curves',
  '--tls-max',
  '--tlsauthtype',
  '--tlsuser',
  '--tlspassword',
  '--aws-sigv4',
  '--oauth2-bearer',
  '--delegation',
  '--engine',
  '--etag-compare',
  '--etag-save',
  '--alt-svc',
  '--hsts',
  '--mail-from',
  '--mail-rcpt',
  '--mail-auth',
  '--range',
  '--request-target',
])

const VALUE_SHORT_FLAGS = new Set([
  'u', 'A', 'e', 'b', 'c', 'o', 'F', 'm', 'x', 'U', 'E', 'D', 'w', 'T', 'K', 'r', 'y', 'Y', 'z', 'C', 't', 'Q',
])

function pushHeaderLine(rawHeaders: Array<[string, string]>, headerLine: string): void {
  const colon = headerLine.indexOf(':')
  if (colon > 0) {
    rawHeaders.push([headerLine.slice(0, colon).trim(), headerLine.slice(colon + 1).trim()])
  }
}

function pushDataPayload(dataParts: string[], payload: string): void {
  if (!payload.startsWith('@')) {
    dataParts.push(payload)
  }
}

const FORBIDDEN_IMPORT_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-csrf-token',
  'x-xsrf-token',
  'host',
  'content-length',
])

/**
 * Parses a pasted `curl` command and maps its method, path segments, query
 * parameters, safe declared header parameters, and request body onto an
 * operation's Try-It inputs.
 *
 * Security boundary: `Authorization`, cookies, `-u` credentials, and secret
 * header parameters are never copied into form parameters.
 */
export function parseCurlForOperation(
  rawCommand: string,
  document: OpenApiDocument,
  operation: OperationEntry,
): ParsedCurlImport | null {
  const normalized = rawCommand
    .replace(/\\\r?\n/g, ' ')
    .trim()

  if (!normalized) {
    return null
  }

  const tokens = tokenizeShell(normalized)
  if (tokens.length === 0) {
    return null
  }

  let cursor = 0
  if (/^curl(?:\.exe)?$/i.test(tokens[0])) {
    cursor = 1
  }

  let explicitMethod: string | undefined
  let targetUrl = ''
  let forceQueryFromData = false
  let headOnly = false
  // Tracked apart from `dataParts`, which leaves out an `@file` payload: curl still sends a POST.
  let carriesData = false
  let carriesForm = false
  let uploadsFile = false
  const dataParts: string[] = []
  const rawHeaders: Array<[string, string]> = []
  const positionalCandidates: string[] = []

  while (cursor < tokens.length) {
    const token = tokens[cursor]

    if (token === '--') {
      cursor += 1
      while (cursor < tokens.length) {
        positionalCandidates.push(tokens[cursor])
        cursor += 1
      }
      break
    }

    if (token.startsWith('--')) {
      const eqIndex = token.indexOf('=')
      const flagName = eqIndex >= 0 ? token.slice(0, eqIndex) : token
      const inlineVal = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined

      if (flagName === '--request') {
        const val = inlineVal ?? tokens[cursor + 1]
        if (val !== undefined) {
          explicitMethod = val.toUpperCase()
          cursor += inlineVal !== undefined ? 1 : 2
          continue
        }
      } else if (flagName === '--header') {
        const headerLine = inlineVal ?? tokens[cursor + 1]
        if (headerLine !== undefined) {
          pushHeaderLine(rawHeaders, headerLine)
          cursor += inlineVal !== undefined ? 1 : 2
          continue
        }
      } else if (DATA_LONG_FLAGS.has(flagName)) {
        const payload = inlineVal ?? tokens[cursor + 1]
        if (payload !== undefined) {
          carriesData = true
          pushDataPayload(dataParts, payload)
          cursor += inlineVal !== undefined ? 1 : 2
          continue
        }
      } else if (flagName === '--url') {
        const val = inlineVal ?? tokens[cursor + 1]
        if (val) {
          targetUrl = val
          cursor += inlineVal !== undefined ? 1 : 2
          continue
        }
      } else if (flagName === '--get') {
        forceQueryFromData = true
        cursor += 1
        continue
      } else if (flagName === '--head') {
        headOnly = true
        cursor += 1
        continue
      } else if (VALUE_LONG_FLAGS.has(flagName)) {
        carriesForm ||= flagName === '--form' || flagName === '--form-string'
        uploadsFile ||= flagName === '--upload-file'
        cursor += inlineVal !== undefined ? 1 : 2
        continue
      } else {
        cursor += 1
        continue
      }
    }

    if (token.startsWith('-') && token.length > 1) {
      let j = 1
      let consumedNext = false

      while (j < token.length) {
        const ch = token[j]
        const rest = token.slice(j + 1)

        if (ch === 'G') {
          forceQueryFromData = true
          j += 1
          continue
        }

        if (ch === 'I') {
          headOnly = true
          j += 1
          continue
        }

        if (ch === 'X') {
          const val = rest !== '' ? rest : tokens[cursor + 1]
          if (val !== undefined) {
            explicitMethod = val.toUpperCase()
            if (rest === '') {
              consumedNext = true
            }
          }
          break
        }

        if (ch === 'H') {
          const val = rest !== '' ? rest : tokens[cursor + 1]
          if (val !== undefined) {
            pushHeaderLine(rawHeaders, val)
            if (rest === '') {
              consumedNext = true
            }
          }
          break
        }

        if (ch === 'd') {
          const val = rest !== '' ? rest : tokens[cursor + 1]
          if (val !== undefined) {
            carriesData = true
            pushDataPayload(dataParts, val)
            if (rest === '') {
              consumedNext = true
            }
          }
          break
        }

        if (VALUE_SHORT_FLAGS.has(ch)) {
          carriesForm ||= ch === 'F'
          uploadsFile ||= ch === 'T'
          if (rest === '' && cursor + 1 < tokens.length) {
            consumedNext = true
          }
          break
        }

        j += 1
      }

      cursor += consumedNext ? 2 : 1
      continue
    }

    if (looksLikeUrlOrPath(token)) {
      positionalCandidates.push(token)
    }

    cursor += 1
  }

  if (!targetUrl && positionalCandidates.length > 0) {
    targetUrl = positionalCandidates.find((item) => /^https?:\/\//i.test(item))
      ?? positionalCandidates.find((item) => /^[A-Za-z0-9.-]+(?::\d+)?\/.+/.test(item))
      ?? positionalCandidates[0]
      ?? ''
  }

  if (!targetUrl) {
    return null
  }

  const parsedUrl = parseUrlLenient(targetUrl)
  if (!parsedUrl) {
    return null
  }

  const resolvedParams = (operation.parameters ?? [])
    .map((candidate) => resolveTarget<ParameterObject>(document, candidate))
    .filter((param): param is ParameterObject => Boolean(param?.name && param?.in))

  const parameters: Record<string, string> = {}

  // 1. Extract path parameters by matching pathname against the operation path template.
  const extractedPathParams = matchPathParameters(document, operation.path, parsedUrl.pathname)
  for (const [name, val] of Object.entries(extractedPathParams)) {
    parameters[`path:${name}`] = val
  }

  // 2. Extract query parameters from URL search string (and `-G -d key=val`).
  for (const [key, val] of parsedUrl.searchParams.entries()) {
    parameters[`query:${key}`] = val
  }

  if (forceQueryFromData && dataParts.length > 0) {
    const extra = new URLSearchParams(dataParts.join('&'))
    for (const [key, val] of extra.entries()) {
      parameters[`query:${key}`] = val
    }
  }

  // 3. Extract declared non-secret header parameters.
  const declaredHeaders = new Map<string, string>()
  for (const param of resolvedParams) {
    if (param.in === 'header' && !isSecretKey(param.name)) {
      declaredHeaders.set(param.name.toLowerCase(), param.name)
    }
  }

  for (const [rawName, rawVal] of rawHeaders) {
    const lower = rawName.toLowerCase()
    if (FORBIDDEN_IMPORT_HEADERS.has(lower) || isSecretKey(rawName)) {
      continue
    }

    const canonicalName = declaredHeaders.get(lower)
    if (canonicalName) {
      parameters[`header:${canonicalName}`] = rawVal
    }
  }

  // 4. Resolve method. Without `-X` it is the one curl implies, and that is GET unless something
  // is sent; `-G` turns `-d` data into a query, but not a form or an upload.
  let inferredMethod = explicitMethod
  if (!inferredMethod) {
    if (headOnly) {
      inferredMethod = 'HEAD'
    } else if (uploadsFile) {
      inferredMethod = 'PUT'
    } else if (carriesForm || (carriesData && !forceQueryFromData)) {
      inferredMethod = 'POST'
    } else {
      inferredMethod = 'GET'
    }
  }

  const method = SUPPORTED_METHODS.has(inferredMethod)
    ? inferredMethod
    : undefined

  // 5. Format body when present and not converted to query parameters by `-G`.
  let body: string | undefined
  if (dataParts.length > 0 && !forceQueryFromData) {
    const combined = dataParts.length === 1 ? dataParts[0] : dataParts.join('&')
    body = formatImportedBody(combined)
  }

  return {
    method,
    url: targetUrl,
    parameters,
    ...(body !== undefined ? { body } : {}),
  }
}

function formatImportedBody(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    return ''
  }

  try {
    const parsed: unknown = parseFormJson(trimmed)
    return stringifyFormJson(parsed, 2)
  } catch {
    return raw
  }
}

function matchPathParameters(
  document: OpenApiDocument,
  templatePath: string,
  actualPathname: string,
): Record<string, string> {
  const templateSegments = templatePath.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  if (templateSegments.length === 0) {
    return {}
  }

  const candidates = candidatePathStrips(document, actualPathname)

  for (const candidate of candidates) {
    const actualSegments = candidate.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
    if (actualSegments.length !== templateSegments.length) {
      continue
    }

    const extracted: Record<string, string> = {}
    let matches = true

    for (let i = 0; i < templateSegments.length; i++) {
      const tpl = templateSegments[i]
      const act = actualSegments[i]
      const paramMatch = tpl.match(/^\{([^/]+)\}$/)

      if (paramMatch) {
        try {
          extracted[paramMatch[1]] = decodeURIComponent(act)
        } catch {
          extracted[paramMatch[1]] = act
        }
      } else if (tpl !== act) {
        matches = false
        break
      }
    }

    if (matches) {
      return extracted
    }
  }

  return {}
}

function candidatePathStrips(document: OpenApiDocument, pathname: string): string[] {
  const normalized = `/${pathname.replace(/^\/+/, '')}`
  const results = [normalized]
  const prefixes = new Set<string>(['/api'])

  for (const server of document.servers ?? []) {
    try {
      const parsed = new URL(server.url, 'http://localhost')
      const prefix = parsed.pathname.replace(/\/+$/, '')
      if (prefix && prefix !== '/') {
        prefixes.add(prefix)
      }
    } catch {
      // Template server URL with `{var}`: strip leading scheme+host manually.
      const pathMatch = server.url.replace(/^[a-z]+:\/\/[^/]+/i, '').replace(/\/+$/, '')
      if (pathMatch && pathMatch.startsWith('/')) {
        prefixes.add(pathMatch)
      }
    }
  }

  for (const prefix of prefixes) {
    if (normalized.startsWith(`${prefix}/`)) {
      results.push(normalized.slice(prefix.length))
    }
  }

  return results
}

function parseUrlLenient(raw: string): URL | null {
  try {
    if (/^https?:\/\//i.test(raw)) {
      return new URL(raw)
    }

    if (raw.startsWith('/')) {
      return new URL(raw, 'http://localhost')
    }

    if (/^[A-Za-z0-9.-]+(?::\d+)?\//.test(raw)) {
      return new URL(`http://${raw}`)
    }

    return null
  } catch {
    return null
  }
}

function looksLikeUrlOrPath(token: string): boolean {
  return /^https?:\/\//i.test(token)
    || token.startsWith('/')
    || /^[A-Za-z0-9.-]+(?::\d+)?\/.+/.test(token)
}

/**
 * Tokenizes a POSIX-like shell command string (single quotes, double quotes,
 * `$'...'` ANSI-C escapes, and backslash escapes). Stops at an unquoted pipe or command
 * separator: the flags after it (`| cut -d,`) are another program's. A lone `&` inside a
 * token is kept, for a URL pasted without quotes.
 */
export function tokenizeShell(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inToken = false
  let i = 0

  while (i < input.length) {
    const ch = input[i]

    if (!inToken && /\s/.test(ch)) {
      i++
      continue
    }

    if (inToken && /\s/.test(ch)) {
      tokens.push(current)
      current = ''
      inToken = false
      i++
      continue
    }

    if (ch === '|' || ch === ';' || (ch === '&' && (!inToken || input[i + 1] === '&'))) {
      break
    }

    inToken = true

    if (ch === '$' && input[i + 1] === "'") {
      i += 2
      while (i < input.length && input[i] !== "'") {
        if (input[i] === '\\' && i + 1 < input.length) {
          const decoded = decodeAnsiCEscape(input, i + 1)
          current += decoded.char
          i = decoded.nextIndex
        } else {
          current += input[i]
          i++
        }
      }
      i++
      continue
    }

    if (ch === "'") {
      i++
      while (i < input.length && input[i] !== "'") {
        current += input[i]
        i++
      }
      i++
      continue
    }

    if (ch === '"') {
      i++
      while (i < input.length && input[i] !== '"') {
        if (input[i] === '\\' && i + 1 < input.length && ['"', '\\', '$', '`'].includes(input[i + 1])) {
          current += input[i + 1]
          i += 2
        } else {
          current += input[i]
          i++
        }
      }
      i++
      continue
    }

    if (ch === '\\' && i + 1 < input.length) {
      current += input[i + 1]
      i += 2
      continue
    }

    current += ch
    i++
  }

  if (inToken) {
    tokens.push(current)
  }

  return tokens
}

function decodeAnsiCEscape(input: string, index: number): { char: string; nextIndex: number } {
  const code = input[index]

  switch (code) {
    case 'a':
      return { char: '\x07', nextIndex: index + 1 }
    case 'b':
      return { char: '\b', nextIndex: index + 1 }
    case 'e':
    case 'E':
      return { char: '\x1B', nextIndex: index + 1 }
    case 'f':
      return { char: '\f', nextIndex: index + 1 }
    case 'n':
      return { char: '\n', nextIndex: index + 1 }
    case 'r':
      return { char: '\r', nextIndex: index + 1 }
    case 't':
      return { char: '\t', nextIndex: index + 1 }
    case 'v':
      return { char: '\v', nextIndex: index + 1 }
    case 'x': {
      const hex = input.slice(index + 1, index + 3).match(/^[0-9a-fA-F]{1,2}/)?.[0]
      if (hex) {
        return { char: String.fromCharCode(parseInt(hex, 16)), nextIndex: index + 1 + hex.length }
      }
      return { char: 'x', nextIndex: index + 1 }
    }
    case 'u': {
      const hex = input.slice(index + 1, index + 5).match(/^[0-9a-fA-F]{1,4}/)?.[0]
      if (hex) {
        return { char: String.fromCodePoint(parseInt(hex, 16)), nextIndex: index + 1 + hex.length }
      }
      return { char: 'u', nextIndex: index + 1 }
    }
    case 'U': {
      const hex = input.slice(index + 1, index + 9).match(/^[0-9a-fA-F]{1,8}/)?.[0]
      if (hex) {
        const cp = parseInt(hex, 16)
        return {
          char: cp <= 0x10FFFF ? String.fromCodePoint(cp) : '\uFFFD',
          nextIndex: index + 1 + hex.length,
        }
      }
      return { char: 'U', nextIndex: index + 1 }
    }
    default: {
      const oct = input.slice(index, index + 3).match(/^[0-7]{1,3}/)?.[0]
      if (oct) {
        return { char: String.fromCharCode(parseInt(oct, 8) & 0xFF), nextIndex: index + oct.length }
      }
      return { char: code, nextIndex: index + 1 }
    }
  }
}
