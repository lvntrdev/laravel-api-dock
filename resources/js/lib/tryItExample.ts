import { resolveSchema, resolveTarget } from '@/lib/schema'
import { operationParameters } from '@/lib/tryIt'
import type { TryItOperationInputs } from '@/lib/tryItSession'
import type {
  MediaTypeObject,
  OpenApiDocument,
  OperationEntry,
  RequestBodyObject,
} from '@/types/openapi'

const BODYLESS_METHODS = new Set(['GET', 'HEAD'])

/**
 * Splits an `x-ai-examples[*].request` payload into Try-It parameter values
 * (`<in>:<name>`) and editor JSON text so clicking "Load in Try it" populates
 * path/query inputs and the request body in one step.
 */
export function buildExampleTryItInputs(
  document: OpenApiDocument,
  operation: OperationEntry,
  exampleRequest: unknown,
): TryItOperationInputs {
  const declaredParameters = operationParameters(document, operation)
  const parameters: Record<string, string> = Object.fromEntries(
    declaredParameters.map((param) => [`${param.in}:${param.name}`, param.value]),
  )

  const bodyless = BODYLESS_METHODS.has(operation.method.toUpperCase())
  const requestBody = resolveTarget<RequestBodyObject>(document, operation.operation.requestBody)
  const content = requestBody?.content ?? {}
  const hasDeclaredBody = !bodyless && Object.keys(content).length > 0

  if (exampleRequest === undefined || exampleRequest === null) {
    return { parameters, body: '' }
  }

  if (!isRecord(exampleRequest)) {
    if (bodyless) {
      return { parameters, body: '' }
    }

    const rawOnly = isRawBodyContent(content)
    const body = rawOnly && typeof exampleRequest === 'string'
      ? exampleRequest
      : (JSON.stringify(exampleRequest, null, 2) ?? '')

    return { parameters, body }
  }

  const byLocation = (location: string) =>
    new Map(
      declaredParameters
        .filter((param) => param.in === location)
        .map((param) => [param.name, param]),
    )

  const pathParams = byLocation('path')
  const queryParams = byLocation('query')
  const headerParams = byLocation('header')

  if (!hasDeclaredBody) {
    for (const [key, value] of Object.entries(exampleRequest)) {
      const target = pathParams.get(key) ?? queryParams.get(key) ?? headerParams.get(key)

      if (target) {
        parameters[`${target.in}:${target.name}`] = stringifyParameterValue(value)
      }
    }

    return { parameters, body: '' }
  }

  const media = pickBodyMedia(content)
  const bodySchema = resolveSchema(media?.schema, document)
  const bodyProperties = bodySchema?.properties ?? {}
  const hasKnownBodyProps = Object.keys(bodyProperties).length > 0
  const remainingBody: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(exampleRequest)) {
    const isBodyProperty = Object.hasOwn(bodyProperties, key)

    if (pathParams.has(key)) {
      parameters[`path:${key}`] = stringifyParameterValue(value)

      if (!isBodyProperty) {
        continue
      }
    } else if (!isBodyProperty && hasKnownBodyProps) {
      const param = queryParams.get(key) ?? headerParams.get(key)

      if (param) {
        parameters[`${param.in}:${param.name}`] = stringifyParameterValue(value)
        continue
      }
    }

    remainingBody[key] = value
  }

  if (Object.keys(remainingBody).length === 0) {
    return {
      parameters,
      body: requestBody?.required === true ? '{}' : '',
    }
  }

  return {
    parameters,
    body: JSON.stringify(remainingBody, null, 2) ?? '{}',
  }
}

function stringifyParameterValue(value: unknown): string {
  if (value === null || value === undefined) {
    return ''
  }

  if (typeof value === 'string') {
    return value
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }

  return JSON.stringify(value) ?? ''
}

function pickBodyMedia(content: Record<string, MediaTypeObject>): MediaTypeObject | undefined {
  const keys = Object.keys(content)
  const jsonKey = keys.find((key) => baseMediaType(key) === 'application/json')
    ?? keys.find((key) => baseMediaType(key).endsWith('+json'))
  const multipartKey = keys.find((key) => baseMediaType(key) === 'multipart/form-data')
  const chosen = jsonKey ?? multipartKey

  return chosen !== undefined ? content[chosen] : Object.values(content)[0]
}

function isRawBodyContent(content: Record<string, MediaTypeObject>): boolean {
  const keys = Object.keys(content)

  if (keys.length === 0) {
    return false
  }

  return !keys.some((key) => {
    const base = baseMediaType(key)
    return base === 'application/json' || base.endsWith('+json') || base === 'multipart/form-data'
  })
}

function baseMediaType(mediaType: string): string {
  return mediaType.split(';')[0].trim().toLowerCase()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
