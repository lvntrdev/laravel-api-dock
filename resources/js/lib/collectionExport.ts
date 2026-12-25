import { flattenFormFields } from '@/lib/codeSamples'
import { collectOperations, groupOperations } from '@/lib/operations'
import { isReference, resolvePointer, resolveSchema, resolveTarget, sampleFromSchema } from '@/lib/schema'
import { fieldKind, isFileSchema } from '@/lib/schemaForm'
import { initialServerVariables, resolveServerPreview } from '@/lib/tryIt'
import type {
  MediaTypeObject,
  OpenApiDocument,
  OperationEntry,
  ParameterObject,
  RequestBodyObject,
  ResponseObject,
} from '@/types/openapi'

/**
 * Exports the loaded OpenAPI document as a Postman Collection v2.1.0 JSON
 * grouped by tag, with `{{baseUrl}}` and sample payloads pre-populated.
 */
export function buildPostmanCollection(
  document: OpenApiDocument,
  fallbackOrigin = '',
): Record<string, unknown> {
  const defaultServer = document.servers?.[0]
  const resolvedBaseUrl = defaultServer
    ? resolveServerPreview(defaultServer.url, initialServerVariables(defaultServer)).replace(/\/$/, '')
    : fallbackOrigin.replace(/\/$/, '')

  const folders = groupOperations(document).map((group) => ({
    name: group.tag,
    item: group.operations.map((entry) => buildPostmanItem(document, entry)),
  }))

  return {
    info: {
      name: document.info?.title || 'API Dock Collection',
      ...(document.info?.description ? { description: document.info.description } : {}),
      version: document.info?.version || '1.0.0',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    variable: [
      {
        key: 'baseUrl',
        value: resolvedBaseUrl || 'http://localhost/api',
        type: 'string',
      },
      {
        key: 'token',
        value: '',
        type: 'string',
      },
    ],
    auth: {
      type: 'bearer',
      bearer: [{ key: 'token', value: '{{token}}', type: 'string' }],
    },
    item: folders,
  }
}

function buildPostmanItem(document: OpenApiDocument, entry: OperationEntry): Record<string, unknown> {
  const parameters = entry.parameters
    .map((candidate) => resolveTarget<ParameterObject>(document, candidate))
    .filter((param): param is ParameterObject => !!param)

  const postmanPathSegments = entry.path
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .map((segment) => segment.replace(/^\{([^}]+)\}$/, ':$1'))

  const pathVars = parameters
    .filter((param) => param.in === 'path')
    .map((param) => ({
      key: param.name,
      value: scalarSample(document, param),
      ...(param.description ? { description: param.description } : {}),
    }))

  const queryParams = parameters
    .filter((param) => param.in === 'query')
    .map((param) => ({
      key: param.name,
      value: scalarSample(document, param),
      disabled: !param.required,
      ...(param.description ? { description: param.description } : {}),
    }))

  const headers: Array<Record<string, unknown>> = [
    { key: 'Accept', value: 'application/json', type: 'text' },
    ...parameters
      .filter((param) => param.in === 'header')
      .map((param) => ({
        key: param.name,
        value: scalarSample(document, param),
        disabled: !param.required,
        type: 'text',
      })),
  ]

  const requestBody = resolveTarget<RequestBodyObject>(document, entry.operation.requestBody)
  const contentMap = requestBody?.content ?? {}
  const jsonType = contentMap['application/json']?.schema
    ? 'application/json'
    : Object.keys(contentMap).find((k) => k.toLowerCase().includes('json'))
  const jsonSchema = jsonType === undefined ? undefined : contentMap[jsonType]?.schema
  const multipartSchema = Object.entries(contentMap).find(
    ([k]) => k.split(';')[0]?.trim().toLowerCase() === 'multipart/form-data',
  )?.[1]?.schema
  const urlencodedSchema = Object.entries(contentMap).find(
    ([k]) => k.split(';')[0]?.trim().toLowerCase() === 'application/x-www-form-urlencoded',
  )?.[1]?.schema

  let bodyBlock: Record<string, unknown> | undefined
  const sendsBody = !['GET', 'HEAD'].includes(entry.method.toUpperCase())

  if (sendsBody && jsonType && jsonSchema) {
    headers.push({ key: 'Content-Type', value: jsonType.includes('*') ? 'application/json' : jsonType, type: 'text' })
    const aiExample = entry.operation['x-ai-examples']?.[0]?.request
    const sample = aiExample !== undefined && aiExample !== null
      ? aiExample
      : sampleFromSchema(jsonSchema, document)

    bodyBlock = {
      mode: 'raw',
      raw: JSON.stringify(sample ?? {}, null, 2),
      options: { raw: { language: 'json' } },
    }
  } else if (sendsBody && multipartSchema) {
    const resolvedMultipart = resolveSchema(multipartSchema, document)
    const props = resolvedMultipart?.properties ?? {}
    const requiredSet = new Set(resolvedMultipart?.required ?? [])
    const aiExample = entry.operation['x-ai-examples']?.[0]?.request
    const sampleObj = (aiExample && typeof aiExample === 'object' && !Array.isArray(aiExample))
      ? (aiExample as Record<string, unknown>)
      : ((sampleFromSchema(multipartSchema, document) as Record<string, unknown> | null) ?? {})

    const formdata: Array<Record<string, unknown>> = []
    for (const [propName, propSchema] of Object.entries(props)) {
      if (isFileSchema(propSchema, document)) {
        const key = fieldKind(propSchema, document) === 'array' ? `${propName}[]` : propName
        formdata.push({
          key,
          type: 'file',
          src: [],
          disabled: !requiredSet.has(propName),
        })
      } else {
        const pairs = flattenFormFields({ [propName]: sampleObj[propName] ?? sampleFromSchema(propSchema, document) })
        for (const [flatKey, flatVal] of pairs) {
          formdata.push({
            key: flatKey,
            value: flatVal,
            type: 'text',
            disabled: !requiredSet.has(propName),
          })
        }
      }
    }

    bodyBlock = {
      mode: 'formdata',
      formdata,
    }
  } else if (sendsBody && urlencodedSchema) {
    headers.push({ key: 'Content-Type', value: 'application/x-www-form-urlencoded', type: 'text' })
    const sample = sampleFromSchema(urlencodedSchema, document)
    const pairs = flattenFormFields(sample ?? {})
    bodyBlock = {
      mode: 'urlencoded',
      urlencoded: pairs.map(([key, value]) => ({ key, value, type: 'text' })),
    }
  }

  const rawPath = postmanPathSegments.length > 0 ? `/${postmanPathSegments.join('/')}` : ''

  return {
    name: entry.operation.summary || `${entry.method.toUpperCase()} ${entry.path}`,
    request: {
      method: entry.method.toUpperCase(),
      header: headers,
      ...(bodyBlock ? { body: bodyBlock } : {}),
      url: {
        raw: `{{baseUrl}}${rawPath}`,
        host: ['{{baseUrl}}'],
        path: postmanPathSegments,
        ...(queryParams.length ? { query: queryParams } : {}),
        ...(pathVars.length ? { variable: pathVars } : {}),
      },
      ...(entry.operation.description ? { description: entry.operation.description } : {}),
    },
  }
}

