import { collectOperations } from '@/lib/operations'
import { isReference, resolvePointer } from '@/lib/schema'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

export interface ModelUsage {
  operations: OperationEntry[]
  models: string[]
}

const SCHEMA_REF_PREFIX = '#/components/schemas/'

/**
 * Builds a reverse `$ref` index for every schema declared under
 * `components.schemas`, listing which operations and which peer schemas
 * reference each model.
 */
export function buildModelUsageIndex(document: OpenApiDocument): Record<string, ModelUsage> {
  const schemas = document.components?.schemas ?? {}
  const index: Record<string, ModelUsage> = {}

  for (const name of Object.keys(schemas)) {
    index[name] = { operations: [], models: [] }
  }

  for (const entry of collectOperations(document)) {
    const referenced = collectSchemaRefs([entry.parameters, entry.operation], document)
    for (const schemaName of referenced) {
      if (index[schemaName]) {
        index[schemaName].operations.push(entry)
      }
    }
  }

  const sortedModelNames = Object.keys(schemas).sort((a, b) => a.localeCompare(b))
  for (const ownerName of sortedModelNames) {
    const referenced = collectSchemaRefs(schemas[ownerName], document)
    for (const targetName of referenced) {
      if (targetName !== ownerName && index[targetName]) {
        index[targetName].models.push(ownerName)
      }
    }
  }

  return index
}

function collectSchemaRefs(root: unknown, document: OpenApiDocument): Set<string> {
  const found = new Set<string>()
  const visited = new Set<unknown>()
  const visitedPointers = new Set<string>()

  const walk = (node: unknown): void => {
    if (typeof node !== 'object' || node === null || visited.has(node)) {
      return
    }

    visited.add(node)

    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }

    if (isReference(node)) {
      if (node.$ref.startsWith(SCHEMA_REF_PREFIX)) {
        const raw = node.$ref.slice(SCHEMA_REF_PREFIX.length)
        const decoded = raw.replace(/~1/g, '/').replace(/~0/g, '~')
        if (decoded) {
          found.add(decoded)
        }
      } else if (node.$ref.startsWith('#/components/') && !visitedPointers.has(node.$ref)) {
        // Follow shared responses, requestBodies, parameters, and headers to
        // discover the component schemas they wrap.
        visitedPointers.add(node.$ref)
        const target = resolvePointer(document, node.$ref)
        if (target) {
          walk(target)
        }
      }
    }

    for (const [key, child] of Object.entries(node)) {
      if (key !== '$ref') {
        walk(child)
      }
    }
  }

  walk(root)
  return found
}
