import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import OperationDetail from '@/components/OperationDetail.vue'
import TryItPanel, { resetBodyView, resetSampleLanguage } from '@/components/TryItPanel.vue'
import { buildAiExampleDraft } from '@/lib/aiExampleDraft'
import { buildExampleTryItInputs } from '@/lib/tryItExample'
import { resetTryItSession, storedOperationInputs } from '@/lib/tryItSession'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

const testDocument: OpenApiDocument = {
  openapi: '3.1.0',
  servers: [{ url: 'https://acme.example.com/api' }],
  paths: {
    '/orders/{id}': {
      post: {
        summary: 'Update an order',
        'x-ai-hint': 'Updates the order state.',
        'x-ai-examples': [
          {
            name: 'Pay order with secret token',
            request: {
              id: 'ord_99',
              notify: true,
              status: 'paid',
              password: 'live-secret-password',
            },
            response: {
              id: 'ord_99',
              status: 'paid',
            },
          },
        ],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'notify', in: 'query', required: false, schema: { type: 'boolean' } },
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
                  password: { type: 'string', format: 'password' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Updated',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    status: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
}

const postOrderEntry: OperationEntry = {
  key: 'post:/orders/{id}',
  method: 'post',
  path: '/orders/{id}',
  operation: testDocument.paths!['/orders/{id}']!.post!,
  parameters: testDocument.paths!['/orders/{id}']!.post!.parameters ?? [],
}

beforeEach(() => {
  resetTryItSession()
  resetBodyView()
  resetSampleLanguage()
})

afterEach(() => {
  resetTryItSession()
  resetBodyView()
  resetSampleLanguage()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('AiExample <-> Try-It integration', () => {
  it('splits combined path, query and JSON body fields from an AiExample request', () => {
    const inputs = buildExampleTryItInputs(testDocument, postOrderEntry, {
      id: 'ord_99',
      notify: true,
      status: 'paid',
      password: 'demo',
    })

    expect(inputs.parameters['path:id']).toBe('ord_99')
    expect(inputs.parameters['query:notify']).toBe('true')
    expect(JSON.parse(inputs.body)).toEqual({
      status: 'paid',
      password: 'demo',
    })
  })

  it('loads an AiExample into the live Try-It form on one click while blanking secrets in storage', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ profiles: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ))

    const wrapper = mount(OperationDetail, {
      props: {
        document: testDocument,
        entry: postOrderEntry,
        baseUrl: '/api-dock',
        csrfToken: 'csrf-token',
      },
    })
    await flushPromises()

    await wrapper.get('#operation-tab-ai-prompt').trigger('click')
    await wrapper.get('[data-testid="try-ai-example"]').trigger('click')
    await flushPromises()

    expect(wrapper.get('#operation-tab-try-it').attributes('aria-selected')).toBe('true')
    expect((wrapper.get('[data-testid="parameter-path-id"]').element as HTMLInputElement).value).toBe('ord_99')
    expect((wrapper.get('[data-testid="parameter-query-notify"]').element as HTMLInputElement).value).toBe('true')

    const liveBody = JSON.parse((wrapper.get('[data-testid="body-editor"]').element as HTMLTextAreaElement).value)
    expect(liveBody).toEqual({
      status: 'paid',
      password: 'live-secret-password',
    })

    // Web storage keeps the non-secret fields and blanks `password`.
    const stored = storedOperationInputs(postOrderEntry.key)
    expect(JSON.parse(stored.body)).toEqual({
      status: 'paid',
      password: '',
    })

    wrapper.unmount()
  })

  it('builds a PHP #[AiExample] draft from a sent request and redacts credentials and tokens', async () => {
    const draft = buildAiExampleDraft({
      method: 'POST',
      path: '/api/orders/ord_99',
      operationPath: '/orders/{id}',
      query: { notify: 'true', api_token: 'query-secret' },
      headers: { Accept: 'application/json' },
      body: JSON.stringify({ status: 'paid', password: 'super-secret-password', custom_pin: '1234' }),
      parameters: [
        { name: 'id', in: 'path', value: 'ord_99' },
        { name: 'notify', in: 'query', value: 'true' },
        { name: 'api_token', in: 'query', value: 'query-secret' },
      ],
      schemaSecretNames: new Set(['custom_pin']),
      document: testDocument,
      response: {
        status: 200,
        body: JSON.stringify({ id: 'ord_99', status: 'paid', access_token: 'live-jwt-token' }),
      },
    })

    expect(draft).toContain('#[AiExample(')
    expect(draft).toContain("name: 'POST /orders/{id} (200)'")
    expect(draft).toContain("'id' => 'ord_99'")
    expect(draft).toContain("'status' => 'paid'")
    expect(draft).toContain("'api_token' => '<redacted>'")
    expect(draft).toContain("'password' => '<redacted>'")
    expect(draft).toContain("'custom_pin' => '<redacted>'")
    expect(draft).toContain("'access_token' => '***'")
    expect(draft).not.toContain('query-secret')
    expect(draft).not.toContain('super-secret-password')
    expect(draft).not.toContain('1234')
    expect(draft).not.toContain('live-jwt-token')

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ profiles: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'ord_99', status: 'paid' }),
        truncated: false,
        host: 'acme.example.com',
        url: 'https://acme.example.com/api/orders/ord_99',
      }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const panel = mount(TryItPanel, {
      props: {
        document: testDocument,
        operation: postOrderEntry,
        baseUrl: '/api-dock',
        csrfToken: 'csrf',
      },
    })
    await flushPromises()

    await panel.get('[data-testid="sample-aiExample"]').trigger('click')
    expect(panel.find('[data-testid="pest-hint"]').exists()).toBe(true)

    await panel.get('[data-testid="parameter-path-id"]').setValue('ord_99')
    await panel.get('[data-testid="body-editor"]').setValue('{"status":"paid"}')
    await panel.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    const rendered = panel.get('[data-testid="sample-code-aiExample"]').text()
    expect(rendered).toContain('#[AiExample(')
    expect(rendered).toContain("'status' => 'paid'")
    panel.unmount()
  })
})