function scalarSample(document: OpenApiDocument, parameter: ParameterObject): string {
  const sample = parameter.example ?? sampleFromSchema(parameter.schema, document)

  if (sample === null || sample === undefined) {
    return ''
  }

  return typeof sample === 'object' ? JSON.stringify(sample) : String(sample)
}

/**
 * Generates a complete `llms.txt` markdown catalogue in the browser matching
 * PHP's `LlmsTxtExporter`: deduplicated by first tag, deep `$ref` inlining,
 * authentication scopes, deprecation flags, examples, and changelogs.
 */
export function buildFullLlmsTxt(document: OpenApiDocument): string {
  const title = document.info?.title?.trim() || 'API'
  const version = document.info?.version?.trim()
  const lines: string[] = [
    `# ${title}${version ? ` (${version})` : ''}`,
  ]

  if (document.info?.description?.trim()) {
    lines.push('', document.info.description.trim())
  }

  const grouped = new Map<string, OperationEntry[]>()
  const untagged: OperationEntry[] = []

  for (const entry of collectOperations(document)) {
    const firstTag = entry.operation.tags?.find((tag) => tag.trim() !== '')
    if (!firstTag) {
      untagged.push(entry)
      continue
    }

    const bucket = grouped.get(firstTag) ?? []
    bucket.push(entry)
    grouped.set(firstTag, bucket)
  }

  for (const [tag, operations] of grouped.entries()) {
    appendLlmsGroup(lines, document, tag, operations)
  }

  if (untagged.length > 0) {
    appendLlmsGroup(lines, document, 'Untagged', untagged)
  }

  return `${lines.join('\n')}\n`
}

