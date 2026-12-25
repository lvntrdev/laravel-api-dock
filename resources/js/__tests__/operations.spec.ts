import { describe, expect, it } from 'vitest'

import { collectOperations } from '@/lib/operations'
import { operationParameters } from '@/lib/tryIt'
import type { OpenApiDocument } from '@/types/openapi'

const idRef = { $ref: '#/components/parameters/UserId' }

function documentWith(
  shared: unknown[],
  operation: unknown[],
): OpenApiDocument {
  return {
    openapi: '3.0.0',
    info: { title: 'T', version: '1' },
    paths: {
      '/users/{id}': {
        parameters: shared,
        get: { parameters: operation, responses: {} },
      },
    },
    components: {
      parameters: {
        UserId: {
          name: 'id',
          in: 'path',
          required: true,
          schema: { type: 'string', default: 'old-id' },
        },
      },
    },
  } as unknown as OpenApiDocument
}

const inlineId = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', default: 'new-id' },
}

describe('collectOperations parameter merge', () => {
  it('lets an operation-level inline parameter override a path-level $ref', () => {
    const [entry] = collectOperations(documentWith([idRef], [inlineId]))

    expect(entry.parameters).toHaveLength(1)
    expect(entry.parameters[0]).toBe(inlineId)
  })

  it('lets an operation-level $ref override a path-level inline parameter', () => {
    const [entry] = collectOperations(documentWith([inlineId], [idRef]))

    expect(entry.parameters).toHaveLength(1)
    expect(entry.parameters[0]).toEqual(idRef)
  })

  it('keeps a dangling $ref', () => {
    const dangling = { $ref: '#/components/parameters/Missing' }
    const [entry] = collectOperations(documentWith([dangling], [inlineId]))

    expect(entry.parameters).toHaveLength(2)
    expect(entry.parameters).toContainEqual(dangling)
  })

  it('keeps a path-level inline parameter that an operation-level $ref chain cannot replace', () => {
    // Consumers resolve one hop, so a ref to a ref must not displace the inline entry.
    const document = documentWith([inlineId], [{ $ref: '#/components/parameters/Alias' }])
    const parameters = (document.components as { parameters: Record<string, unknown> }).parameters
    parameters.Alias = idRef
    const [entry] = collectOperations(document)
    const editable = operationParameters(document, entry)

    expect(editable).toHaveLength(1)
    expect(editable[0].value).toBe('new-id')
  })

  it('surfaces a single editable parameter with the operation value', () => {
    const document = documentWith([idRef], [inlineId])
    const [entry] = collectOperations(document)
    const editable = operationParameters(document, entry)

    expect(editable).toHaveLength(1)
    expect(editable[0].name).toBe('id')
    expect(editable[0].value).toBe('new-id')
  })
})
