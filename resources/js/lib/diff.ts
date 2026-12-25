import { collectOperations } from '@/lib/operations'
import type { DiffSeverity, SpecDiffChange, SpecDiffResult } from '@/types/diff'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

const SEVERITY_PRIORITY: Record<DiffSeverity, number> = {
  breaking: 3,
  additive: 2,
  cosmetic: 1,
}

/**
 * Matches a `SpecDiffChange` to an operation entry across both `SpecDiffer`
 * output (`operation: "GET /users", path: "/users.get.responses.200"`) and
 * method-only or path-item diff entries (`operation: "get", path: "/users"` or
 * `operation: null, path: "/users.parameters.id"`).
 */
export function changeMatchesOperation(change: SpecDiffChange, entry: OperationEntry): boolean {
  const methodLower = entry.method.toLowerCase()
  const path = entry.path
  const canonicalOperation = `${methodLower} ${path.toLowerCase()}`

  if (typeof change.operation === 'string') {
    const normalizedOperation = change.operation.trim().toLowerCase()

    if (normalizedOperation === canonicalOperation) {
      return true
    }

    if (normalizedOperation === methodLower) {
      return change.path === path || change.path.startsWith(`${path}.`)
    }

    return false
  }

  return change.path === path || change.path.startsWith(`${path}.`)
}

export function filterDiffForOperation(diff: SpecDiffResult, entry: OperationEntry): SpecDiffResult {
  const changes = diff.changes.filter((change) => changeMatchesOperation(change, entry))

  return {
    ...(diff.has_snapshot !== undefined ? { has_snapshot: diff.has_snapshot } : {}),
    has_breaking: changes.some((change) => change.severity === 'breaking'),
    changes,
  }
}

export function operationDiffSeverity(
  diff: SpecDiffResult | undefined,
  entry: OperationEntry,
): DiffSeverity | undefined {
  if (!diff || diff.changes.length === 0) {
    return undefined
  }

  let highest: DiffSeverity | undefined

  for (const change of diff.changes) {
    if (!changeMatchesOperation(change, entry)) {
      continue
    }

    if (!highest || SEVERITY_PRIORITY[change.severity] > SEVERITY_PRIORITY[highest]) {
      highest = change.severity
    }

    if (highest === 'breaking') {
      return 'breaking'
    }
  }

  return highest
}

export function findOperationForChange(
  document: OpenApiDocument | undefined,
  change: SpecDiffChange,
): OperationEntry | undefined {
  if (!document) {
    return undefined
  }

  return collectOperations(document).find((entry) => changeMatchesOperation(change, entry))
}