function appendLlmsGroup(
  lines: string[],
  document: OpenApiDocument,
  tag: string,
  operations: OperationEntry[],
): void {
  lines.push('', `## ${tag}`)

  for (const entry of operations) {
    const op = entry.operation
    lines.push('', `### ${entry.method.toUpperCase()} ${entry.path}`)

    if (op.summary?.trim()) {
      lines.push('', op.summary.trim())
    }

    if (op['x-ai-hint']?.trim()) {
      lines.push('', `**AI hint:** ${op['x-ai-hint'].trim()}`)
    }

    const pitfalls = (op['x-ai-pitfalls'] ?? [])
      .map((item) => item?.text?.trim())
      .filter((text): text is string => Boolean(text))

    if (pitfalls.length > 0) {
      lines.push('', '#### Pitfalls', '')
      pitfalls.forEach((text, index) => lines.push(`${index + 1}. ${text}`))
    }

    const features = op['x-api-dock-features']
    const auth = features?.auth?.trim() ?? ''
    const scopes = (features?.scopes ?? []).map((s) => s.trim()).filter(Boolean)

    if (auth) {
      const scopeSuffix = scopes.length > 0 ? ` (scopes: ${scopes.join(', ')})` : ''
      lines.push('', `**Authentication:** Required (${auth})${scopeSuffix}`)
    } else {
      lines.push('', '**Authentication:** Not required')
    }

    if (op.deprecated === true || features?.deprecated === true) {
      lines.push('**Deprecated:** Yes')
    }

    const params = entry.parameters
      .map((candidate) => resolveTarget<ParameterObject>(document, candidate))
      .filter((param): param is ParameterObject => Boolean(param?.name && param?.in))

    lines.push('', '#### Parameters', '')
    if (params.length === 0) {
      lines.push('No parameters.')
    } else {
      lines.push('| Name | In | Required | Type |', '| --- | --- | --- | --- |')
      for (const param of params) {
        const resolved = resolveSchema(param.schema, document)
        const typeLabel = formatParameterType(param.schema, resolved)
        const required = param.in === 'path' || param.required === true ? 'yes' : 'no'
        lines.push(
          `| ${escapeTableCell(param.name)} | ${escapeTableCell(param.in)} | ${required} | ${escapeTableCell(typeLabel)} |`,
        )
      }
    }

    const requestBody = resolveTarget<RequestBodyObject>(document, op.requestBody)
    const reqRawSchema = firstJsonSchema(requestBody?.content)
    const reqInlined = reqRawSchema ? inlineRefs(document, reqRawSchema) : undefined

    lines.push('', '#### Request Body', '')
    if (!reqInlined || !isNonEmptyRecord(reqInlined)) {
      lines.push('No documented JSON request body.')
    } else {
      lines.push('```json', JSON.stringify(reqInlined, null, 2), '```')
    }

    lines.push('', '#### Responses')
    const responses = Object.entries(op.responses ?? {})
    if (responses.length === 0) {
      lines.push('', 'No documented responses.')
    } else {
      for (const [status, candidate] of responses) {
        const response = resolveTarget<ResponseObject>(document, candidate)
        lines.push('', `##### ${status}`)
        if (response?.description?.trim()) {
          lines.push('', response.description.trim())
        }

        const resRawSchema = firstJsonSchema(response?.content)
        const resInlined = resRawSchema ? inlineRefs(document, resRawSchema) : undefined
        lines.push('')
        if (!resInlined || !isNonEmptyRecord(resInlined)) {
          lines.push('No documented JSON response body.')
        } else {
          lines.push('```json', JSON.stringify(resInlined, null, 2), '```')
        }
      }
    }

    const examples = (op['x-ai-examples'] ?? []).filter((ex) => Boolean(ex?.name?.trim()))
    if (examples.length > 0) {
      lines.push('', '#### Examples')
      for (const example of examples) {
        lines.push(
          '',
          `##### ${example.name.trim()}`,
          '',
          '**Request**',
          '',
          '```json',
          JSON.stringify(example.request ?? {}, null, 2),
          '```',
          '',
          '**Response**',
          '',
          '```json',
          JSON.stringify(example.response ?? {}, null, 2),
          '```',
        )
      }
    }

    const changelog = (op['x-api-dock-changelog'] ?? []).filter(
      (item) => Boolean(item?.date?.trim() && item?.summary?.trim()),
    )
    if (changelog.length > 0) {
      lines.push('', '#### Changelog', '')
      for (const item of changelog) {
        const breaking = item.breaking ? ' **Breaking**' : ''
        lines.push(`- ${item.date.trim()} — ${item.summary.trim()}${breaking}`)
      }
    }
  }
}

