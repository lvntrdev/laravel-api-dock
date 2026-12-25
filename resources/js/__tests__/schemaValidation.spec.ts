import { describe, expect, it } from 'vitest'

import { MAX_ISSUES, responseSchemaFor, validateAgainstSchema } from '@/lib/schemaValidation'
import type { OpenApiDocument, OperationObject, SchemaObject } from '@/types/openapi'

const document: OpenApiDocument = {
  openapi: '3.1.0',
  paths: {},
  components: {
    schemas: {
      Base: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'integer' } },
      },
      Named: {
        allOf: [
          { $ref: '#/components/schemas/Base' },
          { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
        ],
      },
      Node: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          child: { $ref: '#/components/schemas/Node' },
        },
      },
      Loop: { oneOf: [{ $ref: '#/components/schemas/Loop' }] },
      Item: { type: 'object', properties: { id: { type: 'string' } } },
    },
    responses: {
      NotFound: {
        description: 'Missing',
        content: { 'application/json': { schema: { type: 'object', properties: { message: { type: 'string' } } } } },
      },
    },
  },
}

function check(value: unknown, schema: SchemaObject, direction: 'request' | 'response' = 'request') {
  return validateAgainstSchema(value, schema, document, direction)
}

function codes(value: unknown, schema: SchemaObject) {
  return check(value, schema).map((issue) => issue.code)
}

describe('validateAgainstSchema — types', () => {
  it('reports the expected and actual type names', () => {
    expect(check('x', { type: 'integer' })).toEqual([
      { path: '', code: 'type', expected: 'integer', actual: 'string' },
    ])
    expect(check(1.5, { type: 'integer' })).toEqual([
      { path: '', code: 'type', expected: 'integer', actual: 'number' },
    ])
    expect(check(3, { type: 'integer' })).toEqual([])
    expect(check(3, { type: 'number' })).toEqual([])
    expect(codes(true, { type: 'boolean' })).toEqual([])
    expect(check([], { type: 'object' })[0]).toMatchObject({ expected: 'object', actual: 'array' })
    expect(check({}, { type: 'array' })[0]).toMatchObject({ expected: 'array', actual: 'object' })
    expect(check(false, { type: 'string' })[0]).toMatchObject({ actual: 'boolean' })
  })

  it('treats 3.0 nullable and 3.1 null type arrays alike', () => {
    expect(check(null, { type: 'string', nullable: true })).toEqual([])
    expect(check(null, { type: ['string', 'null'] })).toEqual([])
    expect(check('a', { type: ['string', 'null'] })).toEqual([])
    expect(check(null, { type: 'string' })).toEqual([
      { path: '', code: 'type', expected: 'string', actual: 'null' },
    ])
    expect(check(1, { type: 'string', nullable: true })[0]).toMatchObject({ expected: 'string | null' })
    expect(check(1, { type: ['string', 'null'] })[0]).toMatchObject({ expected: 'string | null' })
  })
})

describe('validateAgainstSchema — objects', () => {
  it('reports missing required properties at their path', () => {
    const schema: SchemaObject = {
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string' } },
    }

    expect(check({ name: 'a' }, schema)).toEqual([])
    expect(check({}, schema)).toEqual([{ path: 'name', code: 'required' }])
  })

  it('skips readOnly required properties on requests only', () => {
    const schema: SchemaObject = {
      type: 'object',
      required: ['id', 'password'],
      properties: {
        id: { type: 'integer', readOnly: true },
        password: { type: 'string', writeOnly: true },
      },
    }

    expect(check({ password: 'x' }, schema, 'request')).toEqual([])
    expect(check({}, schema, 'request')).toEqual([{ path: 'password', code: 'required' }])
    expect(check({ id: 1 }, schema, 'response')).toEqual([])
    expect(check({}, schema, 'response')).toEqual([{ path: 'id', code: 'required' }])
  })

  it('rejects additional properties when closed and validates the schema form', () => {
    const closed: SchemaObject = { type: 'object', properties: { a: {} }, additionalProperties: false }
    expect(check({ a: 1 }, closed)).toEqual([])
    expect(check({ a: 1, b: 2 }, closed)).toEqual([{ path: 'b', code: 'additional' }])

    const map: SchemaObject = { type: 'object', additionalProperties: { type: 'integer' } }
    expect(check({ x: 1 }, map)).toEqual([])
    expect(check({ x: 'no' }, map)[0]).toMatchObject({ path: 'x', code: 'type' })
  })

  it('builds dot/bracket paths through nested objects and arrays', () => {
    const schema: SchemaObject = {
      type: 'object',
      properties: {
        data: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { $ref: '#/components/schemas/Item' } },
            'odd-key': { type: 'string' },
          },
        },
      },
    }

    expect(check({ data: { items: [{ id: 'a' }, { id: 'b' }, { id: 3 }], 'odd-key': 1 } }, schema)).toEqual([
      { path: 'data.items[2].id', code: 'type', expected: 'string', actual: 'integer' },
      { path: 'data["odd-key"]', code: 'type', expected: 'string', actual: 'integer' },
    ])
  })

  it('resolves $ref and allOf through the shared resolver', () => {
    const schema = { $ref: '#/components/schemas/Named' }
    expect(validateAgainstSchema({ id: 1, name: 'n' }, schema, document, 'request')).toEqual([])
    expect(validateAgainstSchema({ id: 'x' }, schema, document, 'request')).toEqual([
      { path: 'name', code: 'required' },
      { path: 'id', code: 'type', expected: 'integer', actual: 'string' },
    ])
  })
})

