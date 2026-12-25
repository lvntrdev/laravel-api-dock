import { describe, expect, it } from 'vitest'

import { MAX_ISSUES, validateAgainstSchema } from '@/lib/schemaValidation'
import type { OpenApiDocument, SchemaObject } from '@/types/openapi'

// Expectations below come from JSON Schema 2020-12 / OpenAPI 3.0.3 / 3.1 semantics,
// not from the validator's source. Keywords the plan lists as out of scope are pinned
// as "passes", never as errors.
const document: OpenApiDocument = { openapi: '3.1.0', paths: {} }

function codes(value: unknown, schema: SchemaObject): string[] {
  return validateAgainstSchema(value, schema, document, 'request').map((issue) => issue.code)
}

function nest(levels: number, leaf: unknown): unknown {
  let value = leaf

  for (let level = 0; level < levels; level += 1) {
    value = { child: value }
  }

  return value
}

function nestedSchema(levels: number, leaf: SchemaObject): SchemaObject {
  let schema = leaf

  for (let level = 0; level < levels; level += 1) {
    schema = { type: 'object', properties: { child: schema } }
  }

  return schema
}

describe('integer vs number', () => {
  it('accepts a mathematically integral number as an integer', () => {
    // JSON Schema: 1.0 is an integer, and JSON has no separate float literal.
    expect(codes(1.0, { type: 'integer' })).toEqual([])
    expect(codes(JSON.parse('1.0'), { type: 'integer' })).toEqual([])
    expect(codes(1e2, { type: 'integer' })).toEqual([])
    expect(codes(-0, { type: 'integer' })).toEqual([])
  })

  it('rejects a fractional number as an integer and reports what arrived', () => {
    expect(validateAgainstSchema(1.5, { type: 'integer' }, document, 'request')).toEqual([
      { path: '', code: 'type', expected: 'integer', actual: 'number' },
    ])
  })

  it('accepts an integer wherever number is expected', () => {
    expect(codes(3, { type: 'number' })).toEqual([])
  })

  it('rejects numeric strings and booleans as numbers', () => {
    expect(codes('3', { type: 'integer' })).toEqual(['type'])
    expect(codes(true, { type: 'number' })).toEqual(['type'])
  })
})

describe('exclusive bounds, both dialects', () => {
  it('3.0 exclusiveMinimum: true makes minimum exclusive', () => {
    const schema: SchemaObject = { type: 'number', minimum: 5, exclusiveMinimum: true }

    expect(codes(5, schema)).toEqual(['exclusiveMinimum'])
    expect(codes(4.999, schema)).toEqual(['exclusiveMinimum'])
    expect(codes(5.0001, schema)).toEqual([])
  })

  it('3.0 exclusiveMinimum: false keeps minimum inclusive', () => {
    expect(codes(5, { minimum: 5, exclusiveMinimum: false })).toEqual([])
    expect(codes(4, { minimum: 5, exclusiveMinimum: false })).toEqual(['minimum'])
  })

  it('3.0 exclusiveMinimum: true without a minimum constrains nothing', () => {
    expect(codes(-1000, { type: 'number', exclusiveMinimum: true })).toEqual([])
  })

  it('3.1 exclusiveMinimum: 5 is the exclusive bound itself', () => {
    const schema: SchemaObject = { type: 'number', exclusiveMinimum: 5 }

    expect(codes(5, schema)).toEqual(['exclusiveMinimum'])
    expect(codes(5.0001, schema)).toEqual([])
    expect(codes(6, schema)).toEqual([])
  })

  it('3.1 exclusiveMinimum composes with an inclusive minimum', () => {
    // Both apply: the stricter one decides.
    expect(codes(6, { minimum: 5, exclusiveMinimum: 7 })).toEqual(['exclusiveMinimum'])
    expect(codes(4, { minimum: 5, exclusiveMinimum: 3 })).toEqual(['minimum'])
  })

  it('mirrors both dialects for the upper bound', () => {
    expect(codes(5, { maximum: 5, exclusiveMaximum: true })).toEqual(['exclusiveMaximum'])
    expect(codes(5, { maximum: 5, exclusiveMaximum: false })).toEqual([])
    expect(codes(5, { exclusiveMaximum: 5 })).toEqual(['exclusiveMaximum'])
    expect(codes(4.9999, { exclusiveMaximum: 5 })).toEqual([])
  })

  it('treats floating point multiples as multiples', () => {
    // 0.3 / 0.1 is 2.9999999999999996 in IEEE 754; JSON Schema means decimal arithmetic.
    expect(codes(0.3, { multipleOf: 0.1 })).toEqual([])
    expect(codes(0.35, { multipleOf: 0.1 })).toEqual(['multipleOf'])
  })
})

