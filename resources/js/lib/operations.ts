import type {
  HttpMethod,
  OpenApiDocument,
  OperationCategory,
  OperationEntry,
  OperationGroup,
  OperationObject,
  ParameterObject,
  ReferenceObject,
} from '@/types/openapi'
import { isReference, resolvePointer } from '@/lib/schema'

const HTTP_METHODS: HttpMethod[] = [
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'options',
  'head',
  'trace',
]

function operationKey(method: HttpMethod, path: string): string {
  return `${method}:${path}`
}

/**
 * Qualifies an operation storage/draft key by API surface so multi-API panels
 * (`v1` vs `v2`) never leak Try-It request drafts or stored responses across
 * identically named paths such as `POST /login`.
 */
export function operationDraftKey(key: string, api?: string): string {
  const trimmed = api?.trim() ?? ''
  return trimmed !== '' && trimmed !== 'default' ? `${trimmed}::${key}` : key
}

export function collectOperations(document: OpenApiDocument): OperationEntry[] {
  const entries: OperationEntry[] = []

  for (const [path, pathItem] of Object.entries(document.paths ?? {})) {
    const sharedParameters = pathItem.parameters ?? []

    for (const method of HTTP_METHODS) {
      const operation = pathItem[method]

      if (!operation) {
        continue
      }

      entries.push({
        key: operationKey(method, path),
        method,
        path,
        operation,
        parameters: mergeParameters(document, sharedParameters, operation.parameters ?? []),
      })
    }
  }

  return entries
}

export function groupOperations(
  document: OpenApiDocument,
  query = '',
  methodFilter = '',
): OperationGroup[] {
  const needle = query.trim().toLocaleLowerCase()
  const allowedMethods = methodFilter === 'put'
    ? new Set(['put', 'patch'])
    : methodFilter !== '' && methodFilter !== 'all'
      ? new Set([methodFilter.toLowerCase()])
      : null
  const groups = new Map<string, OperationEntry[]>()

  for (const entry of collectOperations(document)) {
    if (allowedMethods && !allowedMethods.has(entry.method)) {
      continue
    }

    const tags = entry.operation.tags?.length ? entry.operation.tags : ['Untagged']
    const haystack = [
      entry.method,
      entry.path,
      entry.operation.summary,
      entry.operation.operationId,
      ...tags,
    ]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase()

    if (needle && !haystack.includes(needle)) {
      continue
    }

    for (const tag of tags) {
      const operations = groups.get(tag) ?? []
      operations.push(entry)
      groups.set(tag, operations)
    }
  }

  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([tag, operations]) => ({ tag, operations }))
}

/**
 * Groups tags into top-level categories via the spec's `x-tagGroups` (Redoc's
 * convention). Without one, returns a single flat category — today's behaviour,
 * no extra header. Tags an `x-tagGroups` entry doesn't claim land in a
 * trailing '' category, rendered as "Other" by the sidebar.
 */
export function groupOperationsByCategory(
  document: OpenApiDocument,
  query = '',
  methodFilter = '',
): OperationCategory[] {
  const groups = groupOperations(document, query, methodFilter)
  const tagGroups = document['x-tagGroups']

  if (!Array.isArray(tagGroups) || tagGroups.length === 0) {
    return [{ name: null, groups }]
  }

  const remaining = new Map(groups.map((group) => [group.tag, group]))
  const categories: OperationCategory[] = []

  for (const tagGroup of tagGroups) {
    if (!tagGroup?.name || !Array.isArray(tagGroup.tags)) {
      continue
    }

    const categoryGroups = tagGroup.tags
      .map((tag) => remaining.get(tag))
      .filter((group): group is OperationGroup => group !== undefined)

    if (categoryGroups.length > 0) {
      categories.push({ name: tagGroup.name, groups: categoryGroups })
    }

    for (const tag of tagGroup.tags) {
      remaining.delete(tag)
    }
  }

  if (remaining.size > 0) {
    categories.push({ name: '', groups: [...remaining.values()] })
  }

  return categories
}

