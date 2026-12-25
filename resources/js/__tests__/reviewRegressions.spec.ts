import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import App from '@/App.vue'
import CommandPalette from '@/components/CommandPalette.vue'
import JsonTree from '@/components/JsonTree.vue'
import SchemaForm from '@/components/SchemaForm.vue'
import { buildAiExampleDraft } from '@/lib/aiExampleDraft'
import { buildPostmanCollection } from '@/lib/collectionExport'
import { parseCurlForOperation } from '@/lib/curlImport'
import { renderMarkdown } from '@/lib/markdown'
import { buildModelUsageIndex } from '@/lib/modelUsage'
import { operationDraftKey } from '@/lib/operations'
import { buildPestDraft } from '@/lib/pestDraft'
import { LosslessNumber, parseFormJson, stringifyFormJson } from '@/lib/schemaForm'
import { createProfile, loadProfiles, profiles, resetProfiles } from '@/lib/tryItProfiles'
import { bindIdentity as bindResponseIdentity, setStoredResponse, storedResponse } from '@/lib/tryItResponses'
import {
  bindIdentity,
  plainBaseUrl,
  resetTryItSession,
  selectedProfileId,
  setActiveSessionApi,
  setOperationInputs,
  storedOperationInputs,
  switchProfile,
} from '@/lib/tryItSession'
import { blankSecrets, isSecretKey } from '@/lib/tryItToken'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

afterEach(() => {
  vi.unstubAllGlobals()
  resetProfiles()
  resetTryItSession()
  sessionStorage.clear()
  localStorage.clear()
})

