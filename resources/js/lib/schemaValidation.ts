import { LosslessNumber } from '@/lib/losslessJson'
import { isReference, resolvePointer, resolveSchema, resolveTarget, schemaAllowsNull } from '@/lib/schema'
import type {
  OpenApiDocument,
  OperationObject,
  ReferenceObject,
  ResponseObject,
  SchemaObject,
} from '@/types/openapi'

export type ValidationDirection = 'request' | 'response'

export interface SchemaIssue {
  path: string
  code: string
  expected?: string
  actual?: string
}

export const MAX_ISSUES = 50
const MAX_DEPTH = 64
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

// Light format checks only: anything not listed here passes, a false alarm costs more than a miss.
const FORMAT_CHECKS: Record<string, (value: string) => boolean> = {
  'date-time': (value) =>
    /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.test(value) &&
    isCalendarDate(value.slice(0, 10)),
  date: (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && isCalendarDate(value),
  email: (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
  uuid: (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value),
  uri: (value) => /^[A-Za-z][A-Za-z\d+.-]*:/.test(value) && canParseUrl(value),
}

interface Context {
  document: OpenApiDocument
  direction: ValidationDirection
  issues: SchemaIssue[]
  limit: number
}

/**
 * Validates a value against an OpenAPI schema and returns path-addressed issues.
 * Unsupported keywords pass on purpose; an unresolvable schema yields no issues.
 */
export function validateAgainstSchema(
  value: unknown,
  schema: SchemaObject | ReferenceObject | null | undefined,
  document: OpenApiDocument,
  direction: ValidationDirection,
): SchemaIssue[] {
  const context: Context = { document, direction, issues: [], limit: MAX_ISSUES }
  validate(value, schema ?? undefined, '', 0, context)

  return context.issues
}

/**
 * Picks the response schema for a status: exact code, then `NXX`, then `default`;
 * returns the `application/json` (or first `+json`) schema, else null.
 */
export function responseSchemaFor(
  document: OpenApiDocument,
  operation: OperationObject,
  status: number,
): SchemaObject | ReferenceObject | null {
  const responses = operation.responses ?? {}
  const rangeKey = `${Math.floor(status / 100)}XX`
  const key =
    [String(status), rangeKey, 'default'].find((candidate) => candidate in responses) ??
    Object.keys(responses).find((candidate) => candidate.toUpperCase() === rangeKey)

  if (key === undefined) {
    return null
  }

  const response = resolveResponse(responses[key], document)
  const content = response?.content ?? {}
  const mediaKeys = Object.keys(content)
  const mediaKey =
    mediaKeys.find((candidate) => baseMediaType(candidate) === 'application/json') ??
    mediaKeys.find((candidate) => baseMediaType(candidate).endsWith('+json'))

  return (mediaKey !== undefined && content[mediaKey]?.schema) || null
}

function validate(
  value: unknown,
  rawSchema: SchemaObject | ReferenceObject | undefined,
  path: string,
  depth: number,
  context: Context,
): void {
  if (depth > MAX_DEPTH || isFull(context) || value === undefined) {
    return
  }

  // A fresh `visited` per level: recursion follows the (finite) value, and depth bounds variants.
  const schema = resolveSchema(rawSchema, context.document)

  if (!schema) {
    return
  }

  const actual = jsonType(value)

  // OAS 3.0.3: `nullable` widens the TYPE only, so an `enum`/`const` without null still rejects it.
  // The composed members are widened the same way: null gets past their type, not their enum.
  if (value === null && schemaAllowsNullOrBranchAllowsNull(schema, context.document)) {
    const outerAllowsNull = schemaAllowsNull(schema)
    checkEnumAndConst(schema, value, path, context)
    checkNot(schema, value, path, depth, context)
    checkVariants(schema, value, path, depth, context, outerAllowsNull)
    checkConjuncts(rawSchema, value, path, depth, context, true)
    return
  }

  if (!checkType(schema, actual, path, context)) {
    return
  }

  checkEnumAndConst(schema, value, path, context)

  if (typeof value === 'number' || value instanceof LosslessNumber) {
    checkNumber(schema, Number(value), path, context, value instanceof LosslessNumber ? value.raw : undefined)
  } else if (typeof value === 'string') {
    checkString(schema, value, path, context)
  } else if (Array.isArray(value)) {
    checkArray(schema, value, path, depth, context)
  } else if (actual === 'object') {
    checkObject(schema, value as Record<string, unknown>, path, depth, context)
  }

  checkNot(schema, value, path, depth, context)
  checkVariants(schema, value, path, depth, context)
  checkConjuncts(rawSchema, value, path, depth, context)
}

function checkType(schema: SchemaObject, actual: string, path: string, context: Context): boolean {
  if (schema.type === undefined) {
    return true
  }

  const types = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter(
    (type): type is string => typeof type === 'string',
  )

  if (types.length === 0) {
    return true
  }

  const matches = types.some(
    (type) => type === actual || (type === 'number' && actual === 'integer'),
  )

  if (matches) {
    return true
  }

  const expected = schema.nullable === true && !types.includes('null') ? [...types, 'null'] : types
  push(context, { path, code: 'type', expected: expected.join(' | '), actual })

  return false
}

function checkEnumAndConst(schema: SchemaObject, value: unknown, path: string, context: Context): void {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const encoded = canonical(value)

    if (!schema.enum.some((candidate) => canonical(candidate) === encoded)) {
      push(context, {
        path,
        code: 'enum',
        expected: schema.enum.map((candidate) => canonical(candidate)).join(' | '),
        actual: canonical(value),
      })
    }
  }

  if ('const' in schema && canonical(schema.const) !== canonical(value)) {
    push(context, { path, code: 'const', expected: canonical(schema.const), actual: canonical(value) })
  }
}

function checkNumber(
  schema: SchemaObject,
  value: number,
  path: string,
  context: Context,
  rawDisplay?: string,
): void {
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf } = schema
  const actualLabel = rawDisplay ?? String(value)

  if (typeof minimum === 'number') {
    if (exclusiveMinimum === true ? value <= minimum : value < minimum) {
      push(context, {
        path,
        code: exclusiveMinimum === true ? 'exclusiveMinimum' : 'minimum',
        expected: String(minimum),
        actual: actualLabel,
      })
    }
  }

  if (typeof exclusiveMinimum === 'number' && value <= exclusiveMinimum) {
    push(context, { path, code: 'exclusiveMinimum', expected: String(exclusiveMinimum), actual: actualLabel })
  }

  if (typeof maximum === 'number') {
    if (exclusiveMaximum === true ? value >= maximum : value > maximum) {
      push(context, {
        path,
        code: exclusiveMaximum === true ? 'exclusiveMaximum' : 'maximum',
        expected: String(maximum),
        actual: actualLabel,
      })
    }
  }

  if (typeof exclusiveMaximum === 'number' && value >= exclusiveMaximum) {
    push(context, { path, code: 'exclusiveMaximum', expected: String(exclusiveMaximum), actual: actualLabel })
  }

  if (typeof multipleOf === 'number' && multipleOf > 0 && !isMultipleOf(value, multipleOf)) {
    push(context, { path, code: 'multipleOf', expected: String(multipleOf), actual: actualLabel })
  }
}

