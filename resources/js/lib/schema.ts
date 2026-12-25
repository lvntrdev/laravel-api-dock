import type { OpenApiDocument, ReferenceObject, SchemaObject } from '@/types/openapi'

const SAMPLE_MAX_DEPTH = 6
const resolvedRefMemo = new WeakMap<OpenApiDocument, Map<string, SchemaObject>>()
const STRING_PLACEHOLDERS: Record<string, string> = {
  'date-time': '2024-01-01T00:00:00Z',
  date: '2024-01-01',
  email: 'user@example.com',
  uuid: '00000000-0000-0000-0000-000000000000',
  uri: 'https://example.com',
  url: 'https://example.com',
  password: '',
}

export function isReference(value: object): value is ReferenceObject {
  return typeof (value as ReferenceObject).$ref === 'string'
}

export function resolvePointer(
  document: OpenApiDocument,
  pointer: string,
): SchemaObject | ReferenceObject | undefined {
  if (!pointer.startsWith('#/')) {
    return undefined
  }

  let current: unknown = document

  for (const rawPart of pointer.slice(2).split('/')) {
    if (!isRecord(current)) {
      return undefined
    }

    const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~')
    current = current[part]
  }

  return isRecord(current) ? (current as SchemaObject | ReferenceObject) : undefined
}

export function resolveTarget<T extends object>(
  document: OpenApiDocument,
  value: T | ReferenceObject | undefined,
): T | undefined {
  const visited = new Set<string>()
  let current: object | undefined = value

  while (current && isReference(current)) {
    if (visited.has(current.$ref)) {
      return undefined
    }

    visited.add(current.$ref)
    current = resolvePointer(document, current.$ref)
  }

  return current as T | undefined
}

function composeSubschemas(
  first: SchemaObject | ReferenceObject,
  second: SchemaObject | ReferenceObject,
): SchemaObject | ReferenceObject {
  if (JSON.stringify(first) === JSON.stringify(second)) {
    return first
  }

  const unpack = (s: SchemaObject | ReferenceObject): Array<SchemaObject | ReferenceObject> => {
    if (!isReference(s) && Object.keys(s).length === 1 && Array.isArray(s.allOf)) {
      return s.allOf
    }
    return [s]
  }

  return { allOf: [...unpack(first), ...unpack(second)] }
}

function mergeAllOfKeywords(target: SchemaObject, source: SchemaObject): void {
  const maxKeys = ['minLength', 'minItems', 'minProperties', 'minimum'] as const
  const minKeys = ['maxLength', 'maxItems', 'maxProperties', 'maximum'] as const

  for (const [key, val] of Object.entries(source)) {
    if (key === 'properties' || key === 'required' || val === undefined) {
      continue
    }

    const existing = (target as Record<string, unknown>)[key]
    if (existing === undefined) {
      ;(target as Record<string, unknown>)[key] = val
      continue
    }

    if ((maxKeys as readonly string[]).includes(key) && typeof existing === 'number' && typeof val === 'number') {
      ;(target as Record<string, unknown>)[key] = Math.max(existing, val)
    } else if ((minKeys as readonly string[]).includes(key) && typeof existing === 'number' && typeof val === 'number') {
      ;(target as Record<string, unknown>)[key] = Math.min(existing, val)
    } else if (key === 'exclusiveMinimum') {
      if (typeof existing === 'number' && typeof val === 'number') {
        target.exclusiveMinimum = Math.max(existing, val)
      } else if (val === true || typeof val === 'number') {
        target.exclusiveMinimum = val
      }
    } else if (key === 'exclusiveMaximum') {
      if (typeof existing === 'number' && typeof val === 'number') {
        target.exclusiveMaximum = Math.min(existing, val)
      } else if (val === true || typeof val === 'number') {
        target.exclusiveMaximum = val
      }
    } else if (key === 'uniqueItems') {
      target.uniqueItems = existing === true || val === true
    } else if (key === 'additionalProperties') {
      if (existing === false || val === false) {
        target.additionalProperties = false
      } else if (typeof existing === 'object' && existing !== null && typeof val === 'object' && val !== null) {
        target.additionalProperties = composeSubschemas(
          existing as SchemaObject | ReferenceObject,
          val as SchemaObject | ReferenceObject,
        )
      } else {
        target.additionalProperties = val as SchemaObject['additionalProperties']
      }
    } else if (key === 'items') {
      if (typeof existing === 'object' && existing !== null && typeof val === 'object' && val !== null) {
        target.items = composeSubschemas(
          existing as SchemaObject | ReferenceObject,
          val as SchemaObject | ReferenceObject,
        )
      }
    } else {
      ;(target as Record<string, unknown>)[key] = val
    }
  }
}

export function mergeAllOf(
  schema: SchemaObject,
  document: OpenApiDocument,
  visited: ReadonlySet<string> = new Set(),
): SchemaObject {
  if (!schema.allOf?.length) {
    return schema
  }

  const merged: SchemaObject = { ...schema }
  delete merged.allOf
  const properties: Record<string, SchemaObject | ReferenceObject> = { ...(merged.properties ?? {}) }
  const required = new Set<string>(merged.required ?? [])

  for (const member of schema.allOf) {
    const resolved = resolveSchema(member, document, visited)

    if (!resolved) {
      continue
    }

    const normalized = mergeAllOf(resolved, document, visited)
    mergeAllOfKeywords(merged, normalized)

    for (const [propName, propSchema] of Object.entries(normalized.properties ?? {})) {
      if (Object.prototype.hasOwnProperty.call(properties, propName)) {
        properties[propName] = composeSubschemas(properties[propName], propSchema)
      } else {
        properties[propName] = propSchema
      }
    }

    for (const req of normalized.required ?? []) {
      required.add(req)
    }
  }

  if (Object.keys(properties).length > 0 || merged.properties !== undefined) {
    merged.properties = properties
  }

  if (required.size > 0 || merged.required !== undefined) {
    merged.required = [...required]
  }

  return merged
}