describe('0.0.10 audit regression suite', () => {
  it('isolates Try-It drafts across multiple APIs and discards stale out-of-order diff responses', async () => {
    bindIdentity('user-stamp-1')

    const v1Key = operationDraftKey('post:/login', 'v1')
    const v2Key = operationDraftKey('post:/login', 'v2')
    expect(v1Key).not.toBe(v2Key)

    setOperationInputs(v1Key, { parameters: {}, body: '{"tenant":"v1-only"}' })
    expect(storedOperationInputs(v1Key).body).toBe('{"tenant":"v1-only"}')
    expect(storedOperationInputs(v2Key).body).toBe('')

    // Simulate slow v1 `/diff` finishing AFTER user switches to v2 in App.vue.
    let resolveV1Diff!: (res: Response) => void
    const v1DiffPromise = new Promise<Response>((resolve) => {
      resolveV1Diff = resolve
    })
    let v2DiffHasBreaking = false

    const v1Spec: OpenApiDocument = {
      openapi: '3.1.0',
      info: { title: 'Public v1', version: '1.0' },
      paths: { '/ping': { get: { summary: 'Ping v1', responses: { '200': { description: 'OK' } } } } },
    }
    const v2Spec: OpenApiDocument = {
      openapi: '3.1.0',
      info: { title: 'Public v2', version: '2.0' },
      paths: { '/ping': { get: { summary: 'Ping v2', responses: { '200': { description: 'OK' } } } } },
    }

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/spec?api=v2')) {
        return Promise.resolve(new Response(JSON.stringify(v2Spec), { status: 200 }))
      }
      if (url.includes('/spec')) {
        return Promise.resolve(new Response(JSON.stringify(v1Spec), { status: 200 }))
      }
      if (url.includes('/diff?api=v2')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              has_snapshot: true,
              has_breaking: v2DiffHasBreaking,
              changes: v2DiffHasBreaking
                ? [{ severity: 'breaking', path: '/ping', operation: 'GET /ping', type: 'operation_removed', description: 'Removed' }]
                : [],
            }),
            { status: 200 },
          ),
        )
      }
      return v1DiffPromise
    }))

    const app = mount(App, {
      props: {
        specUrl: '/api-dock/spec',
        baseUrl: '/api-dock',
        csrfToken: 'csrf',
        version: '0.0.10',
        profileStorage: 'session',
        profileLifetimeMinutes: 60,
        apis: { v1: 'Public v1', v2: 'Public v2' },
        defaultApi: 'v1',
      },
    })

    await flushPromises()

    // Switch to v2 while v1's diff request is still pending.
    const apiSelect = app.find('[data-testid="api-switcher"]')
    expect(apiSelect.exists()).toBe(true)
    await apiSelect.setValue('v2')
    await flushPromises()

    // Late v1 diff resolves with a breaking change — must NOT render `[data-testid="open-diff"]` or `.sidebar-pinned--breaking` on v2!
    resolveV1Diff(
      new Response(
        JSON.stringify({
          has_snapshot: true,
          has_breaking: true,
          changes: [{ severity: 'breaking', path: '/old', operation: 'GET /old', type: 'operation_removed', description: 'Removed' }],
        }),
        { status: 200 },
      ),
    )
    await flushPromises()

    expect(app.text()).toContain('Ping v2')
    expect(app.find('[data-testid="open-diff"]').exists()).toBe(false)
    expect(app.find('[data-testid="open-diff"].sidebar-pinned--breaking').exists()).toBe(false)

    // Positive control: when v2 itself returns a breaking diff, `[data-testid="open-diff"].sidebar-pinned--breaking` DOES mount.
    v2DiffHasBreaking = true
    await app.get('[data-testid="api-switcher"]').setValue('v1')
    await flushPromises()
    await app.get('[data-testid="api-switcher"]').setValue('v2')
    await flushPromises()
    expect(app.find('[data-testid="open-diff"].sidebar-pinned--breaking').exists()).toBe(true)
    app.unmount()
  })

  it('emits PHP 8.3/8.4 constant-expression-safe [] instead of (object) [] in #[AiExample] drafts', () => {
    const draft = buildAiExampleDraft({
      method: 'POST',
      path: '/api/items',
      operationPath: '/items',
      query: {},
      headers: {},
      body: JSON.stringify({ title: 'Box', meta: {}, nested: [{}] }),
      bodyType: 'json',
      parameters: [],
      response: {
        status: 201,
        body: JSON.stringify({ id: 1, attributes: {}, tags: [{}] }),
      },
    })

    expect(draft).toContain('#[AiExample(')
    expect(draft).not.toContain('(object)')
    expect(draft).toContain("'meta' => []")
    expect(draft).toContain("'attributes' => []")
  })

  it('parses combined short flags (-sX PUT), attached -d payloads, and skips --cacert file arguments in cURL import', () => {
    const doc: OpenApiDocument = {
      openapi: '3.1.0',
      servers: [{ url: 'https://shop.test/api' }],
      paths: {},
    }
    const op: OperationEntry = {
      key: 'put:/v1/orders/{id}',
      method: 'put',
      path: '/v1/orders/{id}',
      operation: { responses: {} },
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        { name: 'X-Tenant', in: 'header', required: false, schema: { type: 'string' } },
      ],
    }

    const parsed = parseCurlForOperation(
      `curl -sX PUT --cacert /etc/ca.pem https://shop.test/api/v1/orders/77 -H'X-Tenant: acme' -d'{"status":"shipped"}'`,
      doc,
      op,
    )

    expect(parsed).not.toBeNull()
    expect(parsed?.method).toBe('PUT')
    expect(parsed?.url).toBe('https://shop.test/api/v1/orders/77')
    expect(parsed?.parameters['path:id']).toBe('77')
    expect(parsed?.parameters['header:X-Tenant']).toBe('acme')
    expect(parsed?.body).toContain('"status": "shipped"')
  })

  it('recognises derived credential field names (password_confirmation, current_password, new_password, otp) and redacts secret URL path segments', () => {
    for (const secretField of [
      'password_confirmation',
      'current_password',
      'new_password',
      'otp',
      'otp_code',
      'totp',
      'pin',
      'cvv',
      'webhook_secret',
      'reset_token',
      'x_api_key',
    ]) {
      expect(isSecretKey(secretField), secretField).toBe(true)
    }

    // Non-secret token count metrics remain ordinary fields.
    expect(isSecretKey('total_tokens')).toBe(false)
    expect(isSecretKey('max_tokens')).toBe(false)

    const rawBody = JSON.stringify({
      email: 'dev@example.com',
      current_password: 'old-secret-value',
      new_password: 'new-secret-value',
      password_confirmation: 'new-secret-value',
      otp: '948271',
    })

    const blanked = blankSecrets(rawBody)
    expect(blanked).toContain('dev@example.com')
    expect(blanked).not.toContain('old-secret-value')
    expect(blanked).not.toContain('new-secret-value')
    expect(blanked).not.toContain('948271')

    const pest = buildPestDraft({
      method: 'POST',
      path: '/api/password/change',
      query: {},
      headers: {},
      body: rawBody,
      bodyType: 'json',
      parameters: [],
      response: { status: 200, body: '{"ok":true}' },
    })
    expect(pest).not.toContain('old-secret-value')
    expect(pest).not.toContain('new-secret-value')
    expect(pest).not.toContain('948271')

    // Stored response redacts secret path tokens from URL.
    bindResponseIdentity('user-stamp-1')
    setStoredResponse(
      'get:/password-reset/{token}',
      {
        status: 200,
        headers: {},
        body: '{"valid":true}',
        truncated: false,
        host: 'api.example.com',
        url: 'https://api.example.com/api/password-reset/rst_live_secret_99182',
        elapsedMs: 12,
      },
      ['rst_live_secret_99182'],
    )

    const saved = storedResponse('get:/password-reset/{token}')
    expect(saved?.url).toBe('https://api.example.com/api/password-reset/***')
    expect(saved?.url).not.toContain('rst_live_secret_99182')
  })

  it('strips CSS class attributes in renderMarkdown so descriptions cannot mount .body-modal overlays', () => {
    const html = renderMarkdown('<div class="body-modal">Overlay trap</div>')
    expect(html).toContain('<div>Overlay trap</div>')
    expect(html).not.toContain('body-modal')
    expect(html).not.toContain('class=')
  })

  it('exports multipart/form-data bodies in Postman collections and tracks models referenced via components/responses', () => {
    const doc: OpenApiDocument = {
      openapi: '3.1.0',
      info: { title: 'Multipart & Indirect Models', version: '1.0.0' },
      components: {
        schemas: {
          InvoiceModel: {
            type: 'object',
            properties: { id: { type: 'string' } },
          },
        },
        responses: {
          InvoiceResponse: {
            description: 'Invoice envelope',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/InvoiceModel' },
              },
            },
          },
        },
      },
      paths: {
        '/invoices': {
          post: {
            summary: 'Upload invoice',
            requestBody: {
              required: true,
              content: {
                'multipart/form-data': {
                  schema: {
                    type: 'object',
                    required: ['document', 'note'],
                    properties: {
                      document: { type: 'string', format: 'binary' },
                      note: { type: 'string', example: 'Q4 receipt' },
                    },
                  },
                },
              },
            },
            responses: {
              '201': { $ref: '#/components/responses/InvoiceResponse' },
            },
          },
        },
      },
    }

    const usage = buildModelUsageIndex(doc)
    expect(usage.InvoiceModel.operations).toHaveLength(1)
    expect(usage.InvoiceModel.operations[0]?.path).toBe('/invoices')

    const collection = buildPostmanCollection(doc, 'https://billing.test')
    const folder = (collection.item as Array<Record<string, unknown>>)[0]
    const request = ((folder.item as Array<Record<string, unknown>>)[0]?.request ?? {}) as Record<string, unknown>
    const body = request.body as Record<string, unknown>

    expect(body).toBeDefined()
    expect(body.mode).toBe('formdata')
    expect(body.formdata).toEqual([
      { key: 'document', type: 'file', src: [], disabled: false },
      { key: 'note', value: 'Q4 receipt', type: 'text', disabled: false },
    ])
  })

  it('preserves 64-bit integers beyond MAX_SAFE_INTEGER and omits cleared optional text fields in SchemaForm', async () => {
    const rawJson = '{"snowflake_id": 9007199254740993, "nickname": "ali", "title": "Main"}'
    const parsed = parseFormJson(rawJson) as Record<string, unknown>
    expect(parsed.snowflake_id).toBeInstanceOf(LosslessNumber)

    const doc: OpenApiDocument = { openapi: '3.1.0', paths: {} }
    const wrapper = mount(SchemaForm, {
      props: {
        document: doc,
        schema: {
          type: 'object',
          required: ['snowflake_id', 'title'],
          properties: {
            snowflake_id: { type: 'integer' },
            nickname: { type: 'string' },
            title: { type: 'string' },
          },
        },
        modelValue: parsed,
      },
    })

    // Clear optional `nickname` field -> omitted rather than `""`.
    const labels = wrapper.findAll('label')
    const nicknameFor = labels.find((l) => l.text().trim() === 'nickname')?.attributes('for')
    const nicknameInput = wrapper.get(`[id="${nicknameFor}"]`)
    await nicknameInput.setValue('')

    const emitted = wrapper.emitted('update:modelValue')?.at(-1)?.[0]
    expect(emitted).toBeDefined()
    const serialized = stringifyFormJson(emitted)

    expect(serialized).toContain('"snowflake_id": 9007199254740993')
    expect(serialized).not.toContain('9007199254740992')
    expect(serialized).not.toContain('"nickname"')
    wrapper.unmount()
  })

  it('does not execute the highlighted CommandPalette item when Enter is pressed on the focused Close button', async () => {
    const doc: OpenApiDocument = {
      openapi: '3.1.0',
      paths: {
        '/users': { get: { summary: 'List users', responses: {} } },
      },
    }
    const selected: OperationEntry[] = []
    let closed = 0

    const palette = mount(CommandPalette, {
      attachTo: window.document.body,
      props: {
        open: true,
        document: doc,
        hasLiveDiff: false,
        onClose: () => { closed++ },
        onSelectOperation: (entry: OperationEntry) => { selected.push(entry) },
      },
    })

    const closeBtn = window.document.body.querySelector<HTMLButtonElement>(
      '[data-testid="command-palette-close"]',
    )
    expect(closeBtn).not.toBeNull()
    closeBtn!.focus()
    expect(window.document.activeElement).toBe(closeBtn)

    const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    window.dispatchEvent(enterEvent)

    expect(enterEvent.defaultPrevented).toBe(false)
    expect(selected).toHaveLength(0)
    expect(closed).toBe(0)
    palette.unmount()
  })

  it('prevents an older in-flight loadProfiles response from overwriting a newly created profile', async () => {
    let resolveInitialLoad!: (res: Response) => void
    const initialLoadPromise = new Promise<Response>((resolve) => {
      resolveInitialLoad = resolve
    })

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              profile: {
                id: 'new-prof-1',
                label: 'Fresh Profile',
                base_url: 'https://api.example.com',
                server_variables: {},
                scheme: 'bearer',
                credential_header: null,
                credential_hint: '****9999',
              },
              replaced: [],
            }),
            { status: 201 },
          ),
        )
      }

      return initialLoadPromise
    }))

    const target = { baseUrl: '/api-dock', csrfToken: 'csrf' }
    const pendingLoad = loadProfiles(target)

    const created = await createProfile(
      target,
      {
        label: 'Fresh Profile',
        baseUrl: 'https://api.example.com',
        serverVariables: {},
        scheme: 'bearer',
        credential: 'secret-token-9999',
        credentialHeader: '',
      },
      {},
    )
    expect(created?.id).toBe('new-prof-1')
    expect(profiles.value.map((p) => p.id)).toEqual(['new-prof-1'])

    // Now the stale initial GET /try-it/profiles finishes with an existing server profile.
    // Both the existing server profile AND the newly created profile must be preserved!
    resolveInitialLoad(
      new Response(
        JSON.stringify({
          profiles: [
            {
              id: 'existing-prof-0',
              label: 'Existing Server Profile',
              base_url: 'https://existing.example.com',
              server_variables: {},
              scheme: 'bearer',
              credential_header: null,
              credential_hint: '****1111',
            },
          ],
        }),
        { status: 200 },
      ),
    )
    await pendingLoad

    expect(profiles.value.map((p) => p.id)).toEqual(['existing-prof-0', 'new-prof-1'])
  })

  it('applies a profile save that resolves after an API switch to the API it started on', async () => {
    let resolveSave!: (res: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
      resolveSave = resolve
    })))

    setActiveSessionApi('v1')
    const pendingSave = createProfile(
      { baseUrl: '/api-dock', csrfToken: 'csrf' },
      {
        label: 'v1 login',
        baseUrl: 'https://v1.test/api',
        serverVariables: {},
        scheme: 'bearer',
        credential: 'secret-token-v1',
        credentialHeader: '',
      },
      {},
    )

    // The reader moves to v2 while the save is still in flight.
    setActiveSessionApi('v2')
    resolveSave(
      new Response(
        JSON.stringify({
          profile: {
            id: 'v1-prof',
            label: 'v1 login',
            base_url: 'https://v1.test/api',
            server_variables: {},
            scheme: 'bearer',
            credential_header: null,
            credential_hint: '****t-v1',
          },
          replaced: [],
        }),
        { status: 201 },
      ),
    )
    expect((await pendingSave)?.id).toBe('v1-prof')

    // v2 keeps its own (empty) target: no v1 credential, no v1 base URL.
    expect(selectedProfileId.value).toBe('')
    expect(plainBaseUrl.value).toBe('')

    setActiveSessionApi('v1')
    expect(selectedProfileId.value).toBe('v1-prof')
    expect(plainBaseUrl.value).toBe('https://v1.test/api')
  })

  it('keeps the API switcher reachable when the active API documents nothing or fails to load', async () => {
    const v1Spec: OpenApiDocument = {
      openapi: '3.1.0',
      info: { title: 'Public v1', version: '1.0' },
      paths: { '/ping': { get: { summary: 'Ping v1', responses: { '200': { description: 'OK' } } } } },
    }
    const emptySpec: OpenApiDocument = {
      openapi: '3.1.0',
      info: { title: 'Empty', version: '1.0' },
      paths: {},
    }

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/diff')) {
        return Promise.resolve(
          new Response(JSON.stringify({ has_snapshot: false, has_breaking: false, changes: [] }), { status: 200 }),
        )
      }
      if (url.includes('/profiles')) {
        return Promise.resolve(new Response(JSON.stringify({ profiles: [] }), { status: 200 }))
      }
      if (url.includes('/spec?api=empty')) {
        return Promise.resolve(new Response(JSON.stringify(emptySpec), { status: 200 }))
      }
      if (url.includes('/spec?api=broken')) {
        return Promise.resolve(new Response('boom', { status: 500 }))
      }

      return Promise.resolve(new Response(JSON.stringify(v1Spec), { status: 200 }))
    }))

    const app = mount(App, {
      props: {
        specUrl: '/api-dock/spec',
        baseUrl: '/api-dock',
        csrfToken: 'csrf',
        version: '0.0.10',
        profileStorage: 'session',
        profileLifetimeMinutes: 60,
        apis: { v1: 'Public v1', empty: 'Empty', broken: 'Broken' },
        defaultApi: 'v1',
      },
    })
    await flushPromises()

    for (const api of ['empty', 'broken']) {
      await app.get('[data-testid="api-switcher"]').setValue(api)
      await flushPromises()
      expect(app.find('.state-screen').exists()).toBe(true)

      // No sidebar on a state screen: the switcher there is the only way back.
      await app.get('[data-testid="api-switcher"]').setValue('v1')
      await flushPromises()
      expect(app.text()).toContain('Ping v1')
    }

    app.unmount()
  })

  it('isolates active profile and base URL per API surface, sanitises Location/Link response headers, preserves 64-bit integers in JsonTree, and parses ANSI-C cURL quotes', () => {
    bindIdentity('user-stamp-2')

    // 1. Multi-API target isolation: logging into default (v1) does not leak target/profile into v2.
    setActiveSessionApi('')
    switchProfile(
      { id: 'v1-login-prof', base_url: 'https://v1.example.com/api', server_variables: { region: 'eu' } },
      undefined,
      {},
    )
    expect(selectedProfileId.value).toBe('v1-login-prof')
    expect(plainBaseUrl.value).toBe('https://v1.example.com/api')

    setActiveSessionApi('v2')
    expect(selectedProfileId.value).toBe('')
    expect(plainBaseUrl.value).toBe('')

    setActiveSessionApi('')
    expect(selectedProfileId.value).toBe('v1-login-prof')
    expect(plainBaseUrl.value).toBe('https://v1.example.com/api')

    // 2. Location and Link headers in stored responses lose query strings and secret path tokens.
    bindResponseIdentity('user-stamp-2')
    setStoredResponse(
      'post:/invites',
      {
        status: 201,
        headers: {
          Location: 'https://api.example.com/invite/inv_secret_777?token=raw_query_secret',
          Link: '<https://api.example.com/invites?api_key=raw_link_key&page=2>; rel="next"',
        },
        body: '{"id":9007199254740993}',
        truncated: false,
        host: 'api.example.com',
        url: 'https://api.example.com/invites',
        elapsedMs: 9,
      },
      ['inv_secret_777'],
    )

    const stored = storedResponse('post:/invites')
    expect(stored?.headers.Location).toBe('https://api.example.com/invite/***')
    expect(stored?.headers.Location).not.toContain('raw_query_secret')
    expect(stored?.headers.Link).toBe('<https://api.example.com/invites>; rel="next"')
    expect(stored?.headers.Link).not.toContain('raw_link_key')
    expect(stored?.body).toContain('9007199254740993')

    // 3. JsonTree renders 64-bit integers verbatim without IEEE-754 rounding.
    const tree = mount(JsonTree, {
      props: { source: '{"order_id": 9007199254740993}' },
    })
    expect(tree.text()).toContain('9007199254740993')
    expect(tree.text()).not.toContain('9007199254740992')
    tree.unmount()

    // 4. ANSI-C `$'...'` cURL escapes (Chrome DevTools Copy as cURL).
    const doc: OpenApiDocument = { openapi: '3.1.0', servers: [{ url: 'https://shop.test/api' }], paths: {} }
    const op: OperationEntry = {
      key: 'post:/notes',
      method: 'post',
      path: '/notes',
      operation: { responses: {} },
      parameters: [],
    }
    const ansiParsed = parseCurlForOperation(
      `curl 'https://shop.test/api/notes' --data-raw $'{"text":"merhaba\\u00e7\\x21","id":9007199254740993}'`,
      doc,
      op,
    )
    expect(ansiParsed?.body).toContain('merhabaç!')
    expect(ansiParsed?.body).toContain('9007199254740993')
  })
})
