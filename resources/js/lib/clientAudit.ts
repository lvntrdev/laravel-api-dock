import { collectOperations } from '@/lib/operations'
import { resolvePointer, resolveSchema, resolveTarget } from '@/lib/schema'
import { validateAgainstSchema } from '@/lib/schemaValidation'
import type {
  MediaTypeObject,
  OpenApiDocument,
  OperationEntry,
  ParameterObject,
  ReferenceObject,
  RequestBodyObject,
  ResponseObject,
  SchemaObject,
} from '@/types/openapi'

export type AuditSeverity = 'error' | 'warning'

export type ClientAuditCode =
  | 'unresolved_reference'
  | 'duplicate_operation_id'
  | 'duplicate_tool_name'
  | 'invalid_changelog_date'
  | 'example_request_invalid'
  | 'example_response_invalid'
  | 'missing_summary'
  | 'missing_ai_hint'
  | 'missing_ai_examples'
  | 'missing_response_schema'

export interface ClientAuditIssue {
  severity: AuditSeverity
  code: ClientAuditCode
  operation: OperationEntry
  detail?: string
}

export interface ClientAuditReport {
  totalOperations: number
  withSummaryCount: number
  withResponseSchemaCount: number
  withAiHintCount: number
  withAiExamplesCount: number
  errorCount: number
  warningCount: number
  issues: ClientAuditIssue[]
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/**
 * Evaluates live contract & AI documentation health directly in the browser so
 * developers see coverage metrics and actionable issues without running CLI commands.
 */
export function auditDocumentClient(document: OpenApiDocument): ClientAuditReport {
  const operations = collectOperations(document)
  const issues: ClientAuditIssue[] = []
  const seenOperationIds = new Map<string, string>()
  const seenToolNames = new Map<string, string>()

  let withSummaryCount = 0
  let withResponseSchemaCount = 0
  let withAiHintCount = 0
  let withAiExamplesCount = 0

  for (const entry of operations) {
    const op = entry.operation

    // 1. Broken $ref pointers
    for (const broken of findBrokenRefs(document, [entry.parameters, op])) {
      issues.push({
        severity: 'error',
        code: 'unresolved_reference',
        operation: entry,
        detail: broken,
      })
    }

    // 2. Duplicate operationId
    if (typeof op.operationId === 'string' && op.operationId.trim() !== '') {
      const id = op.operationId.trim()
      if (seenOperationIds.has(id)) {
        issues.push({
          severity: 'error',
          code: 'duplicate_operation_id',
          operation: entry,
          detail: id,
        })
      } else {
        seenOperationIds.set(id, `${entry.method.toUpperCase()} ${entry.path}`)
      }
    }

    // 2b. Duplicate explicit MCP tool name (`x-ai-tool.name`)
    const aiTool = op['x-ai-tool']
    if (aiTool && aiTool.enabled !== false && typeof aiTool.name === 'string' && aiTool.name.trim() !== '') {
      const toolName = aiTool.name.trim()
      if (seenToolNames.has(toolName)) {
        issues.push({
          severity: 'error',
          code: 'duplicate_tool_name',
          operation: entry,
          detail: toolName,
        })
      } else {
        seenToolNames.set(toolName, `${entry.method.toUpperCase()} ${entry.path}`)
      }
    }

    // 3. Changelog dates
    for (const change of op['x-api-dock-changelog'] ?? []) {
      if (!isValidCalendarDate(change.date)) {
        issues.push({
          severity: 'error',
          code: 'invalid_changelog_date',
          operation: entry,
          detail: change.date,
        })
      }
    }

    // 4. Completeness metrics & warnings
    const hasSummary = Boolean(op.summary?.trim() || op.description?.trim())
    if (hasSummary) {
      withSummaryCount++
    } else {
      issues.push({ severity: 'warning', code: 'missing_summary', operation: entry })
    }

    const hasHint = Boolean(op['x-ai-hint']?.trim())
    if (hasHint) {
      withAiHintCount++
    } else {
      issues.push({ severity: 'warning', code: 'missing_ai_hint', operation: entry })
    }

    const examples = op['x-ai-examples'] ?? []
    if (examples.length > 0) {
      withAiExamplesCount++
    } else {
      issues.push({ severity: 'warning', code: 'missing_ai_examples', operation: entry })
    }

    const responseSchemas = extractResponseSchemas(document, entry)
    const isBodylessSuccess = ['head', 'options'].includes(entry.method)
      || Boolean(op.responses?.['204'] || op.responses?.['202'])
    const has2xxSchema = isBodylessSuccess
      || Object.keys(responseSchemas).some((code) => code.startsWith('2') || code.toUpperCase() === '2XX')

    if (has2xxSchema) {
      withResponseSchemaCount++
    } else {
      issues.push({ severity: 'warning', code: 'missing_response_schema', operation: entry })
    }

    // 5. AiExample schema drift check (mirrors PHP ContractAuditor parameter + body splitting)
    const reqBody = resolveTarget<RequestBodyObject>(document, op.requestBody)
    const reqSchema = pickJsonSchema(reqBody?.content)
    const reqRequired = reqBody?.required === true
    const paramSchemas = extractParameterSchemas(document, entry)
    const allResSchemas = Object.values(responseSchemas)

    for (const example of examples) {
      if (!isEmptyPayload(example.request) && !isExampleRequestValid(
        document,
        example.request,
        reqSchema,
        reqRequired,
        paramSchemas,
      )) {
        issues.push({
          severity: 'error',
          code: 'example_request_invalid',
          operation: entry,
          detail: example.name,
        })
      }

      if (allResSchemas.length > 0 && !isEmptyPayload(example.response)) {
        const matchesAny = allResSchemas.some(
          (schema) => validateAgainstSchema(example.response, schema, document, 'response').length === 0,
        )

        if (!matchesAny) {
          issues.push({
            severity: 'error',
            code: 'example_response_invalid',
            operation: entry,
            detail: example.name,
          })
        }
      }
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length
  const warningCount = issues.filter((i) => i.severity === 'warning').length

  return {
    totalOperations: operations.length,
    withSummaryCount,
    withResponseSchemaCount,
    withAiHintCount,
    withAiExamplesCount,
    errorCount,
    warningCount,
    issues,
  }
}

function findBrokenRefs(document: OpenApiDocument, roots: unknown[]): string[] {
  const broken = new Set<string>()
  const seen = new Set<unknown>()

  const walk = (node: unknown): void => {
    if (typeof node !== 'object' || node === null || seen.has(node)) {
      return
    }

    seen.add(node)

    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }

    const record = node as Record<string, unknown>
    if (typeof record.$ref === 'string') {
      if (!record.$ref.startsWith('#/components/') || !resolvePointer(document, record.$ref)) {
        broken.add(record.$ref)
      }
    }

    for (const [key, child] of Object.entries(record)) {
      if (key !== '$ref') {
        walk(child)
      }
    }
  }

  roots.forEach(walk)
  return [...broken]
}

function extractResponseSchemas(document: OpenApiDocument, entry: OperationEntry) {
  const map: Record<string, SchemaObject | ReferenceObject> = {}

  for (const [status, candidate] of Object.entries(entry.operation.responses ?? {})) {
    const res = resolveTarget<ResponseObject>(document, candidate)
    const schema = pickJsonSchema(res?.content)

    if (schema) {
      map[status] = schema
    }
  }

  return map
}

function pickJsonSchema(
  content?: Record<string, MediaTypeObject>,
): SchemaObject | ReferenceObject | undefined {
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

function extractParameterSchemas(
  document: OpenApiDocument,
  entry: OperationEntry,
): Map<string, SchemaObject | ReferenceObject> {
  const byName = new Map<string, SchemaObject | ReferenceObject>()

  for (const candidate of entry.parameters) {
    const param = resolveTarget<ParameterObject>(document, candidate)
    if (param?.name && param.schema) {
      byName.set(param.name, param.schema)
    }
  }

  return byName
}

function isExampleRequestValid(
  document: OpenApiDocument,
  request: unknown,
  reqSchema: SchemaObject | ReferenceObject | undefined,
  reqRequired: boolean,
  paramSchemas: Map<string, SchemaObject | ReferenceObject>,
): boolean {
  if (reqSchema) {
    if (validateAgainstSchema(request, reqSchema, document, 'request').length === 0) {
      return true
    }

    if (isPlainRecord(request) && paramSchemas.size > 0) {
      const resolvedBody = resolveSchema(reqSchema, document)
      const bodyProps = resolvedBody?.properties ?? {}
      const remainingBody: Record<string, unknown> = {}
      let extractedAny = false

      for (const [key, val] of Object.entries(request)) {
        const paramSchema = paramSchemas.get(key)
        if (!Object.hasOwn(bodyProps, key) && paramSchema) {
          extractedAny = true
          const coerced = coerceWireScalar(document, val, paramSchema)
          if (validateAgainstSchema(coerced, paramSchema, document, 'request').length > 0) {
            return false
          }
          continue
        }

        remainingBody[key] = val
      }

      if (extractedAny) {
        if (Object.keys(remainingBody).length === 0 && !reqRequired) {
          return true
        }

        return validateAgainstSchema(remainingBody, reqSchema, document, 'request').length === 0
      }
    }

    return false
  }

  if (isPlainRecord(request) && paramSchemas.size > 0) {
    for (const [key, val] of Object.entries(request)) {
      const paramSchema = paramSchemas.get(key)
      if (!paramSchema) {
        continue
      }

      const coerced = coerceWireScalar(document, val, paramSchema)
      if (validateAgainstSchema(coerced, paramSchema, document, 'request').length > 0) {
        return false
      }
    }
  }

  return true
}

function coerceWireScalar(
  document: OpenApiDocument,
  value: unknown,
  rawSchema: SchemaObject | ReferenceObject,
): unknown {
  if (typeof value !== 'string') {
    return value
  }

  const resolved = resolveSchema(rawSchema, document)
  const rawType = resolved?.type
  const types = Array.isArray(rawType) ? rawType : rawType ? [rawType] : []

  if (types.includes('string')) {
    return value
  }

  if (types.includes('integer') && /^-?\d+$/.test(value)) {
    return Number.parseInt(value, 10)
  }

  if (types.includes('number') && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value)
  }

  if (types.includes('boolean') && ['true', 'false', '1', '0'].includes(value.toLowerCase())) {
    return ['true', '1'].includes(value.toLowerCase())
  }

  return value
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEmptyPayload(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true
  }

  if (Array.isArray(value)) {
    return value.length === 0
  }

  if (isPlainRecord(value)) {
    return Object.keys(value).length === 0
  }

  return false
}

function isValidCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false
  }

  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))

  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}