describe('string length in characters', () => {
  it('counts an astral emoji as one character, not two UTF-16 units', () => {
    expect('😀'.length).toBe(2)
    expect(codes('😀', { type: 'string', maxLength: 1 })).toEqual([])
    expect(codes('😀😀', { type: 'string', maxLength: 1 })).toEqual(['maxLength'])
    expect(codes('😀😀😀', { type: 'string', maxLength: 3 })).toEqual([])
  })

  it('applies minLength by code points too', () => {
    expect(codes('😀', { minLength: 2 })).toEqual(['minLength'])
    expect(codes('😀😀', { minLength: 2 })).toEqual([])
  })

  it('reports the code-point length as actual', () => {
    expect(validateAgainstSchema('😀😀😀', { maxLength: 2 }, document, 'request')).toEqual([
      { path: '', code: 'maxLength', expected: '2', actual: '3' },
    ])
  })

  it('counts combining sequences as their code points (not grapheme clusters)', () => {
    // JSON Schema defines length in characters = code points: "e" + U+0301 is two.
    expect(codes('é', { maxLength: 1 })).toEqual(['maxLength'])
    expect(codes('é', { maxLength: 2 })).toEqual([])
  })
})

describe('uniqueItems by deep equality', () => {
  const unique: SchemaObject = { type: 'array', uniqueItems: true }

  it('treats deep-equal objects as duplicates regardless of key order', () => {
    expect(codes([{ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }], unique)).toEqual(['uniqueItems'])
  })

  it('treats structurally different objects as distinct', () => {
    expect(codes([{ a: 1 }, { a: 2 }], unique)).toEqual([])
    expect(codes([{ a: { b: 1 } }, { a: { b: '1' } }], unique)).toEqual([])
  })

  it('keeps array order significant', () => {
    expect(codes([[1, 2], [2, 1]], unique)).toEqual([])
    expect(codes([[1, 2], [1, 2]], unique)).toEqual(['uniqueItems'])
  })

  it('does not conflate types that stringify alike', () => {
    expect(codes([1, '1', true, null], unique)).toEqual([])
    expect(codes([0, false], unique)).toEqual([])
  })

  it('points the issue at the second occurrence', () => {
    const [issue] = validateAgainstSchema([1, 2, 1], unique, document, 'request')

    expect(issue).toMatchObject({ code: 'uniqueItems', path: '[2]' })
  })

  it('is inert when uniqueItems is false or absent', () => {
    expect(codes([1, 1], { type: 'array', uniqueItems: false })).toEqual([])
    expect(codes([1, 1], { type: 'array' })).toEqual([])
  })
})

describe('nullable together with enum', () => {
  it('accepts null when nullable and the enum lists null', () => {
    expect(codes(null, { type: 'string', nullable: true, enum: ['a', null] })).toEqual([])
  })

  it('rejects null when the enum does not list it (OAS 3.0.3 clarification)', () => {
    // 3.0.3: nullable adds null to the TYPE only; enum "may disallow the use of null".
    expect(codes(null, { type: 'string', nullable: true, enum: ['a', 'b'] })).toEqual(['enum'])
  })

  it('still accepts enum members and rejects other strings', () => {
    const schema: SchemaObject = { type: 'string', nullable: true, enum: ['a', 'b', null] }

    expect(codes('a', schema)).toEqual([])
    expect(codes('c', schema)).toEqual(['enum'])
  })

  it('applies the same rule to 3.1 type arrays with null', () => {
    expect(codes(null, { type: ['string', 'null'], enum: ['a', 'b'] })).toEqual(['enum'])
    expect(codes(null, { type: ['string', 'null'], enum: ['a', null] })).toEqual([])
  })

  it('does not let nullable rescue a non-null wrong type', () => {
    expect(codes(1, { type: 'string', nullable: true, enum: ['a', null] })).toEqual(['type'])
  })
})

describe('additionalProperties as a schema', () => {
  const schema: SchemaObject = {
    type: 'object',
    properties: { id: { type: 'integer' } },
    additionalProperties: { type: 'string' },
  }

  it('applies only to undeclared keys', () => {
    expect(codes({ id: 1, note: 'x', tag: 'y' }, schema)).toEqual([])
  })

  it('does not apply the additional schema to a declared key', () => {
    // id is declared as integer; the string-only additional schema must not touch it.
    expect(codes({ id: 7 }, schema)).toEqual([])
  })

  it('still enforces the declared schema on declared keys', () => {
    expect(validateAgainstSchema({ id: 'x' }, schema, document, 'request')).toEqual([
      { path: 'id', code: 'type', expected: 'integer', actual: 'string' },
    ])
  })

  it('reports undeclared keys violating the additional schema at their path', () => {
    expect(validateAgainstSchema({ id: 1, count: 3 }, schema, document, 'request')).toEqual([
      { path: 'count', code: 'type', expected: 'string', actual: 'integer' },
    ])
  })

  it('addresses non-identifier keys with bracket notation', () => {
    const [issue] = validateAgainstSchema({ 'x-count': 3 }, schema, document, 'request')

    expect(issue.path).toBe('["x-count"]')
  })

  it('treats additionalProperties: true and absence as open', () => {
    expect(codes({ any: 1 }, { type: 'object', additionalProperties: true })).toEqual([])
    expect(codes({ any: 1 }, { type: 'object', properties: {} })).toEqual([])
  })

  it('flags only undeclared keys when additionalProperties is false', () => {
    const closed: SchemaObject = {
      type: 'object',
      properties: { id: { type: 'integer' } },
      additionalProperties: false,
    }

    expect(validateAgainstSchema({ id: 1, extra: 1 }, closed, document, 'request')).toEqual([
      { path: 'extra', code: 'additional' },
    ])
  })
})