function checkString(schema: SchemaObject, value: string, path: string, context: Context): void {
  const { minLength, maxLength, pattern, format } = schema
  const length = [...value].length

  if (typeof minLength === 'number' && length < minLength) {
    push(context, { path, code: 'minLength', expected: String(minLength), actual: String(length) })
  }

  if (typeof maxLength === 'number' && length > maxLength) {
    push(context, { path, code: 'maxLength', expected: String(maxLength), actual: String(length) })
  }

  if (typeof pattern === 'string') {
    let regex: RegExp | undefined

    try {
      regex = new RegExp(pattern, 'u')
    } catch {
      try {
        regex = new RegExp(pattern)
      } catch {
        regex = undefined
      }
    }

    if (regex && !regex.test(value)) {
      push(context, { path, code: 'pattern', expected: pattern, actual: value })
    }
  }

  if (typeof format === 'string' && FORMAT_CHECKS[format] && !FORMAT_CHECKS[format](value)) {
    push(context, { path, code: 'format', expected: format, actual: value })
  }
}

function checkArray(
  schema: SchemaObject,
  value: unknown[],
  path: string,
  depth: number,
  context: Context,
): void {
  const { minItems, maxItems, uniqueItems } = schema

  if (typeof minItems === 'number' && value.length < minItems) {
    push(context, { path, code: 'minItems', expected: String(minItems), actual: String(value.length) })
  }

  if (typeof maxItems === 'number' && value.length > maxItems) {
    push(context, { path, code: 'maxItems', expected: String(maxItems), actual: String(value.length) })
  }

  if (uniqueItems === true) {
    const seen = new Set<string>()

    for (const [index, item] of value.entries()) {
      const encoded = canonical(item)

      if (seen.has(encoded)) {
        push(context, { path: `${path}[${index}]`, code: 'uniqueItems', actual: encoded })
        break
      }

      seen.add(encoded)
    }
  }

  const prefixItems = Array.isArray(schema.prefixItems)
    ? (schema.prefixItems as Array<SchemaObject | ReferenceObject>)
    : []

  if (prefixItems.length > 0) {
    for (let index = 0; index < Math.min(value.length, prefixItems.length); index++) {
      if (isFull(context)) {
        return
      }
      validate(value[index], prefixItems[index], `${path}[${index}]`, depth + 1, context)
    }

    const tailSchema = schema.items as SchemaObject | ReferenceObject | boolean | undefined
    if (tailSchema === false && value.length > prefixItems.length) {
      push(context, {
        path,
        code: 'maxItems',
        expected: String(prefixItems.length),
        actual: String(value.length),
      })
    } else if (tailSchema && typeof tailSchema === 'object') {
      for (let index = prefixItems.length; index < value.length; index++) {
        if (isFull(context)) {
          return
        }
        validate(value[index], tailSchema, `${path}[${index}]`, depth + 1, context)
      }
    }

    return
  }

  if (schema.items && typeof schema.items === 'object') {
    for (const [index, item] of value.entries()) {
      if (isFull(context)) {
        return
      }

      validate(item, schema.items, `${path}[${index}]`, depth + 1, context)
    }
  }
}