export function schemaType(schema: SchemaObject): string {
  if (schema.type) {
    return Array.isArray(schema.type) ? schema.type.join(' | ') : schema.type
  }

  if (schema.properties) {
    return 'object'
  }

  if (schema.items) {
    return 'array'
  }

  return 'unknown'
}

export function schemaAllowsNull(schema: SchemaObject): boolean {
  return (
    schema.nullable === true ||
    schema.type === 'null' ||
    (Array.isArray(schema.type) && schema.type.includes('null'))
  )
}

export function printableValue(value: unknown): string {
  if (typeof value === 'string') {
    return `\"${value}\"`
  }

  const encoded = JSON.stringify(value)
  return encoded === undefined ? String(value) : encoded
}

/**
 * Resolves a schema entry to a concrete object: follows a `$ref` chain, merges any
 * OpenAPI 3.1 sibling keywords over the target, then flattens `allOf`.
 * Returns undefined for a dangling pointer or a reference already seen on this branch.
 */
export function resolveSchema(
  schema: SchemaObject | ReferenceObject | undefined,
  document: OpenApiDocument,
  visited: ReadonlySet<string> = new Set(),
): SchemaObject | undefined {
  if (!schema) {
    return undefined
  }

  if (!isReference(schema)) {
    return mergeAllOf(schema, document, visited)
  }

  if (visited.has(schema.$ref)) {
    return undefined
  }

  const { $ref: _ref, ...siblings } = schema as SchemaObject & ReferenceObject
  const hasSiblings = Object.keys(siblings).length > 0

  if (!hasSiblings && visited.size === 0) {
    const docMemo = resolvedRefMemo.get(document)
    if (docMemo?.has(schema.$ref)) {
      return docMemo.get(schema.$ref)
    }
  }

  const target = resolvePointer(document, schema.$ref)

  if (!target) {
    return undefined
  }

  const nextVisited = new Set(visited)
  nextVisited.add(schema.$ref)

  const resolved = resolveSchema(target, document, nextVisited)

  if (!resolved) {
    return undefined
  }

  if (!hasSiblings) {
    if (visited.size === 0) {
      let docMemo = resolvedRefMemo.get(document)
      if (!docMemo) {
        docMemo = new Map<string, SchemaObject>()
        resolvedRefMemo.set(document, docMemo)
      }
      docMemo.set(schema.$ref, resolved)
    }
    return resolved
  }

  return mergeAllOf({ ...resolved, ...siblings }, document, nextVisited)
}

/**
 * Builds a placeholder payload from a schema so the try-it body editor never starts empty
 * when the spec ships a schema but no example. Depth is capped because a self-referencing
 * component would otherwise recurse until the branch runs out of unseen `$ref`s.
 */
export function sampleFromSchema(
  schema: SchemaObject | ReferenceObject | undefined,
  document: OpenApiDocument,
  visited: ReadonlySet<string> = new Set(),
  depth = 0,
): unknown {
  const resolved = resolveSchema(schema, document, visited)

  if (!resolved || depth > SAMPLE_MAX_DEPTH) {
    return null
  }

  if (resolved.example !== undefined) {
    return resolved.example
  }

  if (resolved.default !== undefined) {
    return resolved.default
  }

  if (resolved.enum?.length) {
    return resolved.enum[0]
  }

  const nextVisited = schema && isReference(schema) ? new Set(visited).add(schema.$ref) : visited
  const variant = resolved.oneOf?.[0] ?? resolved.anyOf?.[0]

  if (variant && !resolved.properties && !resolved.items) {
    return sampleFromSchema(variant, document, nextVisited, depth + 1)
  }

  const type = concreteType(resolved)

  if (type === 'array') {
    return [sampleFromSchema(resolved.items, document, nextVisited, depth + 1)]
  }

  if (type === 'object' || resolved.properties) {
    const sample: Record<string, unknown> = {}

    for (const [name, property] of Object.entries(resolved.properties ?? {})) {
      sample[name] = sampleFromSchema(property, document, nextVisited, depth + 1)
    }

    return sample
  }

  return scalarPlaceholder(type, resolved.format)
}

/** Picks the first non-null entry of a union type, so `["string","null"]` samples as a string. */
function concreteType(schema: SchemaObject): string | undefined {
  if (Array.isArray(schema.type)) {
    return schema.type.find((candidate) => candidate !== 'null') ?? 'null'
  }

  return schema.type
}

function scalarPlaceholder(type: string | undefined, format: string | undefined): unknown {
  if (type === 'integer' || type === 'number') {
    return 0
  }

  if (type === 'boolean') {
    return false
  }

  if (type === 'null') {
    return null
  }

  if (type !== 'string') {
    return null
  }

  return STRING_PLACEHOLDERS[format ?? ''] ?? ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
