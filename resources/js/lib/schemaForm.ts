import {
  LosslessNumber,
  isLosslessPlainObject,
  isUnsafeIntegerLiteral,
  parseFormJson,
  stringifyFormJson,
} from '@/lib/losslessJson'
import { resolveSchema } from '@/lib/schema'
import type { OpenApiDocument, ReferenceObject, SchemaObject } from '@/types/openapi'

export { LosslessNumber, isUnsafeIntegerLiteral, parseFormJson, stringifyFormJson }

export type FieldKind =
  | 'select'
  | 'checkbox'
  | 'number'
  | 'integer'
  | 'date'
  | 'password'
  | 'text'
  | 'object'
  | 'array'
  | 'file'
  | 'json'

/** Objects nested deeper than this are edited as a single JSON field. */
export const FORM_MAX_DEPTH = 5

/**
 * Unwraps a pure nullable union (`anyOf`/`oneOf: [T, {type: 'null'}]`, which Scramble
 * emits for every nullable `$ref` in OpenAPI 3.1) into its single concrete schema while
 * preserving outer annotations. True multi-branch unions are returned untouched.
 */
export function unwrapNullableSchema(
  schema: SchemaObject | ReferenceObject | undefined,
  document: OpenApiDocument,
): SchemaObject | undefined {
  const resolved = resolveSchema(schema, document)

  if (!resolved) {
    return undefined
  }

  const variants = resolved.anyOf ?? resolved.oneOf

  if (!variants?.length || (resolved.anyOf?.length && resolved.oneOf?.length)) {
    return resolved
  }

  if (resolved.properties || resolved.items || resolved.enum?.length) {
    return resolved
  }

  const resolvedVariants = variants.map((branch) => resolveSchema(branch, document))

  if (resolvedVariants.some((branch) => branch === undefined)) {
    return resolved
  }

  const nonNull = (resolvedVariants as SchemaObject[]).filter((branch) => !isNullOnly(branch))

  if (nonNull.length !== 1 || nonNull.length === resolvedVariants.length) {
    return resolved
  }

  const { anyOf: _anyOf, oneOf: _oneOf, ...outer } = resolved

  return { ...outer, ...nonNull[0] }
}

/**
 * Picks the native control a schema is edited with. A union, a free-form object, an
 * unresolvable reference and anything else without an obvious control falls back to `json`,
 * so the form never guesses at a shape it cannot represent.
 */
export function fieldKind(
  schema: SchemaObject | ReferenceObject | undefined,
  document: OpenApiDocument,
): FieldKind {
  const resolved = unwrapNullableSchema(schema, document)

  if (!resolved) {
    return 'json'
  }

  if (resolved.enum?.length) {
    return 'select'
  }

  if (resolved.oneOf?.length || resolved.anyOf?.length) {
    return 'json'
  }

  const type = singleType(resolved)

  if (type === null) {
    return 'json'
  }

  if (resolved.format === 'binary' || resolved.contentMediaType !== undefined) {
    return 'file'
  }

  if (type === 'boolean') {
    return 'checkbox'
  }

  if (type === 'integer' || type === 'number') {
    return type
  }

  if (type === 'string') {
    if (resolved.format === 'date') {
      return 'date'
    }

    if (resolved.format === 'password' || resolved.writeOnly === true) {
      return 'password'
    }

    return 'text'
  }

  if ((type === 'object' || type === undefined) && resolved.properties) {
    return 'object'
  }

  if (type === 'array' || (type === undefined && resolved.items)) {
    return 'array'
  }

  return 'json'
}

/** True for a binary/media schema, and for an array whose items are one. */
export function isFileSchema(
  schema: SchemaObject | ReferenceObject | undefined,
  document: OpenApiDocument,
): boolean {
  const kind = fieldKind(schema, document)

  if (kind === 'file') {
    return true
  }

  return kind === 'array' && fieldKind(unwrapNullableSchema(schema, document)?.items, document) === 'file'
}

function isNullOnly(schema: SchemaObject): boolean {
  const type = schema.type

  return (type === 'null' || (Array.isArray(type) && type.length === 1 && type[0] === 'null'))
    && !schema.properties
    && !schema.items
    && !schema.enum?.length
    && !schema.oneOf?.length
    && !schema.anyOf?.length
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return isLosslessPlainObject(value)
}

/**
 * The one non-null type of a schema: `["string","null"]` is a string. Returns undefined when
 * no type is declared and null when several non-null types remain (a union).
 */
function singleType(schema: SchemaObject): string | undefined | null {
  if (!Array.isArray(schema.type)) {
    return schema.type
  }

  const concrete = schema.type.filter((candidate) => candidate !== 'null')

  return concrete.length === 1 ? concrete[0] : null
}