function checkObject(
  schema: SchemaObject,
  value: Record<string, unknown>,
  path: string,
  depth: number,
  context: Context,
): void {
  const properties = schema.properties ?? {}

  for (const name of schema.required ?? []) {
    if (Object.prototype.hasOwnProperty.call(value, name) || isSkippedForDirection(properties[name], context)) {
      continue
    }

    push(context, { path: childPath(path, name), code: 'required' })
  }

  for (const [name, item] of Object.entries(value)) {
    if (isFull(context)) {
      return
    }

    if (Object.prototype.hasOwnProperty.call(properties, name)) {
      validate(item, properties[name], childPath(path, name), depth + 1, context)
      continue
    }

    const additional = schema.additionalProperties

    if (additional === false) {
      push(context, { path: childPath(path, name), code: 'additional' })
    } else if (additional && typeof additional === 'object') {
      validate(item, additional, childPath(path, name), depth + 1, context)
    }
  }
}

function schemaAllowsNullOrBranchAllowsNull(schema: SchemaObject, document: OpenApiDocument): boolean {
  if (schemaAllowsNull(schema)) {
    return true
  }

  for (const keyword of ['anyOf', 'oneOf'] as const) {
    for (const branch of schema[keyword] ?? []) {
      const resolved = resolveSchema(branch, document)
      if (resolved && schemaAllowsNullOrBranchAllowsNull(resolved, document)) {
        return true
      }
    }
  }

  return false
}

function checkNot(
  schema: SchemaObject,
  value: unknown,
  path: string,
  depth: number,
  context: Context,
): void {
  const rawNot = schema.not
  if (rawNot === undefined || isFull(context)) {
    return
  }

  if (rawNot === true) {
    push(context, { path, code: 'variant', actual: jsonType(value) })
    return
  }

  if (rawNot === false || typeof rawNot !== 'object' || rawNot === null) {
    return
  }

  const probe: Context = { ...context, issues: [], limit: 1 }
  validate(value, rawNot as SchemaObject | ReferenceObject, path, depth + 1, probe)

  if (probe.issues.length === 0) {
    push(context, { path, code: 'variant', actual: jsonType(value) })
  }
}

function checkVariants(
  schema: SchemaObject,
  value: unknown,
  path: string,
  depth: number,
  context: Context,
  widenNull = false,
): void {
  for (const [keyword, branches] of [
    ['oneOf', schema.oneOf],
    ['anyOf', schema.anyOf],
  ] as const) {
    if (!Array.isArray(branches) || branches.length === 0 || isFull(context)) {
      continue
    }

    const requireExactSingleMatch = keyword === 'oneOf' && !widenNull
    let matchCount = 0

    for (const branch of branches) {
      const probe: Context = { ...context, issues: [], limit: 1 }
      validate(value, widenNull ? nullable(branch, context.document) : branch, path, depth + 1, probe)

      if (probe.issues.length === 0) {
        matchCount++
        if (!requireExactSingleMatch || matchCount > 1) {
          break
        }
      }
    }

    const valid = requireExactSingleMatch ? matchCount === 1 : matchCount >= 1

    if (!valid) {
      push(context, { path, code: 'variant', actual: jsonType(value) })
    }
  }
}

/**
 * The merged view is last-write-wins, so each `allOf` member is also checked on its own: every
 * one must hold. Object composition stays the merged pass's — a member alone does not know the
 * properties its siblings declare, so its own `required`/`additionalProperties` are left out.
 *
 * ponytail: shallow on purpose — only the member's keywords at THIS level (type, enum, bounds,
 * lengths, sizes). Descending into its properties/items/variants re-walks the subtree the merged
 * pass already walked, once per member per level, which is exponential on a recursive schema.
 * A constraint a member puts on a nested property is therefore checked only as merged.
 */