describe('validateAgainstSchema — allOf members', () => {
  it('holds every allOf member, not only the last one merged, including overlapping properties', () => {
    const schema: SchemaObject = { allOf: [{ minLength: 5 }, { minLength: 2 }] }

    expect(check('abc', schema)).toEqual([
      { path: '', code: 'minLength', expected: '5', actual: '3' },
    ])
    expect(codes('abcdef', schema)).toEqual([])

    // Overlapping property refinement across allOf members preserves both members' constraints.
    const propAllOf: SchemaObject = {
      allOf: [
        { type: 'object', properties: { slug: { type: 'string', maxLength: 8 } } },
        { type: 'object', properties: { slug: { minLength: 4 } } },
      ],
    }
    expect(codes({ slug: 'ab' }, propAllOf)).toEqual(['minLength'])
    expect(codes({ slug: 'abcdefghijk' }, propAllOf)).toEqual(['maxLength'])
    expect(codes({ slug: 'valid' }, propAllOf)).toEqual([])

    // Rejects values matching more than one oneOf branch while allowing anyOf double matches.
    const overlappingBranches = [
      { type: 'number', minimum: 0 },
      { type: 'integer', maximum: 10 },
    ] as SchemaObject[]
    expect(codes(5, { oneOf: overlappingBranches })).toEqual(['variant'])
    expect(codes(5.5, { oneOf: overlappingBranches })).toEqual([])
    expect(codes(5, { anyOf: overlappingBranches })).toEqual([])

    // A member alone does not see its siblings' properties, so it raises no additional/required.
    expect(codes({ a: 1, b: 2 }, {
      allOf: [
        { type: 'object', required: ['a'], properties: { a: { type: 'integer' } }, additionalProperties: false },
        { type: 'object', properties: { b: { type: 'integer' } } },
      ],
    })).toEqual([])
  })

  it('checks members shallowly, so a recursive allOf stays linear in depth', () => {
    const recursive: OpenApiDocument = {
      openapi: '3.1.0',
      paths: {},
      components: {
        schemas: {
          Tree: {
            allOf: [
              { type: 'object', properties: { child: { $ref: '#/components/schemas/Tree' } } },
              { type: 'object', properties: { label: { type: 'string' } } },
            ],
          },
        },
      },
    }
    let value: Record<string, unknown> = { label: 'leaf' }

    for (let level = 0; level < 40; level++) {
      value = { label: `level-${level}`, child: value }
    }

    const startedAt = performance.now()
    const issues = validateAgainstSchema(value, { $ref: '#/components/schemas/Tree' }, recursive, 'request')

    expect(issues).toEqual([])
    expect(performance.now() - startedAt).toBeLessThan(500)
  })

  it('checks variants and members for an allowed null, widening only their type', () => {
    expect(codes(null, { nullable: true, oneOf: [{ enum: ['a'] }, { enum: ['b'] }] })).toEqual(['variant'])
    expect(codes(null, { nullable: true, allOf: [{ enum: ['a'] }, { enum: ['b', null] }] })).toEqual(['enum'])
    expect(codes(null, { nullable: true, allOf: [{ $ref: '#/components/schemas/Item' }] })).toEqual([])
    expect(codes(null, { nullable: true, oneOf: [{ type: 'string' }, { type: 'integer' }] })).toEqual([])
  })
})

