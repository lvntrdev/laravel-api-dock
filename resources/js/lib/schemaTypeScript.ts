import { collectOperations } from '@/lib/operations'
import { isReference, resolveSchema, resolveTarget, schemaAllowsNull } from '@/lib/schema'
import type {
  MediaTypeObject,
  OpenApiDocument,
  ReferenceObject,
  RequestBodyObject,
  ResponseObject,
  SchemaObject,
} from '@/types/openapi'

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/
const MAX_DEPTH = 16
const SCHEMA_REF_PREFIX = '#/components/schemas/'
const RESERVED_TYPE_NAMES = ['Record', 'Array', 'ReadonlyArray', 'Blob', 'File'] as const
const ANNOTATION_SIBLING_KEYS = new Set([
  'description',
  'summary',
  'title',
  'example',
  'examples',
  'default',
  'deprecated',
  'readOnly',
  'writeOnly',
  'externalDocs',
])

interface RenderedType {
  expr: string
  isInterface: boolean
}

interface EmitterContext {
  document: OpenApiDocument
  declarations: Map<string, string>
  componentTypeNames: Map<string, string>
  usedNames: Set<string>
  visiting: Set<string>
}

function createEmitterContext(document: OpenApiDocument, reserveOperationsMap: boolean): EmitterContext {
  const usedNames = new Set<string>([
    ...RESERVED_TYPE_NAMES,
    ...(reserveOperationsMap ? ['ApiDockOperations'] : []),
  ])
  const componentTypeNames = new Map<string, string>()
  const declarations = new Map<string, string>()
  const visiting = new Set<string>()

  const componentNames = Object.keys(document.components?.schemas ?? {}).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  )

  for (const name of componentNames) {
    const ref = `${SCHEMA_REF_PREFIX}${encodePointerSegment(name)}`
    componentTypeNames.set(ref, allocateTypeName(toPascalIdentifier(name), usedNames, declarations))
  }

  return {
    document,
    declarations,
    componentTypeNames,
    usedNames,
    visiting,
  }
}

function allocateTypeName(
  candidate: string,
  usedNames: Set<string>,
  declarations: Map<string, string>,
): string {
  if (!usedNames.has(candidate) && !declarations.has(candidate)) {
    usedNames.add(candidate)
    return candidate
  }

  let suffix = 2
  while (usedNames.has(`${candidate}_${suffix}`) || declarations.has(`${candidate}_${suffix}`)) {
    suffix++
  }

  const unique = `${candidate}_${suffix}`
  usedNames.add(unique)
  return unique
}

function encodePointerSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1')
}

function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~')
}

function typeNameForRef(ref: string, ctx: EmitterContext): string {
  const existing = ctx.componentTypeNames.get(ref)
  if (existing) {
    return existing
  }

  const rawSegment = ref.startsWith(SCHEMA_REF_PREFIX)
    ? ref.slice(SCHEMA_REF_PREFIX.length)
    : (ref.split('/').at(-1) || 'Model')
  const assigned = allocateTypeName(
    toPascalIdentifier(decodePointerSegment(rawSegment)),
    ctx.usedNames,
    ctx.declarations,
  )
  ctx.componentTypeNames.set(ref, assigned)
  return assigned
}

function formatDeclaration(typeName: string, rendered: RenderedType): string {
  return rendered.isInterface
    ? `export interface ${typeName} ${rendered.expr}`
    : `export type ${typeName} = ${rendered.expr}`
}

function classifyRefSiblings(siblings: Record<string, unknown>): 'annotation' | 'nullable' | 'structural' {
  let allowsNull = false

  for (const [key, value] of Object.entries(siblings)) {
    if (ANNOTATION_SIBLING_KEYS.has(key) || key.startsWith('x-')) {
      continue
    }

    if (key === 'nullable' && typeof value === 'boolean') {
      if (value) {
        allowsNull = true
      }
      continue
    }

    return 'structural'
  }

  return allowsNull ? 'nullable' : 'annotation'
}