function checkConjuncts(
  rawSchema: SchemaObject | ReferenceObject | undefined,
  value: unknown,
  path: string,
  depth: number,
  context: Context,
  widenNull = false,
): void {
  for (const conjunct of conjunctsOf(rawSchema, context.document)) {
    if (isFull(context)) {
      return
    }

    const probe: Context = { ...context, issues: [] }
    const own: SchemaObject = {
      ...conjunct,
      required: undefined,
      additionalProperties: undefined,
      properties: undefined,
      items: undefined,
      prefixItems: undefined,
      not: undefined,
      oneOf: undefined,
      anyOf: undefined,
    }
    validate(value, widenNull ? { ...own, nullable: true } : own, path, depth + 1, probe)

    for (const issue of probe.issues) {
      if (!context.issues.some((known) => known.path === issue.path && known.code === issue.code)) {
        push(context, issue)
      }
    }
  }
}

/**
 * The `allOf` members of the schema itself (a `$ref` followed once), each flattened on its own.
 * The parent's ref is marked visited, so a member pointing back at it is skipped, not followed.
 */
function conjunctsOf(
  rawSchema: SchemaObject | ReferenceObject | undefined,
  document: OpenApiDocument,
  inheritedVisited: ReadonlySet<string> = new Set(),
): SchemaObject[] {
  const visited = new Set<string>(inheritedVisited)
  let schema: SchemaObject | ReferenceObject | undefined = rawSchema
  let accumulatedSiblings: SchemaObject = {}

  while (schema && isReference(schema)) {
    if (visited.has(schema.$ref)) {
      return []
    }

    visited.add(schema.$ref)
    const { $ref: _ref, ...siblings } = schema as SchemaObject & ReferenceObject
    // Outer siblings outrank inner ones along a `$ref` chain.
    accumulatedSiblings = { ...siblings, ...accumulatedSiblings }
    schema = resolvePointer(document, schema.$ref)
  }

  if (!schema || isReference(schema)) {
    return []
  }

  const combined: SchemaObject = Object.keys(accumulatedSiblings).length > 0
    ? { ...schema, ...accumulatedSiblings }
    : schema

  if (!combined.allOf?.length) {
    return []
  }

  const members: SchemaObject[] = []

  for (const member of combined.allOf) {
    for (const nested of conjunctsOf(member, document, visited)) {
      members.push(nested)
    }

    const resolved = resolveSchema(member, document, visited)
    if (resolved !== undefined) {
      members.push(resolved)
    }
  }

  return members
}

/** A variant branch with null added to its type; an unresolvable one stays as it is. */
function nullable(
  branch: SchemaObject | ReferenceObject,
  document: OpenApiDocument,
): SchemaObject | ReferenceObject {
  const resolved = resolveSchema(branch, document)

  return resolved ? { ...resolved, nullable: true } : branch
}

function isSkippedForDirection(
  property: SchemaObject | ReferenceObject | undefined,
  context: Context,
): boolean {
  const resolved = resolveSchema(property, context.document)

  if (!resolved) {
    return false
  }

  return context.direction === 'request' ? resolved.readOnly === true : resolved.writeOnly === true
}

function resolveResponse(
  response: ResponseObject | ReferenceObject | undefined,
  document: OpenApiDocument,
): ResponseObject | undefined {
  return resolveTarget<ResponseObject>(document, response)
}

function jsonType(value: unknown): string {
  if (value === null) {
    return 'null'
  }

  if (Array.isArray(value)) {
    return 'array'
  }

  if (value instanceof LosslessNumber) {
    return /^-?\d+$/.test(value.raw) ? 'integer' : 'number'
  }

  if (typeof value === 'number') {
    return Number.isInteger(value) ? 'integer' : 'number'
  }

  return typeof value
}

function push(context: Context, issue: SchemaIssue): void {
  if (!isFull(context)) {
    context.issues.push(issue)
  }
}

function isFull(context: Context): boolean {
  return context.issues.length >= context.limit
}

function childPath(path: string, name: string): string {
  if (IDENTIFIER.test(name)) {
    return path === '' ? name : `${path}.${name}`
  }

  return `${path}[${JSON.stringify(name)}]`
}

function isMultipleOf(value: number, divisor: number): boolean {
  const quotient = value / divisor

  // Only floating-point rounding is forgiven, and that grows by machine epsilon.
  return Math.abs(quotient - Math.round(quotient)) < Math.max(1e-9, 2 * Number.EPSILON * Math.abs(quotient))
}

/** JSON encoding with sorted keys, so `{a,b}` and `{b,a}` compare equal for enum/const/unique. */
function canonical(value: unknown): string {
  if (value instanceof LosslessNumber) {
    return value.raw
  }

  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`
  }

  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)

    return `{${entries.join(',')}}`
  }

  return JSON.stringify(value) ?? String(value)
}

function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))

  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function canParseUrl(value: string): boolean {
  try {
    new URL(value)
    return true
  } catch {
    return false
  }
}

function baseMediaType(mediaType: string): string {
  return mediaType.split(';')[0].trim().toLowerCase()
}