describe('guards', () => {
  it('lets a 100-level nested value hit the depth cap without throwing', () => {
    const deep = nest(100, 'not-an-integer')
    const schema = nestedSchema(100, { type: 'integer' })

    expect(() => validateAgainstSchema(deep, schema, document, 'request')).not.toThrow()
    // The violation sits below the cap, so it is not seen (documented: deeper values pass).
    expect(validateAgainstSchema(deep, schema, document, 'request')).toEqual([])
  })

  it('still reports a violation that sits within the cap', () => {
    const shallow = nest(5, 'not-an-integer')
    const schema = nestedSchema(5, { type: 'integer' })

    expect(validateAgainstSchema(shallow, schema, document, 'request')).toEqual([
      { path: 'child.child.child.child.child', code: 'type', expected: 'integer', actual: 'string' },
    ])
  })

  it('survives a 100-level value against a self-referencing schema', () => {
    const recursive: OpenApiDocument = {
      openapi: '3.1.0',
      paths: {},
      components: {
        schemas: {
          Node: { type: 'object', properties: { child: { $ref: '#/components/schemas/Node' } } },
        },
      },
    }

    expect(() =>
      validateAgainstSchema(nest(100, 1), { $ref: '#/components/schemas/Node' }, recursive, 'request'),
    ).not.toThrow()
  })

  it('survives a 100-level array nest', () => {
    let value: unknown = 'x'
    let schema: SchemaObject = { type: 'integer' }

    for (let level = 0; level < 100; level += 1) {
      value = [value]
      schema = { type: 'array', items: schema }
    }

    expect(() => validateAgainstSchema(value, schema, document, 'request')).not.toThrow()
  })

  it('caps collected issues at 50', () => {
    expect(MAX_ISSUES).toBe(50)

    const many = Array.from({ length: 120 }, () => 'x')
    const issues = validateAgainstSchema(many, { type: 'array', items: { type: 'integer' } }, document, 'request')

    expect(issues).toHaveLength(50)
    expect(issues[0].path).toBe('[0]')
    expect(issues[49].path).toBe('[49]')
  })

  it('caps at 50 across a wide object with many required fields', () => {
    const required = Array.from({ length: 80 }, (_, index) => `field${index}`)
    const issues = validateAgainstSchema({}, { type: 'object', required }, document, 'request')

    expect(issues).toHaveLength(50)
  })

  it('reports fewer than 50 issues untouched', () => {
    const issues = validateAgainstSchema(['x', 'y', 'z'], { items: { type: 'integer' } }, document, 'request')

    expect(issues).toHaveLength(3)
  })

  it('returns no issues for a missing schema', () => {
    expect(validateAgainstSchema({ a: 1 }, undefined, document, 'request')).toEqual([])
    expect(validateAgainstSchema({ a: 1 }, null, document, 'request')).toEqual([])
    expect(validateAgainstSchema({ a: 1 }, { $ref: '#/missing' }, document, 'request')).toEqual([])
  })
})

describe('not and prefixItems keywords', () => {
  it('enforces not negation and positional prefixItems tuple schemas', () => {
    expect(codes('a string', { not: { type: 'string' } })).toEqual(['variant'])
    expect(codes(42, { not: { type: 'string' } })).toEqual([])
    expect(codes(['not an integer'], { type: 'array', prefixItems: [{ type: 'integer' }] })).toEqual(['type'])
    expect(codes([7], { type: 'array', prefixItems: [{ type: 'integer' }] })).toEqual([])
  })

  it('applies not to a null the type allows', () => {
    expect(codes(null, { type: ['string', 'null'], not: { type: 'null' } })).toEqual(['variant'])
    expect(codes(null, { type: 'string', nullable: true, not: { const: 'reserved' } })).toEqual([])
  })
})

describe('out-of-scope keywords pass silently', () => {
  it.each<[string, SchemaObject, unknown]>([
    ['if/then/else', { if: { type: 'string' }, then: { minLength: 10 } }, 'short'],
    ['dependentRequired', { type: 'object', dependentRequired: { a: ['b'] } }, { a: 1 }],
    ['unevaluatedProperties', { type: 'object', unevaluatedProperties: false }, { extra: 1 }],
  ])('%s is not enforced', (_name, schema, value) => {
    expect(codes(value, schema)).toEqual([])
  })
})
