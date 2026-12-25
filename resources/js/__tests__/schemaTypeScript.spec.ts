import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { LosslessNumber } from '@/lib/losslessJson'
import { buildFullTypeScriptDefinitions, schemaToTypeScript } from '@/lib/schemaTypeScript'
import { validateAgainstSchema } from '@/lib/schemaValidation'
import type { OpenApiDocument } from '@/types/openapi'

function compileDts(source: string): string[] {
  const virtualFile = '/virtual/api-types.d.ts'
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    types: [],
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
  }
  const defaultHost = ts.createCompilerHost(options)

  const originalGetSourceFile = defaultHost.getSourceFile.bind(defaultHost)
  const originalFileExists = defaultHost.fileExists.bind(defaultHost)
  const originalReadFile = defaultHost.readFile.bind(defaultHost)

  defaultHost.fileExists = (fileName) =>
    fileName === virtualFile ? true : originalFileExists(fileName)
  defaultHost.readFile = (fileName) =>
    fileName === virtualFile ? source : originalReadFile(fileName)
  defaultHost.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    if (fileName === virtualFile) {
      return ts.createSourceFile(fileName, source, languageVersion)
    }
    return originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
  }

  const program = ts.createProgram([virtualFile], options, defaultHost)

  return ts.getPreEmitDiagnostics(program).map((d) =>
    ts.flattenDiagnosticMessageText(d.messageText, '\n'),
  )
}