function unionContainsNull(expr: string): boolean {
  return (
    expr === 'null'
    || expr.endsWith(' | null')
    || expr.startsWith('null | ')
    || expr.includes(' | null | ')
  )
}

function schemaOrBranchesAllowNull(resolved: SchemaObject, document: OpenApiDocument): boolean {
  if (schemaAllowsNull(resolved)) {
    return true
  }

  for (const keyword of ['anyOf', 'oneOf'] as const) {
    for (const branch of resolved[keyword] ?? []) {
      const branchResolved = resolveSchema(branch, document)
      if (branchResolved && schemaOrBranchesAllowNull(branchResolved, document)) {
        return true
      }
    }
  }

  return false
}

function renderRefComponent(ref: string, depth: number, ctx: EmitterContext): string {
  const resolved = resolveSchema({ $ref: ref }, ctx.document)
  if (!resolved && !ctx.componentTypeNames.has(ref) && !ctx.visiting.has(ref)) {
    return 'unknown'
  }

  const typeName = typeNameForRef(ref, ctx)

  if (ctx.declarations.has(typeName) || ctx.visiting.has(ref)) {
    return typeName
  }

  if (!resolved) {
    ctx.declarations.set(typeName, `export type ${typeName} = unknown`)
    return typeName
  }

  ctx.visiting.add(ref)
  const rendered = renderType(resolved, depth + 1, 0, ctx)
  ctx.visiting.delete(ref)

  ctx.declarations.set(typeName, formatDeclaration(typeName, rendered))
  return typeName
}

function renderNode(
  candidate: SchemaObject | ReferenceObject | undefined,
  depth: number,
  indent: number,
  ctx: EmitterContext,
): RenderedType {
  if (!candidate || depth > MAX_DEPTH) {
    return { expr: 'unknown', isInterface: false }
  }

  if (isReference(candidate) && candidate.$ref.startsWith(SCHEMA_REF_PREFIX)) {
    const ref = candidate.$ref
    const { $ref: _ignored, ...siblings } = candidate as SchemaObject & ReferenceObject
    const classification = classifyRefSiblings(siblings as Record<string, unknown>)

    if (classification !== 'structural') {
      const refType = renderRefComponent(ref, depth, ctx)
      if (classification === 'nullable' && refType !== 'unknown' && !unionContainsNull(refType)) {
        return { expr: `${refType} | null`, isInterface: false }
      }
      return { expr: refType, isInterface: false }
    }

    const baseTypeName = renderRefComponent(ref, depth, ctx)
    if (ctx.visiting.has(ref)) {
      return { expr: baseTypeName, isInterface: false }
    }

    ctx.visiting.add(ref)
    const resolvedWithSiblings = resolveSchema(candidate, ctx.document)
    if (!resolvedWithSiblings) {
      ctx.visiting.delete(ref)
      return { expr: 'unknown', isInterface: false }
    }

    const rendered = renderType(resolvedWithSiblings, depth + 1, indent, ctx)
    ctx.visiting.delete(ref)
    return rendered
  }

  const resolved = resolveSchema(candidate, ctx.document)
  if (!resolved) {
    return { expr: 'unknown', isInterface: false }
  }

  return renderType(resolved, depth, indent, ctx)
}

function renderType(
  resolved: SchemaObject,
  depth: number,
  indent: number,
  ctx: EmitterContext,
): RenderedType {
  const allowsNull = schemaOrBranchesAllowNull(resolved, ctx.document)
  const core = renderCoreType(resolved, depth, indent, ctx)

  if (!allowsNull || core.expr === 'unknown' || unionContainsNull(core.expr)) {
    return core
  }

  return {
    expr: `${core.expr} | null`,
    isInterface: false,
  }
}

