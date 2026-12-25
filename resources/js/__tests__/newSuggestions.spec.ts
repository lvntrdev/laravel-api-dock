import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'

import CommandPalette from '@/components/CommandPalette.vue'
import ModelsPanel from '@/components/ModelsPanel.vue'
import SettingsPanel from '@/components/SettingsPanel.vue'
import TryItPanel from '@/components/TryItPanel.vue'
import { auditDocumentClient } from '@/lib/clientAudit'
import { buildFullLlmsTxt, buildPostmanCollection } from '@/lib/collectionExport'
import { parseCurlForOperation } from '@/lib/curlImport'
import { buildModelUsageIndex } from '@/lib/modelUsage'
import { encodeOperationHash, encodeViewHash, parseAppHash } from '@/lib/operations'
import { buildFullTypeScriptDefinitions } from '@/lib/schemaTypeScript'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

const richDoc: OpenApiDocument = {
  openapi: '3.1.0',
  info: {
    title: 'Commerce API',
    version: '2.1.0',
    description: 'Order & customer endpoints.',
  },
  servers: [{ url: 'https://shop.test/api' }],
  components: {
    parameters: {
      OrderIdParam: {
        name: 'id',
        in: 'path',
        required: true,
        schema: { type: 'integer' },
      },
    },
    schemas: {
      Money: {
        type: 'object',
        required: ['amount', 'currency'],
        properties: {
          amount: { type: 'number' },
          currency: { type: 'string' },
        },
      },
      OrderResource: {
        type: 'object',
        required: ['id', 'total'],
        properties: {
          id: { type: 'integer' },
          total: { $ref: '#/components/schemas/Money' },
        },
      },
      UnusedDraft: {
        type: 'object',
        properties: { note: { type: 'string' } },
      },
    },
  },
  paths: {
    '/v1/orders/{id}': {
      parameters: [{ $ref: '#/components/parameters/OrderIdParam' } as never],
      patch: {
        operationId: 'updateOrder',
        tags: ['Orders', 'Admin'],
        summary: 'Update an order',
        deprecated: true,
        'x-ai-hint': 'Send only changed fields.',
        'x-ai-pitfalls': [{ order: 1, text: 'Paid orders cannot change currency.' }],
        'x-ai-tool': { enabled: true, name: 'save_order' },
        'x-api-dock-features': {
          auth: 'sanctum',
          scopes: ['orders:write'],
          deprecated: true,
        },
        'x-ai-examples': [
          {
            name: 'Valid combined param + body',
            request: { id: '42', status: 'shipped' },
            response: { id: 42, total: { amount: 99.5, currency: 'TRY' } },
          },
        ],
        'x-api-dock-changelog': [
          { date: '2026-12-20', summary: 'Currency locked after capture.', breaking: true },
        ],
        parameters: [
          { name: 'X-Tenant', in: 'header', required: false, schema: { type: 'string' } },
          { name: 'include', in: 'query', required: false, schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/vnd.api+json': {
              schema: {
                type: 'object',
                required: ['status'],
                additionalProperties: false,
                properties: {
                  status: { type: 'string', enum: ['pending', 'shipped'] },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Updated order',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/OrderResource' },
              },
            },
          },
        },
      },
      post: {
        operationId: 'duplicateOrderTool',
        tags: ['Orders'],
        summary: 'Duplicate tool name endpoint',
        'x-ai-hint': 'Clones an order.',
        'x-ai-tool': { enabled: true, name: 'save_order' },
        'x-ai-examples': [
          {
            name: 'Broken body hidden behind valid path param',
            request: { id: '42', status: 999 },
            response: { id: 42, total: { amount: 10, currency: 'USD' } },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/OrderResource' },
              },
            },
          },
        },
      },
    },
  },
}