function firstJsonSchema(content?: Record<string, MediaTypeObject>): unknown {
  if (!content) {
    return undefined
  }

  if (content['application/json']?.schema) {
    return content['application/json'].schema
  }

  for (const [mediaType, media] of Object.entries(content)) {
    const base = mediaType.split(';')[0]?.trim().toLowerCase() ?? ''
    if (base.endsWith('+json') && media?.schema) {
      return media.schema
    }
  }

  return undefined
}

function inlineRefs(
  document: OpenApiDocument,
  node: unknown,
  visiting = new Set<string>(),
): unknown {
  if (typeof node !== 'object' || node === null) {
    return node
  }

  if (Array.isArray(node)) {
    return node.map((item) => inlineRefs(document, item, visiting))
  }

  if (isReference(node)) {
    const ref = node.$ref
    if (visiting.has(ref)) {
      return {}
    }

    const nextVisiting = new Set(visiting)
    nextVisiting.add(ref)
    const target = resolvePointer(document, ref)
    const resolvedTarget = target ? inlineRefs(document, target, nextVisiting) : {}
    const siblings = Object.fromEntries(
      Object.entries(node).filter(([key]) => key !== '$ref'),
    )

    if (Object.keys(siblings).length === 0) {
      return resolvedTarget
    }

    const inlinedSiblings = inlineRefs(document, siblings, nextVisiting)
    return isPlainRecord(resolvedTarget) && isPlainRecord(inlinedSiblings)
      ? { ...resolvedTarget, ...inlinedSiblings }
      : inlinedSiblings
  }

  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(node)) {
    out[key] = inlineRefs(document, val, visiting)
  }

  return out
}

function formatParameterType(
  raw: ParameterObject['schema'],
  resolved: ReturnType<typeof resolveSchema>,
): string {
  const type = resolved?.type
  if (typeof type === 'string') {
    return type
  }

  if (Array.isArray(type) && type.length > 0) {
    return type.join('|')
  }

  if (raw && isReference(raw)) {
    return raw.$ref.split('/').at(-1) || 'unknown'
  }

  return resolved?.properties ? 'object' : 'unknown'
}

function escapeTableCell(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyRecord(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && Object.keys(value).length > 0
}