function renderCoreType(
  resolved: SchemaObject,
  depth: number,
  indent: number,
  ctx: EmitterContext,
): RenderedType {
  if ('const' in resolved && resolved.const !== undefined) {
    return { expr: literalType(resolved.const), isInterface: false }
  }

  if (Array.isArray(resolved.enum) && resolved.enum.length > 0) {
    const literals = [...new Set(resolved.enum.map((item) => literalType(item)))]
    return { expr: literals.join(' | '), isInterface: false }
  }

  const variants = resolved.oneOf?.length ? resolved.oneOf : resolved.anyOf
  if (variants?.length) {
    const parts = [
      ...new Set(variants.map((branch) => renderNode(branch, depth + 1, indent, ctx).expr)),
    ]
    const variantsExpr = parts.join(' | ')

    if (hasObjectMembers(resolved)) {
      const objectBase = renderObjectShape(resolved, depth, indent, ctx)
      const grouped = parts.length > 1 ? `(${variantsExpr})` : variantsExpr
      return { expr: `${objectBase.expr} & ${grouped}`, isInterface: false }
    }

    return { expr: variantsExpr, isInterface: false }
  }

  const types = Array.isArray(resolved.type)
    ? resolved.type.filter((item) => item !== 'null')
    : resolved.type && resolved.type !== 'null'
      ? [resolved.type]
      : []

  if (types.length > 1) {
    return {
      expr: types.map((t) => mapPrimitive(t)).join(' | '),
      isInterface: false,
    }
  }

  const primary = types[0]
  const prefixItems = Array.isArray(resolved.prefixItems) ? (resolved.prefixItems as Array<SchemaObject | ReferenceObject>) : []

  if (primary === 'array' || (!primary && (resolved.items || prefixItems.length > 0))) {
    if (prefixItems.length > 0) {
      const tupleParts = prefixItems.map((item) => renderNode(item, depth + 1, indent, ctx).expr)
      const rawItems = resolved.items as SchemaObject | ReferenceObject | boolean | undefined

      if (rawItems && typeof rawItems === 'object') {
        const restExpr = renderNode(rawItems, depth + 1, indent, ctx).expr
        tupleParts.push(`...${arrayOf(restExpr)}`)
      } else if (rawItems !== false) {
        tupleParts.push('...unknown[]')
      }

      return { expr: `[${tupleParts.join(', ')}]`, isInterface: false }
    }

    const itemExpr = renderNode(resolved.items, depth + 1, indent, ctx).expr
    return { expr: arrayOf(itemExpr), isInterface: false }
  }

  if (primary === 'object' || (!primary && (resolved.properties || resolved.additionalProperties))) {
    return renderObjectShape(resolved, depth, indent, ctx)
  }

  if (primary) {
    return { expr: mapPrimitive(primary, resolved.format), isInterface: false }
  }

  if (resolved.type === 'null') {
    return { expr: 'null', isInterface: false }
  }

  return { expr: 'unknown', isInterface: false }
}

/** `[]` binds tighter than `|` and `&`, so a composite item needs the explicit wrapper. */
function arrayOf(itemExpr: string): string {
  return itemExpr.includes(' | ') || itemExpr.includes(' & ') ? `Array<${itemExpr}>` : `${itemExpr}[]`
}

function hasObjectMembers(resolved: SchemaObject): boolean {
  if (Object.keys(resolved.properties ?? {}).length > 0) {
    return true
  }

  return Boolean(resolved.additionalProperties && typeof resolved.additionalProperties === 'object')
}