describe('Parity fixes & new DX features', () => {
  it('renders full llms.txt parity with first-tag deduplication, deep $ref inlining, scopes, examples and changelog', () => {
    const txt = buildFullLlmsTxt(richDoc)

    expect(txt).toContain('# Commerce API (2.1.0)')
    expect(txt).toContain('**Authentication:** Required (sanctum) (scopes: orders:write)')
    expect(txt).toContain('**Deprecated:** Yes')
    expect(txt).toContain('#### Examples')
    expect(txt).toContain('##### Valid combined param + body')
    expect(txt).toContain('#### Changelog')
    expect(txt).toContain('- 2026-12-20 — Currency locked after capture. **Breaking**')
    // Nested Money $ref inside OrderResource is inlined rather than left as raw "$ref".
    expect(txt).toContain('"currency"')
    expect(txt).not.toContain('"$ref"')
    // Multi-tag operation (`['Orders', 'Admin']`) appears only once under its first tag.
    expect(txt.match(/### PATCH \/v1\/orders\/\{id\}/g)).toHaveLength(1)
  })

  it('exports the declared vendor JSON media type as the Postman Content-Type', () => {
    const folders = buildPostmanCollection(richDoc).item as Array<{ name: string, item: Array<Record<string, any>> }>
    const folder = folders.find(({ name }) => name === 'Orders')
    const contentTypes = Object.fromEntries(folder!.item.map(({ request }) => [
      request.method,
      request.header.filter((header: { key: string }) => header.key === 'Content-Type')
        .map((header: { value: string }) => header.value),
    ]))

    expect(contentTypes).toEqual({
      PATCH: ['application/vnd.api+json'],
      POST: ['application/json'],
    })
  })

  it('catches duplicate MCP tool names and validates parameter+body split AiExample requests in clientAudit', () => {
    const report = auditDocumentClient(richDoc)

    const codes = report.issues.map((issue) => `${issue.operation.method}:${issue.code}`)
    // `collectOperations` walks HTTP_METHODS (`post` then `patch`), so `post` registers
    // `save_order` first and `patch` flags `duplicate_tool_name`; `patch`'s combined
    // `{ id: '42', status: 'shipped' }` passes, while `post`'s `status: 999` fails.
    expect(codes).not.toContain('patch:example_request_invalid')
    expect(codes).toContain('patch:duplicate_tool_name')
    expect(codes).toContain('post:example_request_invalid')
  })

  it('computes reverse model references, renders clickable operation chips in ModelsPanel, and builds full .d.ts', async () => {
    const usage = buildModelUsageIndex(richDoc)
    expect(usage.OrderResource.operations).toHaveLength(2)
    expect(usage.Money.models).toEqual(['OrderResource'])
    expect(usage.UnusedDraft.operations).toHaveLength(0)

    const selected: OperationEntry[] = []
    const panel = mount(ModelsPanel, {
      props: {
        document: richDoc,
        onSelect: (op: OperationEntry) => selected.push(op),
      },
    })

    // Money is referenced by OrderResource; OrderResource is used by PATCH/POST /v1/orders/{id}.
    expect(panel.text()).toContain('OrderResource')
    await panel.findAll('summary')[1]!.trigger('click')
    const opButtons = panel.findAll('[data-testid="model-used-by-operation"]')
    expect(opButtons.length).toBeGreaterThan(0)
    await opButtons[0]!.trigger('click')
    expect(selected).toHaveLength(1)

    const dts = buildFullTypeScriptDefinitions(richDoc)
    expect(dts).toContain('export interface Money')
    expect(dts).toContain('export interface OrderResource')
    expect(dts).toContain('export interface ApiDockOperations')
    expect(dts).toContain('"PATCH /v1/orders/{id}"')
  })

  it('encodes and parses deep-link URL hashes for views, models, operation tabs and multi-API', () => {
    const opHash = encodeOperationHash('patch:/v1/orders/{id}', { tab: 'try-it', api: 'v2' })
    expect(parseAppHash(opHash)).toEqual({
      view: 'operation',
      operationKey: 'patch:/v1/orders/{id}',
      tab: 'try-it',
      api: 'v2',
    })

    const modelHash = encodeViewHash('models', { model: 'OrderResource', api: 'v2' })
    expect(parseAppHash(modelHash)).toEqual({
      view: 'models',
      model: 'OrderResource',
      api: 'v2',
    })
  })

  it('imports curl commands into TryItPanel while stripping Authorization and secret headers', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ profiles: [] }), { status: 200 })))

    const patchEntry: OperationEntry = {
      key: 'patch:/v1/orders/{id}',
      method: 'patch',
      path: '/v1/orders/{id}',
      operation: richDoc.paths!['/v1/orders/{id}']!.patch!,
      parameters: [
        ...(richDoc.paths!['/v1/orders/{id}']!.parameters ?? []),
        ...(richDoc.paths!['/v1/orders/{id}']!.patch!.parameters ?? []),
      ],
    }

    const curl = [
      'curl -X PATCH "https://shop.test/api/v1/orders/77?include=items" \\',
      '  -H "Authorization: Bearer super-secret-jwt" \\',
      '  -H "X-Tenant: acme-tr" \\',
      '  -d \'{"status":"shipped"}\'',
    ].join('\n')

    const parsed = parseCurlForOperation(curl, richDoc, patchEntry)
    expect(parsed).not.toBeNull()
    expect(parsed?.method).toBe('PATCH')
    expect(parsed?.parameters).toEqual({
      'path:id': '77',
      'query:include': 'items',
      'header:X-Tenant': 'acme-tr',
    })
    expect(JSON.stringify(parsed?.parameters)).not.toContain('super-secret-jwt')
    expect(parsed?.body).toContain('"status": "shipped"')

    const wrapper = mount(TryItPanel, {
      props: {
        document: richDoc,
        operation: patchEntry,
        baseUrl: '/api-dock',
        csrfToken: 'csrf',
      },
      attachTo: window.document.body,
    })

    await wrapper.get('[data-testid="open-curl-import"]').trigger('click')
    const textarea = window.document.body.querySelector<HTMLTextAreaElement>(
      '[data-testid="curl-import-textarea"]',
    )
    expect(textarea).not.toBeNull()
    textarea!.value = curl
    textarea!.dispatchEvent(new Event('input'))

    const form = window.document.body.querySelector<HTMLFormElement>('.curl-import-form')
    form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await wrapper.vm.$nextTick()

    expect((wrapper.get('[data-testid="parameter-path-id"]').element as HTMLInputElement).value).toBe('77')
    expect((wrapper.get('[data-testid="parameter-query-include"]').element as HTMLInputElement).value).toBe('items')
    wrapper.unmount()
    vi.unstubAllGlobals()
  })

  it('navigates CommandPalette with keyboard and renders .mcp.json snippet in SettingsPanel', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ profiles: [] }), { status: 200 })))

    const chosen: OperationEntry[] = []
    const palette = mount(CommandPalette, {
      props: {
        open: true,
        document: richDoc,
        hasLiveDiff: true,
        onSelectOperation: (op: OperationEntry) => chosen.push(op),
      },
      attachTo: window.document.body,
    })

    const input = window.document.body.querySelector<HTMLInputElement>(
      '[data-testid="command-palette-input"]',
    )
    expect(input).not.toBeNull()
    input!.value = 'Update an order'
    input!.dispatchEvent(new Event('input'))
    await palette.vm.$nextTick()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await palette.vm.$nextTick()
    expect(chosen).toHaveLength(1)
    expect(chosen[0]!.key).toBe('patch:/v1/orders/{id}')
    palette.unmount()

    const settings = mount(SettingsPanel, {
      props: {
        document: richDoc,
        baseUrl: '/api-dock',
        csrfToken: 'csrf',
        activeApi: 'v2',
      },
    })

    expect(settings.get('[data-testid="mcp-config-snippet"]').text())
      .toContain('"--api=v2"')
    vi.unstubAllGlobals()
  })
})
