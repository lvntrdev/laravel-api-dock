/**
 * Wraps an arbitrary-precision JSON integer (`|n| > Number.MAX_SAFE_INTEGER`)
 * so parsing and re-serializing JSON payloads in forms, response viewers,
 * secret blanking, and code samples never rounds 64-bit Snowflake/database IDs.
 */
export class LosslessNumber {
  public readonly raw: string

  constructor(raw: string) {
    this.raw = raw.trim()
  }

  valueOf(): number {
    return Number(this.raw)
  }

  toString(): string {
    return this.raw
  }
}

const JSON_TOKEN_OR_NUMBER =
  /"(?:\\.|[^"\\])*"|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/g

export function isUnsafeIntegerLiteral(literal: string): boolean {
  const trimmed = literal.trim()
  if (!/^-?\d+$/.test(trimmed)) {
    return false
  }

  const asNumber = Number(trimmed)
  return Number.isFinite(asNumber) && !Number.isSafeInteger(asNumber)
}

export function isLosslessPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && !(value instanceof LosslessNumber)
  )
}

export function parseFormJson(text: string): unknown {
  let hasUnsafe = false
  const guarded = text.replace(JSON_TOKEN_OR_NUMBER, (match, numGroup: string | undefined) => {
    if (numGroup !== undefined && isUnsafeIntegerLiteral(numGroup)) {
      hasUnsafe = true
      return `"${numGroup}"`
    }
    return match
  })

  const plain = JSON.parse(text) as unknown

  return hasUnsafe ? restoreLossless(plain, JSON.parse(guarded) as unknown) : plain
}

/**
 * The two parses differ only where a big integer was quoted: a number in one, a string in the
 * other. Comparing types needs no marker, so no user string or key can be mistaken for one.
 */
function restoreLossless(plain: unknown, guarded: unknown): unknown {
  if (typeof plain === 'number' && typeof guarded === 'string') {
    return new LosslessNumber(guarded)
  }

  if (typeof plain === 'object' && plain !== null) {
    const source = plain as Record<string, unknown>
    const target = guarded as Record<string, unknown>

    for (const key of Object.keys(source)) {
      target[key] = restoreLossless(source[key], target[key])
    }
  }

  return guarded
}

export function stringifyFormJson(value: unknown, space: number | null = 2): string {
  // A user string or key spelled like a slot adds a match, so the marker grows until only ours are left.
  for (let marker = '__APIDOCK_LOSSLESS_SLOT_'; ; marker += '_') {
    const tokens: string[] = []
    const json = JSON.stringify(replaceLosslessNodes(value, tokens, marker), null, space ?? undefined) ?? 'null'

    if (tokens.length === 0) {
      return json
    }

    const slots = new RegExp(`"${marker}(\\d+)"`, 'g')

    if (json.match(slots)?.length === tokens.length) {
      return json.replace(slots, (_full, idxStr: string) => tokens[Number(idxStr)])
    }
  }
}

function replaceLosslessNodes(value: unknown, tokens: string[], marker: string): unknown {
  if (value instanceof LosslessNumber) {
    const slot = tokens.length
    tokens.push(value.raw)
    return `${marker}${slot}`
  }

  if (Array.isArray(value)) {
    return value.map((item) => replaceLosslessNodes(item, tokens, marker))
  }

  if (isLosslessPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, replaceLosslessNodes(v, tokens, marker)]),
    )
  }

  return value
}