function renderObjectShape(
  resolved: SchemaObject,
  depth: number,
  indent: number,
  ctx: EmitterContext,
): RenderedType {
  const entries = Object.entries(resolved.properties ?? {})
  const required = new Set(resolved.required ?? [])

  if (entries.length === 0) {
    if (resolved.additionalProperties && typeof resolved.additionalProperties === 'object') {
      const valType = renderNode(resolved.additionalProperties, depth + 1, indent, ctx).expr
      return { expr: `Record<string, ${valType}>`, isInterface: false }
    }

    return { expr: 'Record<string, unknown>', isInterface: false }
  }

  const pad = '  '.repeat(indent + 1)
  const closePad = '  '.repeat(indent)
  const lines = entries.map(([propName, propSchema]) => {
    const key = IDENTIFIER.test(propName) ? propName : JSON.stringify(propName)
    const optional = required.has(propName) ? '' : '?'
    const readonlyPrefix = (propSchema as SchemaObject).readOnly === true ? 'readonly ' : ''
    const valueExpr = renderNode(propSchema, depth + 1, indent + 1, ctx).expr
    return `${pad}${readonlyPrefix}${key}${optional}: ${valueExpr}`
  })

  if (resolved.additionalProperties && typeof resolved.additionalProperties === 'object') {
    const extraExpr = renderNode(resolved.additionalProperties, depth + 1, indent + 1, ctx).expr
    lines.push(`${pad}[key: string]: ${extraExpr} | unknown`)
  }

  return {
    expr: `{\n${lines.join('\n')}\n${closePad}}`,
    isInterface: true,
  }
}

/**
 * Generates idiomatic TypeScript `interface` / `type` declarations from an
 * OpenAPI schema, following `$ref` components with cycle protection.
 */
export function schemaToTypeScript(
  schema: SchemaObject | ReferenceObject | undefined,
  document: OpenApiDocument,
  rootName = 'Payload',
): string {
  const ctx = createEmitterContext(document, false)
  const safeRoot = toPascalIdentifier(rootName)

  if (schema && isReference(schema) && schema.$ref.startsWith(SCHEMA_REF_PREFIX)) {
    const { $ref: ref, ...siblings } = schema as SchemaObject & ReferenceObject
    const classification = classifyRefSiblings(siblings as Record<string, unknown>)

    if (classification === 'annotation') {
      const componentName = renderRefComponent(ref, 0, ctx)
      if (componentName === safeRoot) {
        return [...ctx.declarations.values()].join('\n\n')
      }

      const aliasName = ctx.declarations.has(safeRoot)
        ? allocateTypeName(safeRoot, ctx.usedNames, ctx.declarations)
        : safeRoot
      const aliasDecl = `export type ${aliasName} = ${componentName}`
      return [aliasDecl, ...ctx.declarations.values()].join('\n\n')
    }
  }

  const rootTypeName = ctx.componentTypeNames.has(`${SCHEMA_REF_PREFIX}${encodePointerSegment(rootName)}`)
    ? safeRoot
    : (ctx.declarations.has(safeRoot) ? allocateTypeName(safeRoot, ctx.usedNames, ctx.declarations) : safeRoot)

  const rendered = renderNode(schema, 0, 0, ctx)
  const rootDecl = formatDeclaration(rootTypeName, rendered)

  return [rootDecl, ...ctx.declarations.values()].join('\n\n')
}

function mapPrimitive(type: string, format?: string): string {
  if (type === 'integer' || type === 'number') {
    return 'number'
  }

  if (type === 'boolean') {
    return 'boolean'
  }

  if (type === 'string') {
    return format === 'binary' ? 'Blob | File' : 'string'
  }

  return 'unknown'
}

function literalType(value: unknown): string {
  if (value === null) {
    return 'null'
  }

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value)
  }

  return 'unknown'
}

export function toPascalIdentifier(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')

  if (!cleaned) {
    return 'Payload'
  }

  return /^\d/.test(cleaned) ? `Model${cleaned}` : cleaned
}

/**
 * Exports the entire OpenAPI specification as a single self-contained `.d.ts`
 * file containing every reusable component schema, operation payload types,
 * and an `ApiDockOperations` endpoint lookup map.
 */