describe('validateAgainstSchema — scalars and arrays', () => {
  it('checks enum and const', () => {
    expect(codes('a', { enum: ['a', 'b'] })).toEqual([])
    expect(check('c', { enum: ['a', 'b'] })).toEqual([
      { path: '', code: 'enum', expected: '"a" | "b"', actual: '"c"' },
    ])
    expect(codes({ b: 1, a: 2 }, { const: { a: 2, b: 1 } })).toEqual([])
    expect(codes(2, { const: 1 })).toEqual(['const'])
  })

  it('checks minimum and maximum', () => {
    expect(codes(5, { minimum: 5, maximum: 5 })).toEqual([])
    expect(codes(4, { minimum: 5 })).toEqual(['minimum'])
    expect(codes(6, { maximum: 5 })).toEqual(['maximum'])
  })

  it('checks the 3.0 boolean exclusive bounds', () => {
    expect(codes(6, { minimum: 5, exclusiveMinimum: true })).toEqual([])
    expect(codes(5, { minimum: 5, exclusiveMinimum: true })).toEqual(['exclusiveMinimum'])
    expect(codes(4, { maximum: 5, exclusiveMaximum: true })).toEqual([])
    expect(codes(5, { maximum: 5, exclusiveMaximum: true })).toEqual(['exclusiveMaximum'])
    expect(codes(5, { minimum: 5, exclusiveMinimum: false })).toEqual([])
  })

  it('checks the 3.1 numeric exclusive bounds', () => {
    expect(codes(6, { exclusiveMinimum: 5 })).toEqual([])
    expect(codes(5, { exclusiveMinimum: 5 })).toEqual(['exclusiveMinimum'])
    expect(codes(4, { exclusiveMaximum: 5 })).toEqual([])
    expect(codes(5, { exclusiveMaximum: 5 })).toEqual(['exclusiveMaximum'])
  })

  it('checks multipleOf with float tolerance', () => {
    expect(codes(10, { multipleOf: 5 })).toEqual([])
    expect(codes(0.3, { multipleOf: 0.1 })).toEqual([])
    expect(codes(7, { multipleOf: 5 })).toEqual(['multipleOf'])
  })

  it('keeps multipleOf exact for large quotients', () => {
    expect(codes(1000000000.5, { multipleOf: 1 })).toEqual(['multipleOf'])
    expect(codes(123456789.012, { multipleOf: 0.01 })).toEqual(['multipleOf'])
    expect(codes(19.99, { multipleOf: 0.01 })).toEqual([])
    expect(codes(19999999999.99, { multipleOf: 0.01 })).toEqual([])
  })

  it('counts string length in code points', () => {
    expect(codes('😀😀', { maxLength: 2 })).toEqual([])
    expect(check('😀😀😀', { maxLength: 2 })).toEqual([
      { path: '', code: 'maxLength', expected: '2', actual: '3' },
    ])
    expect(codes('😀', { minLength: 1 })).toEqual([])
    expect(codes('', { minLength: 1 })).toEqual(['minLength'])
  })

  it('checks pattern and skips an invalid regex', () => {
    expect(codes('abc', { pattern: '^[a-z]+$' })).toEqual([])
    expect(codes('ABC', { pattern: '^[a-z]+$' })).toEqual(['pattern'])
    expect(codes('anything', { pattern: '(?<!' })).toEqual([])
    expect(codes('anything', { pattern: '(?i)abc' })).toEqual([])
  })

  it('checks array size, uniqueness and items', () => {
    expect(codes([1, 2], { minItems: 2, maxItems: 2 })).toEqual([])
    expect(codes([1], { minItems: 2 })).toEqual(['minItems'])
    expect(codes([1, 2, 3], { maxItems: 2 })).toEqual(['maxItems'])
    expect(codes([{ a: 1 }, { b: 1 }], { uniqueItems: true })).toEqual([])
    expect(check([1, 2, 1], { uniqueItems: true })).toEqual([{ path: '[2]', code: 'uniqueItems', actual: '1' }])
    expect(codes([1, 2], { items: { type: 'integer' } })).toEqual([])
    expect(check([1, 'x'], { items: { type: 'integer' } })[0]).toMatchObject({ path: '[1]', code: 'type' })
  })

  it('checks the light formats and passes unknown ones', () => {
    const passing: Array<[string, string]> = [
      ['date-time', '2024-01-31T10:20:30Z'],
      ['date-time', '2024-01-31T10:20:30.123+03:00'],
      ['date', '2024-02-29'],
      ['email', 'user@example.com'],
      ['uuid', '123e4567-e89b-12d3-a456-426614174000'],
      ['uri', 'https://example.com/path?q=1'],
      ['hostname', '%%% not checked %%%'],
    ]
    const failing: Array<[string, string]> = [
      ['date-time', '2024-01-31'],
      ['date', '2023-02-29'],
      ['email', 'not-an-email'],
      ['uuid', '1234'],
      ['uri', 'example.com'],
    ]

    for (const [format, value] of passing) {
      expect(codes(value, { type: 'string', format }), `${format} ${value}`).toEqual([])
    }

    for (const [format, value] of failing) {
      expect(check(value, { type: 'string', format }), `${format} ${value}`).toEqual([
        { path: '', code: 'format', expected: format, actual: value },
      ])
    }
  })
})