export function findOperation(
  document: OpenApiDocument,
  key: string | undefined,
): OperationEntry | undefined {
  const operations = collectOperations(document)

  return operations.find((operation) => operation.key === key) ?? operations[0]
}

export interface AppHashState {
  view?: 'operation' | 'settings' | 'changelog' | 'diff' | 'models' | 'audit'
  operationKey?: string
  tab?: string
  model?: string
  api?: string
}

export function encodeOperationHash(
  key: string,
  extra?: { tab?: string; api?: string },
): string {
  const base = `operation=${encodeURIComponent(key)}`
  const parts = [base]

  if (extra?.tab && extra.tab !== 'responses') {
    parts.push(`tab=${encodeURIComponent(extra.tab)}`)
  }

  if (extra?.api) {
    parts.push(`api=${encodeURIComponent(extra.api)}`)
  }

  return `#${parts.join('&')}`
}

export function encodeViewHash(
  view: 'settings' | 'changelog' | 'diff' | 'models' | 'audit',
  extra?: { model?: string; api?: string },
): string {
  const parts = [`view=${encodeURIComponent(view)}`]

  if (view === 'models' && extra?.model) {
    parts.push(`model=${encodeURIComponent(extra.model)}`)
  }

  if (extra?.api) {
    parts.push(`api=${encodeURIComponent(extra.api)}`)
  }

  return `#${parts.join('&')}`
}

export function parseAppHash(hash: string): AppHashState {
  const stripped = hash.replace(/^#/, '').trim()
  if (!stripped) {
    return {}
  }

  const params = new URLSearchParams(stripped)
  const state: AppHashState = {}

  const view = params.get('view')
  if (
    view === 'settings'
    || view === 'changelog'
    || view === 'diff'
    || view === 'models'
    || view === 'audit'
  ) {
    state.view = view
  }

  const operation = params.get('operation')
  if (operation) {
    state.operationKey = operation
    state.view ??= 'operation'
  }

  const tab = params.get('tab')
  if (tab) {
    state.tab = tab
  }

  const model = params.get('model')
  if (model) {
    state.model = model
    state.view ??= 'models'
  }

  const api = params.get('api')
  if (api) {
    state.api = api
  }

  return state
}

export function operationKeyFromHash(hash: string): string | undefined {
  return parseAppHash(hash).operationKey
}

/**
 * The operation definition has the last word over the path item: both lists are
 * keyed by the resolved `(in, name)` so a `$ref` at one level and an inline
 * parameter at the other collapse into one. The original entry is stored, so
 * downstream resolution is unchanged.
 */
function mergeParameters(
  document: OpenApiDocument,
  shared: Array<ParameterObject | ReferenceObject>,
  operation: Array<ParameterObject | ReferenceObject>,
): Array<ParameterObject | ReferenceObject> {
  const merged = new Map<string, ParameterObject | ReferenceObject>()

  for (const parameter of [...shared, ...operation]) {
    merged.set(parameterKey(document, parameter), parameter)
  }

  return [...merged.values()]
}

/**
 * One `$ref` hop, as far as `operationParameters` resolves the outer Parameter Object:
 * a parameter `$ref` chain it ignores keeps its pointer as the key, so it never displaces
 * an inline parameter it can read.
 */
function parameterKey(
  document: OpenApiDocument,
  parameter: ParameterObject | ReferenceObject,
): string {
  if (!isReference(parameter)) {
    return `${parameter.in}:${parameter.name}`
  }

  const resolved: unknown = resolvePointer(document, parameter.$ref)
  const candidate = typeof resolved === 'object' && resolved !== null && !isReference(resolved)
    ? resolved as Partial<ParameterObject>
    : undefined

  return typeof candidate?.in === 'string' && typeof candidate.name === 'string'
    ? `${candidate.in}:${candidate.name}`
    : parameter.$ref
}