describe('schemaTypeScript', () => {
  it('compiles object arrays, nullable objects, $ref operation payloads, colliding component names, and multipart forms cleanly under TypeScript strict mode', () => {
    const doc: OpenApiDocument = {
      openapi: '3.1.0',
      info: { title: 'Browser TS Suite', version: '1.0.0' },
      components: {
        schemas: {
          UserList: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id'],
              properties: {
                id: { type: 'integer' },
                name: { type: 'string' },
              },
            },
          },
          MaybeUser: {
            type: ['object', 'null'],
            required: ['id'],
            properties: {
              id: { type: 'integer' },
            },
          },
          UserResource: {
            type: 'object',
            required: ['id'],
            properties: {
              id: { type: 'integer' },
            },
          },
          User_Resource: {
            type: 'object',
            required: ['uuid'],
            properties: {
              uuid: { type: 'string' },
            },
          },
          UpdateUserPayload: {
            type: 'object',
            required: ['email'],
            properties: {
              email: { type: 'string' },
            },
          },
        },
      },
      paths: {
        '/users/{id}': {
          put: {
            operationId: 'users.update',
            requestBody: {
              required: true,
              content: {
                'application/json; charset=utf-8': {
                  schema: { $ref: '#/components/schemas/UpdateUserPayload' },
                },
              },
            },
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/vnd.api+json': {
                    schema: { $ref: '#/components/schemas/User_Resource' },
                  },
                },
              },
            },
          },
        },
        '/users/avatar': {
          post: {
            operationId: 'users.uploadAvatar',
            requestBody: {
              required: true,
              content: {
                'multipart/form-data': {
                  schema: {
                    type: 'object',
                    required: ['avatar'],
                    properties: {
                      avatar: { type: 'string', format: 'binary' },
                      caption: { type: 'string' },
                    },
                  },
                },
              },
            },
            responses: {
              '204': { description: 'No Content' },
            },
          },
        },
      },
    }

    const dts = buildFullTypeScriptDefinitions(doc)

    expect(dts).toContain('export type UserList = {\n  id: number\n  name?: string\n}[]')
    expect(dts).not.toContain('export interface UserList')
    expect(dts).toContain('export type MaybeUser = {\n  id: number\n} | null')
    expect(dts).not.toContain('export interface MaybeUser')
    expect(dts).toContain('export interface UserResource {')
    expect(dts).toContain('export interface UserResource_2 {')
    expect(dts).toContain('export type UsersUpdateRequest = UpdateUserPayload')
    expect(dts).toContain('export type UsersUpdateResponse200 = UserResource_2')
    expect(dts).toContain('avatar: Blob | File')

    expect(compileDts(dts)).toEqual([])
  })

  it('handles recursive sibling $ref schemas and standalone schemaToTypeScript aliases without self-aliasing or exponential blowup', () => {
    const doc: OpenApiDocument = {
      openapi: '3.1.0',
      paths: {},
      components: {
        schemas: {
          TreeNode: {
            type: 'object',
            required: ['id'],
            properties: {
              id: { type: 'string' },
              left: {
                $ref: '#/components/schemas/TreeNode',
                description: 'Left child',
                nullable: true,
              } as unknown as OpenApiDocument['components'] extends undefined ? never : any,
              right: {
                $ref: '#/components/schemas/TreeNode',
                description: 'Right child',
                properties: {
                  weight: { type: 'number' },
                },
              } as any,
            },
          },
        },
      },
    }

    const full = buildFullTypeScriptDefinitions(doc)
    expect(full).toContain('left?: TreeNode | null')
    expect(compileDts(full)).toEqual([])

    // Same rootName as component -> no circular `export type TreeNode = TreeNode`.
    const direct = schemaToTypeScript({ $ref: '#/components/schemas/TreeNode' }, doc, 'TreeNode')
    expect(direct).not.toContain('export type TreeNode = TreeNode')
    expect(compileDts(direct)).toEqual([])

    // Distinct rootName -> emits alias `export type RootTree = TreeNode`.
    const aliased = schemaToTypeScript({ $ref: '#/components/schemas/TreeNode' }, doc, 'RootTree')
    expect(aliased).toContain('export type RootTree = TreeNode')
    expect(compileDts(aliased)).toEqual([])
  })

  it('preserves sibling properties alongside oneOf, renames Record/Array components, emits prefixItems tuples, and validates nested allOf/not/prefixItems/LosslessNumber', () => {
    const doc: OpenApiDocument = {
      openapi: '3.1.0',
      paths: {},
      components: {
        schemas: {
          Record: {
            type: 'object',
            properties: { id: { type: 'string' } },
          },
          Array: {
            type: 'object',
            properties: { count: { type: 'integer' } },
          },
          TaggedEvent: {
            type: 'object',
            required: ['event_id'],
            properties: {
              event_id: { type: 'string' },
            },
            oneOf: [
              { type: 'object', required: ['kind'], properties: { kind: { const: 'created' } } },
              { type: 'object', required: ['kind'], properties: { kind: { const: 'deleted' } } },
            ],
          },
          CoordinatePair: {
            type: 'array',
            prefixItems: [{ type: 'number' }, { type: 'number' }],
            items: false,
          } as any,
        },
      },
    }

    const dts = buildFullTypeScriptDefinitions(doc)
    expect(dts).toContain('export interface Record_2 {')
    expect(dts).toContain('export interface Array_2 {')
    expect(dts).toContain('event_id: string')
    expect(dts).toContain('kind: "created"')
    expect(dts).toContain('export type CoordinatePair = [number, number]')
    expect(compileDts(dts)).toEqual([])

    // Nested allOf preserves both pattern constraints (earlier member not lost).
    const nestedAllOf = {
      allOf: [
        {
          allOf: [
            { type: 'string', pattern: '^a' },
            { type: 'string', pattern: 'z$' },
          ],
        },
      ],
    }
    expect(validateAgainstSchema('bcdez', nestedAllOf, doc, 'request').map((i) => i.code)).toContain('pattern')
    expect(validateAgainstSchema('abcde', nestedAllOf, doc, 'request').map((i) => i.code)).toContain('pattern')
    expect(validateAgainstSchema('abcdz', nestedAllOf, doc, 'request')).toEqual([])

    // `not`, `prefixItems`, and `LosslessNumber` validation.
    expect(validateAgainstSchema('admin', { type: 'string', not: { const: 'admin' } } as any, doc, 'request')).toHaveLength(1)
    expect(validateAgainstSchema([1, 'two'], { type: 'array', prefixItems: [{ type: 'integer' }, { type: 'string' }], items: false } as any, doc, 'request')).toEqual([])
    expect(validateAgainstSchema([1, 'two', 3], { type: 'array', prefixItems: [{ type: 'integer' }, { type: 'string' }], items: false } as any, doc, 'request')).toHaveLength(1)
    expect(validateAgainstSchema(new LosslessNumber('9007199254740993'), { type: 'integer' }, doc, 'request')).toEqual([])
  })

  it('groups an intersection used as an array item or tuple rest element', () => {
    const tagged = {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
      oneOf: [{ $ref: '#/components/schemas/Extra' }],
    }
    const doc: OpenApiDocument = {
      openapi: '3.1.0',
      info: { title: 'Intersections', version: '1.0.0' },
      paths: {},
      components: {
        schemas: {
          Extra: { type: 'object', properties: { note: { type: 'string' } } },
          TaggedList: { type: 'array', items: tagged },
          TaggedTuple: { type: 'array', prefixItems: [{ type: 'number' }], items: tagged } as any,
        },
      },
    }

    const dts = buildFullTypeScriptDefinitions(doc)
    expect(dts).toContain('export type TaggedList = Array<{\n  id: string\n} & Extra>')
    expect(dts).toContain('export type TaggedTuple = [number, ...Array<{\n  id: string\n} & Extra>]')
    expect(compileDts(dts)).toEqual([])
  })
})