export function buildFullTypeScriptDefinitions(document: OpenApiDocument): string {
  const title = document.info?.title?.trim() || 'API'
  const version = document.info?.version?.trim()
  const header = [
    '// Generated by lvntr/api-dock — do not edit by hand.',
    `// Contract: ${title}${version ? ` (${version})` : ''}`,
  ].join('\n')

  const ctx = createEmitterContext(document, true)

  const componentNames = Object.keys(document.components?.schemas ?? {}).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  )

  for (const name of componentNames) {
    const ref = `${SCHEMA_REF_PREFIX}${encodePointerSegment(name)}`
    renderRefComponent(ref, 0, ctx)
  }

  const operationLines: string[] = []

  for (const entry of collectOperations(document)) {
    const baseName = entry.operation.operationId || `${entry.method}_${entry.path}`
    const reqBody = resolveTarget<RequestBodyObject>(document, entry.operation.requestBody)
    const reqSchema = pickBodyMediaSchema(reqBody?.content, true)

    let requestTypeName: string | undefined
    if (reqSchema) {
      requestTypeName = allocateTypeName(
        toPascalIdentifier(`${baseName}_Request`),
        ctx.usedNames,
        ctx.declarations,
      )
      const rendered = renderNode(reqSchema, 0, 0, ctx)
      ctx.declarations.set(requestTypeName, formatDeclaration(requestTypeName, rendered))
    }

    const responseLines: string[] = []
    for (const [status, candidate] of Object.entries(entry.operation.responses ?? {})) {
      const res = resolveTarget<ResponseObject>(document, candidate)
      const resSchema = pickBodyMediaSchema(res?.content, false)
      if (!resSchema) {
        continue
      }

      const resTypeName = allocateTypeName(
        toPascalIdentifier(`${baseName}_Response_${status}`),
        ctx.usedNames,
        ctx.declarations,
      )
      const rendered = renderNode(resSchema, 0, 0, ctx)
      ctx.declarations.set(resTypeName, formatDeclaration(resTypeName, rendered))
      const statusKey = /^\d+$/.test(status) ? status : JSON.stringify(status)
      responseLines.push(`      ${statusKey}: ${resTypeName}`)
    }

    const opKey = JSON.stringify(`${entry.method.toUpperCase()} ${entry.path}`)
    const fields: string[] = []
    if (requestTypeName) {
      fields.push(`    request${reqBody?.required ? '' : '?'}: ${requestTypeName}`)
    }
    if (responseLines.length > 0) {
      fields.push(`    responses: {\n${responseLines.join('\n')}\n    }`)
    } else {
      fields.push('    responses: Record<string, unknown>')
    }

    operationLines.push(`  ${opKey}: {\n${fields.join('\n')}\n  }`)
  }

  const operationsMap = operationLines.length > 0
    ? `export interface ApiDockOperations {\n${operationLines.join('\n')}\n}`
    : 'export type ApiDockOperations = Record<string, never>'

  return `${[header, ...ctx.declarations.values(), operationsMap].join('\n\n')}\n`
}

function pickBodyMediaSchema(
  content: Record<string, MediaTypeObject> | undefined,
  allowFormMedia: boolean,
): SchemaObject | ReferenceObject | undefined {
  if (!content) {
    return undefined
  }

  const entries: Array<{ base: string, schema: SchemaObject | ReferenceObject }> = []
  for (const [mediaType, media] of Object.entries(content)) {
    const base = mediaType.split(';')[0]?.trim().toLowerCase() ?? ''
    if (media?.schema && typeof media.schema === 'object') {
      entries.push({ base, schema: media.schema })
    }
  }

  for (const entry of entries) {
    if (entry.base === 'application/json') {
      return entry.schema
    }
  }

  for (const entry of entries) {
    if (entry.base.endsWith('+json')) {
      return entry.schema
    }
  }

  if (allowFormMedia) {
    for (const preferred of ['multipart/form-data', 'application/x-www-form-urlencoded']) {
      for (const entry of entries) {
        if (entry.base === preferred) {
          return entry.schema
        }
      }
    }
  }

  return undefined
}