describe('validateAgainstSchema — unions and guards', () => {
  it('collapses failing oneOf/anyOf branches into one variant issue', () => {
    const schema: SchemaObject = {
      oneOf: [
        { type: 'object', required: ['a'], properties: { a: { type: 'string' } } },
        { type: 'object', required: ['b'], properties: { b: { type: 'integer' } } },
      ],
    }

    expect(check({ a: 'x' }, schema)).toEqual([])
    expect(check({ b: 1 }, schema)).toEqual([])
    expect(check({ c: true }, schema)).toEqual([{ path: '', code: 'variant', actual: 'object' }])
    expect(check(1, { anyOf: [{ type: 'string' }, { type: 'boolean' }] })).toEqual([
      { path: '', code: 'variant', actual: 'integer' },
    ])
    expect(check('x', { anyOf: [{ type: 'string' }, { type: 'boolean' }] })).toEqual([])
  })

  it('terminates on self-referencing schemas', () => {
    const deep = { label: 'a', child: { label: 'b', child: { label: 3 } } }
    expect(validateAgainstSchema(deep, { $ref: '#/components/schemas/Node' }, document, 'response')).toEqual([
      { path: 'child.child.label', code: 'type', expected: 'string', actual: 'integer' },
    ])
    expect(validateAgainstSchema('x', { $ref: '#/components/schemas/Loop' }, document, 'response')).toEqual([])
  })

  it('lets values deeper than the depth cap pass', () => {
    let value: unknown = 'leaf'
    for (let index = 0; index < 80; index += 1) {
      value = [value]
    }

    const schema: SchemaObject = { type: 'array', items: { $ref: '#/components/schemas/Nested' } }
    const nested: OpenApiDocument = {
      ...document,
      components: { schemas: { Nested: { anyOf: [{ type: 'array', items: { $ref: '#/components/schemas/Nested' } }, { type: 'integer' }] } } },
    }

    expect(validateAgainstSchema(value, schema, nested, 'request')).toEqual([])
  })

  it('caps the issue list and ignores an unresolvable schema', () => {
    const many = Array.from({ length: 200 }, () => 'x')
    expect(check(many, { items: { type: 'integer' } })).toHaveLength(MAX_ISSUES)
    expect(validateAgainstSchema(1, { $ref: '#/components/schemas/Missing' }, document, 'request')).toEqual([])
    expect(validateAgainstSchema(1, undefined, document, 'request')).toEqual([])
    expect(validateAgainstSchema(1, null, document, 'request')).toEqual([])
  })
})

describe('responseSchemaFor', () => {
  const ok = { type: 'object', properties: { ok: { type: 'boolean' } } }
  const range = { type: 'object', properties: { range: { type: 'boolean' } } }
  const fallback = { type: 'object', properties: { error: { type: 'string' } } }
  const operation: OperationObject = {
    responses: {
      '200': { description: 'OK', content: { 'application/json': { schema: ok } } },
      '2XX': { description: 'Range', content: { 'application/problem+json': { schema: range } } },
      '404': { $ref: '#/components/responses/NotFound' },
      '204': { description: 'Empty' },
      '415': { description: 'Text', content: { 'text/plain': { schema: { type: 'string' } } } },
      default: { description: 'Error', content: { 'application/json; charset=utf-8': { schema: fallback } } },
    },
  }

  it('prefers the exact status code', () => {
    expect(responseSchemaFor(document, operation, 200)).toBe(ok)
  })

  it('falls back to the NXX range, then default', () => {
    expect(responseSchemaFor(document, operation, 201)).toBe(range)
    expect(responseSchemaFor(document, operation, 500)).toBe(fallback)
  })

  it('follows a referenced response object', () => {
    expect(responseSchemaFor(document, operation, 404)).toMatchObject({ properties: { message: { type: 'string' } } })
  })

  it('returns null without a JSON media type or a matching response', () => {
    expect(responseSchemaFor(document, operation, 204)).toBeNull()
    expect(responseSchemaFor(document, operation, 415)).toBeNull()
    expect(responseSchemaFor(document, { responses: { '200': { description: 'x' } } }, 500)).toBeNull()
    expect(responseSchemaFor(document, {}, 200)).toBeNull()
  })
})
