import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import AuditPanel from '@/components/AuditPanel.vue'
import EndpointSidebar from '@/components/EndpointSidebar.vue'
import ModelsPanel from '@/components/ModelsPanel.vue'
import OperationDetail from '@/components/OperationDetail.vue'
import { closeSettings, modelsOpen, selectedModelName } from '@/lib/appView'
import { buildFullLlmsTxt, buildPostmanCollection } from '@/lib/collectionExport'
import { schemaToTypeScript } from '@/lib/schemaTypeScript'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

const doc: OpenApiDocument = {
  openapi: '3.1.0',
  info: { title: 'MQ CMS API', version: '1.0.0' },
  servers: [{ url: 'https://mq-cms.test/api' }],
  components: {
    schemas: {
      UserResource: {
        type: 'object',
        required: ['id', 'first_name'],
        properties: {
          id: { type: 'string' },
          first_name: { type: 'string' },
          role: { type: 'string', enum: ['admin', 'editor'] },
        },
      },
    },
  },
  paths: {
    '/v1/users': {
      get: {
        tags: ['Users'],
        summary: 'List users',
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/UserResource' },
                },
              },
            },
          },
        },
      },
      post: {
        tags: ['Users'],
        summary: 'Create a new user',
        responses: {
          '201': {
            description: 'Created',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['success', 'data'],
                  properties: {
                    success: { type: 'boolean' },
                    data: { $ref: '#/components/schemas/UserResource' },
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

const createUserEntry: OperationEntry = {
  key: 'post:/v1/users',
  method: 'post',
  path: '/v1/users',
  operation: doc.paths!['/v1/users']!.post!,
  parameters: [],
}

describe('Visible UI features: SchemaShowcase, ModelsPanel, AuditPanel, Method filter & Exports', () => {
  it('switches response cards between Schema, Sample JSON and TypeScript and shows AI prompt on unannotated operations', async () => {
    closeSettings()
    const wrapper = mount(OperationDetail, {
      props: {
        document: doc,
        entry: createUserEntry,
        baseUrl: '/api-dock',
        csrfToken: 'csrf',
      },
    })

    // AI prompt tab is available even when the endpoint has no #[AiHint] yet.
    expect(wrapper.find('#operation-tab-ai-prompt').exists()).toBe(true)

    // Clicking UserResource ref badge opens ModelsPanel focused on UserResource.
    await wrapper.get('[data-testid="jump-to-model"]').trigger('click')
    expect(modelsOpen.value).toBe(true)
    expect(selectedModelName.value).toBe('UserResource')
    closeSettings()

    // Switch response card to Sample JSON and TypeScript views.
    await wrapper.get('[data-testid="schema-mode-example"]').trigger('click')
    expect(wrapper.get('[data-testid="schema-example-preview"]').text()).toContain('first_name')

    await wrapper.get('[data-testid="schema-mode-typescript"]').trigger('click')
    const tsText = wrapper.get('[data-testid="schema-typescript-preview"]').text()
    expect(tsText).toContain('export interface')
    expect(tsText).toContain('export interface UserResource')
    expect(tsText).toContain('"admin" | "editor"')
  })

  it('filters sidebar operations by HTTP method and exposes Models and Audit pages', async () => {
    const sidebar = mount(EndpointSidebar, {
      props: {
        document: doc,
        selectedKey: 'post:/v1/users',
      },
    })

    expect(sidebar.find('[data-testid="open-models"]').exists()).toBe(true)
    expect(sidebar.find('[data-testid="open-audit"]').exists()).toBe(true)

    await sidebar.get('.sidebar-method-chip[data-method="get"]').trigger('click')
    expect(sidebar.text()).toContain('List users')
    expect(sidebar.text()).not.toContain('Create a new user')
  })

  it('renders ModelsPanel and AuditPanel and generates Postman v2.1 and TypeScript exports', () => {
    const models = mount(ModelsPanel, { props: { document: doc } })
    expect(models.text()).toContain('UserResource')

    const audit = mount(AuditPanel, { props: { document: doc } })
    expect(audit.text()).toContain('2 / 2')

    const ts = schemaToTypeScript({ $ref: '#/components/schemas/UserResource' }, doc, 'UserResource')
    expect(ts).toContain('first_name: string')
    expect(ts).toContain('role?: "admin" | "editor"')

    const postman = buildPostmanCollection(doc, 'https://mq-cms.test')
    expect((postman.info as Record<string, unknown>).name).toBe('MQ CMS API')

    const llms = buildFullLlmsTxt(doc)
    expect(llms).toContain('# MQ CMS API')
    expect(llms).toContain('### POST /v1/users')
  })
})
