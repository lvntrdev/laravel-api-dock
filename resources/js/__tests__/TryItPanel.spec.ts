import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import TryItPanel, { resetBodyView, resetSampleLanguage } from '@/components/TryItPanel.vue'
import {
  buildCurlSample,
  buildFetchSample,
  buildGuzzleSample,
  buildLaravelSample,
} from '@/lib/codeSamples'
import type { SampleState } from '@/lib/codeSamples'
import { t } from '@/lib/i18n'
import { profiles, resetProfiles } from '@/lib/tryItProfiles'
import {
  operationInputs,
  plainBaseUrl,
  resetTryItSession,
  selectedProfileId,
  serverVariables,
  setPlainBaseUrl,
  setSelectedProfileId,
  setServerVariable,
} from '@/lib/tryItSession'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

const document: OpenApiDocument = {
  openapi: '3.1.0',
  servers: [
    {
      url: 'https://{tenant}.example.com/api',
      variables: {
        tenant: { default: 'acme', enum: ['acme', 'globex'] },
        region: { default: 'us-east' },
      },
    },
  ],
  paths: {},
}

const operation: OperationEntry = {
  key: 'post:/users/{id}',
  method: 'post',
  path: '/users/{id}',
  operation: {
    operationId: 'updateUser',
    requestBody: {
      content: {
        'application/json': {
          example: { active: true },
        },
      },
    },
    responses: { '200': { description: 'OK' } },
  },
  parameters: [
    { name: 'id', in: 'path', required: true, schema: { type: 'string', default: '42' } },
    { name: 'sort', in: 'query', schema: { type: 'string', default: 'name' } },
    { name: 'Accept', in: 'header', schema: { type: 'string', default: 'application/json' } },
  ],
}

beforeEach(() => {
  resetTryItSession()
  resetProfiles()
  window.localStorage.clear()
  window.sessionStorage.clear()
})

afterEach(() => {
  resetBodyView()
  resetSampleLanguage()
  resetTryItSession()
  resetProfiles()
  window.localStorage.clear()
  window.sessionStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('TryItPanel', () => {
  it('blocks sending and surfaces the JSON parse error for an invalid body', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ profiles: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="body-editor"]').setValue('{invalid')

    expect(wrapper.get('[data-testid="body-error"]').text()).not.toBe('')
    expect(wrapper.get<HTMLButtonElement>('[data-testid="send-request"]').element.disabled).toBe(true)
    await wrapper.get('[data-testid="send-request"]').trigger('click')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('offers only the methods the proxy supports and falls back for an unsupported one', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const wrapper = mount(TryItPanel, {
      props: {
        document,
        operation: { ...operation, method: 'trace' },
        baseUrl: '/api-dock',
        csrfToken: 'csrf-token',
      },
    })
    await flushPromises()

    const select = wrapper.get<HTMLSelectElement>('[data-testid="method-input"]')
    const offered = select.findAll('option').map((option) => option.text())

    expect(offered).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'])
    expect(offered).not.toContain('TRACE')
    expect(select.element.value).toBe('GET')
    wrapper.unmount()
  })

  it('renders the proxy refusal and removes every send action when try-it is disabled', async () => {
    const reason = 'Try-it is disabled for this installation.'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ message: reason }, 403)))
    const wrapper = mountPanel()
    await flushPromises()

    expect(wrapper.get('[data-testid="try-it-disabled"]').text()).toContain(reason)
    expect(wrapper.find('[data-testid="send-request"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('regenerates curl with only the masked hint of the selected profile', async () => {
    // The panel never sees a raw credential any more: the profile list is the only
    // profile data it holds, and the server masks the credential before sending it.
    const rawCredential = 'raw-super-secret'
    const profile = tryItProfile({ id: 'profile-1' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [profile] })))
    const wrapper = mountPanel()
    await flushPromises()

    const before = wrapper.get('[data-testid="curl-sample"]').text()
    await wrapper.get('[data-testid="profile-select"]').setValue(profile.id)
    await wrapper.get('[data-testid="parameter-path-id"]').setValue('84')
    await wrapper.get('[data-testid="parameter-query-sort"]').setValue('created_at')
    await wrapper.vm.$nextTick()

    const sample = wrapper.get('[data-testid="curl-sample"]').text()
    expect(sample).not.toBe(before)
    expect(sample).toContain('https://acme.example.com/api/users/84?sort=created_at')
    expect(sample).toContain('Bearer ****ab12')
    expect(sample).not.toContain(rawCredential)
    wrapper.unmount()
  })

  it('fills declared server variables from a profile and leaves undeclared variables alone', async () => {
    const profile = tryItProfile({
      id: 'profile-1',
      server_variables: { tenant: 'globex' },
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [profile] })))
    const wrapper = mountPanel()
    await flushPromises()

    // The target fields live in the settings panel now, so the reader's own value is
    // asserted through the session the two panels share.
    setServerVariable('region', 'eu-west')
    await wrapper.get('[data-testid="profile-select"]').setValue(profile.id)
    await wrapper.vm.$nextTick()

    expect(serverVariables.value.tenant).toBe('globex')
    expect(serverVariables.value.region).toBe('eu-west')
    expect(wrapper.get('[data-testid="curl-sample"]').text())
      .toContain('https://globex.example.com/api')
    wrapper.unmount()
  })

  it('releases the previous profile values when switching to a profile that stores none', async () => {
    const first = tryItProfile({
      id: 'profile-1',
      base_url: 'https://staging.example.com/api',
      server_variables: { tenant: 'globex' },
    })
    const second = tryItProfile({ id: 'profile-2', label: 'Sandbox' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [first, second] })))
    const wrapper = mountPanel({ ...document, servers: [] })
    await flushPromises()

    await wrapper.get('[data-testid="profile-select"]').setValue(first.id)
    expect(plainBaseUrl.value).toBe(first.base_url)
    expect(serverVariables.value.tenant).toBe('globex')

    await wrapper.get('[data-testid="profile-select"]').setValue(second.id)

    expect(plainBaseUrl.value).toBe('')
    // No server declares `tenant`, so the released value is dropped, not blanked.
    expect(serverVariables.value).not.toHaveProperty('tenant')
    expect(JSON.parse(window.localStorage.getItem('api-dock:try-it') ?? '{}')).toMatchObject({
      selectedProfileId: second.id,
      plainBaseUrl: '',
    })
    wrapper.unmount()
  })

  it('applies a stored profile once its list loads, and not again over a typed address on remount', async () => {
    const profile = tryItProfile({ id: 'profile-1', base_url: 'https://staging.example.com/api' })
    // A fresh object per fetch, as a real response is: the refetch on remount must not
    // read as a newly selected profile.
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ profiles: [{ ...profile }] }))))
    // What a reload leaves: the id survives in storage, the list has not arrived yet.
    setSelectedProfileId(profile.id)
    const first = mountPanel()
    await flushPromises()

    expect(plainBaseUrl.value).toBe(profile.base_url)

    setPlainBaseUrl('https://mine.example.com/api')
    first.unmount()

    // Navigating to another operation remounts the panel and refetches the same list.
    const second = mountPanel()
    await flushPromises()

    expect(plainBaseUrl.value).toBe('https://mine.example.com/api')
    second.unmount()
  })

  it('previews the same target it sends when a stored value is outside the enum', async () => {
    // A tenant the selected server does not declare is narrowed away before the request
    // goes out; the curl sample must not keep advertising the value that was dropped, or
    // the screen names one tenant while the credential reaches another.
    setServerVariable('tenant', 'initech')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{}' }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel()
    await flushPromises()

    const sample = wrapper.get('[data-testid="curl-sample"]').text()
    expect(sample).toContain('https://acme.example.com/api')
    expect(sample).not.toContain('initech')

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    const sent = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as Record<string, unknown>

    expect(sent.server_variables).toMatchObject({ tenant: 'acme' })
    wrapper.unmount()
  })

  it('sends a profile base URL as a plain target even when the spec declares servers', async () => {
    const profile = tryItProfile({
      id: 'profile-1',
      base_url: 'https://test-kurum.example.com/api',
    })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [profile] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{}' }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="profile-select"]').setValue(profile.id)
    await wrapper.vm.$nextTick()

    expect(plainBaseUrl.value).toBe(profile.base_url)
    expect(wrapper.get('[data-testid="curl-sample"]').text()).toContain(profile.base_url)

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    const sent = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as Record<string, unknown>

    // The override is a concrete host: the template must not travel with it.
    expect(sent.url).toBe(profile.base_url)
    expect(sent.server).toBeUndefined()
    expect(sent.server_variables).toBeUndefined()
    expect(sent.server_variable_spec).toBeUndefined()
    wrapper.unmount()
  })

  it.each(['{}', '{"metadata":{}}', '"hello"', '{ "a": 1,\n  "b": {} }'])(
    'sends the body %j as the exact editor text',
    async (text) => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
        .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{}' }))
      vi.stubGlobal('fetch', fetchMock)
      const wrapper = mountPanel()
      await flushPromises()

      await wrapper.get('[data-testid="body-editor"]').setValue(text)
      await wrapper.get('[data-testid="send-request"]').trigger('click')
      await flushPromises()

      const sent = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as Record<string, unknown>

      expect(sent.body).toBe(text)
      wrapper.unmount()
    },
  )

  it('never sends a persisted profile id the panel could not load', async () => {
    window.localStorage.setItem('api-dock:try-it', JSON.stringify({
      selectedProfileId: 'profile-1',
      serverVariables: {},
      plainBaseUrl: '',
    }))
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ message: 'boom' }, 500))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{}' }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    const sendCall = fetchMock.mock.calls.at(-1)
    expect(sendCall?.[0]).toBe('/api-dock/try-it')
    expect(JSON.parse(String(sendCall?.[1]?.body))).not.toHaveProperty('profile')
    wrapper.unmount()
  })

  it('remembers the parameter values and body a reader typed for this operation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const first = mountPanel()
    await flushPromises()

    await first.get('[data-testid="parameter-path-id"]').setValue('91')
    await first.get('[data-testid="body-editor"]').setValue('{"active":false}')
    first.unmount()

    // A remount is what leaving the endpoint and coming back does — the detail view
    // keys the panel on the operation — and it is also what a page reload does.
    const second = mountPanel()
    await flushPromises()

    expect(second.get<HTMLInputElement>('[data-testid="parameter-path-id"]').element.value).toBe('91')
    expect(second.get<HTMLTextAreaElement>('[data-testid="body-editor"]').element.value)
      .toBe('{"active":false}')
    expect(operationInputs.value[operation.key]?.parameters['path:id']).toBe('91')
    second.unmount()
  })

  it('shows the last response again after the panel is remounted', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: '{"ok":true}',
        url: 'https://acme.example.com/api/users/42',
      }))
    vi.stubGlobal('fetch', fetchMock)
    const first = mountPanel()
    await flushPromises()

    await first.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    expect(first.find('.proxy-response').exists()).toBe(true)
    first.unmount()

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const second = mountPanel()
    await flushPromises()

    const response = second.get('.proxy-response')
    expect(response.text()).toContain('200')
    expect(response.text()).toContain('https://acme.example.com/api/users/42')
    second.unmount()
  })

  it('shows the response headers in a dialog instead of beside the request', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: '{"ok":true}',
      }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('.proxy-response__columns .response-headers').exists()).toBe(false)
    // The request moved into a dialog of its own too.
    expect(wrapper.find('[data-testid="expand-request"]').exists()).toBe(true)

    await wrapper.get('[data-testid="expand-response-headers"]').trigger('click')
    await flushPromises()

    // The dialog is teleported to the document body, so it is queried there.
    const dialog = window.document.querySelector('[data-testid="response-headers-expanded"]')
    expect(dialog?.textContent).toContain('content-type')
    expect(dialog?.textContent).toContain('application/json')
    // The body copy action belongs to the body dialog only.
    expect(window.document.querySelector('[data-testid="copy-response-body-modal"]')).toBeNull()

    window.document.querySelector<HTMLButtonElement>('[data-testid="close-response-body-modal"]')?.click()
    await flushPromises()

    expect(window.document.querySelector('[data-testid="response-headers-expanded"]')).toBeNull()
    wrapper.unmount()
  })

  it('labels an icon-only action on hover outside every clipping card', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{"ok":true}' }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel({ ...document }, operation)
    await flushPromises()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-testid="expand-request"]').trigger('mouseenter')

    // On the document body, not inside the response card: that card clips its overflow.
    const tooltip = window.document.body.querySelector('.app-tooltip')
    expect(tooltip?.classList.contains('app-tooltip--visible')).toBe(true)
    expect(tooltip?.textContent).not.toBe('')
    expect(tooltip?.closest('.proxy-response')).toBeNull()

    await wrapper.get('[data-testid="expand-request"]').trigger('mouseleave')
    expect(tooltip?.classList.contains('app-tooltip--visible')).toBe(false)
    wrapper.unmount()
  })

  it('opens the request payload in its own dialog', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{"ok":true}' }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-testid="expand-request"]').trigger('click')
    await flushPromises()

    const dialog = window.document.querySelector('[data-testid="request-expanded"]')
    expect(dialog?.textContent).toContain('"active"')
    expect(window.document.querySelector('[data-testid="response-body-expanded"]')).toBeNull()
    wrapper.unmount()
  })

  it('keeps one operation response out of another operation panel', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{"ok":true}' }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()
    wrapper.unmount()

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const other = mountPanel(document, { ...operation, key: 'post:/users/{id}:other' })
    await flushPromises()

    expect(other.find('.proxy-response').exists()).toBe(false)
    other.unmount()
  })

  it('keeps one operation form out of another operation form', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="parameter-path-id"]').setValue('91')
    wrapper.unmount()

    const other = mountPanel(document, {
      ...operation,
      key: 'post:/users/{id}:other',
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
    })
    await flushPromises()

    expect(other.get<HTMLInputElement>('[data-testid="parameter-path-id"]').element.value).toBe('')
    other.unmount()
  })

  it('keeps credential-bearing parameters out of web storage while the form still shows them', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const wrapper = mountPanel(secureDocument, secureOperation)
    await flushPromises()

    await wrapper.get('[data-testid="parameter-query-sort"]').setValue('created_at')
    await wrapper.get('[data-testid="parameter-header-X-Api-Key"]').setValue('header-secret')
    await wrapper.get('[data-testid="parameter-query-signature"]').setValue('schema-secret')
    await wrapper.get('[data-testid="parameter-query-api_token"]').setValue('scheme-secret')
    await wrapper.vm.$nextTick()

    // Still on screen: the reader is composing this request, only the copy is narrowed.
    expect(wrapper.get<HTMLInputElement>('[data-testid="parameter-header-X-Api-Key"]').element.value)
      .toBe('header-secret')

    const persisted = window.sessionStorage.getItem('api-dock:try-it-draft') ?? ''

    expect(Object.keys(operationInputs.value[secureOperation.key]?.parameters ?? {}))
      .toEqual(['query:sort'])
    expect(persisted).toContain('created_at')
    // The drafts are tab-scoped: nothing the reader typed reaches localStorage, which
    // outlives the tab and is shared with whoever uses this browser profile next.
    expect(window.localStorage.getItem('api-dock:try-it') ?? '').not.toContain('created_at')
    expect(persisted).not.toContain('header-secret')
    expect(persisted).not.toContain('schema-secret')
    expect(persisted).not.toContain('scheme-secret')
    wrapper.unmount()
  })

  it('empties only the credential of a stored body and stores an ordinary one verbatim', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="body-editor"]').setValue('{"email":"a@b.test","password":"hunter2"}')

    expect(operationInputs.value[operation.key]?.body).toBe('{"email":"a@b.test","password":""}')
    expect(window.sessionStorage.getItem('api-dock:try-it-draft') ?? '').not.toContain('hunter2')
    expect(window.localStorage.getItem('api-dock:try-it') ?? '').not.toContain('hunter2')

    await wrapper.get('[data-testid="body-editor"]').setValue('{"q":"laptop"}')

    expect(operationInputs.value[operation.key]?.body).toBe('{"q":"laptop"}')
    wrapper.unmount()
  })

  it('stores a masked copy of a response that returned a token and shows the real one', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'session=abc', 'x-refresh-token': 'cookie-secret' },
        body: '{"access_token":"real.token.value","user":{"id":7}}',
      }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    // On screen it is the live response: the capture action needs the real credential.
    expect(wrapper.get('[data-testid="response-body"]').text()).toContain('real.token.value')
    expect(wrapper.find('[data-testid="use-token-as-profile"]').exists()).toBe(true)

    const persisted = window.sessionStorage.getItem('api-dock:try-it-response') ?? ''

    expect(persisted).not.toContain('real.token.value')
    expect(persisted).not.toContain('cookie-secret')
    expect(persisted).not.toContain('session=abc')
    expect(persisted).toContain('***')
    expect(persisted).toContain('content-type')
    wrapper.unmount()

    // Remounting reads the masked copy back, and the mask is not offered as a token.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const second = mountPanel()
    await flushPromises()

    expect(second.get('[data-testid="response-body"]').text()).not.toContain('real.token.value')
    expect(second.find('[data-testid="use-token-as-profile"]').exists()).toBe(false)
    second.unmount()
  })

  it('takes the token of a login as the profile and lets the server replace the previous login in one request', async () => {
    const storedProfile = (id: string, baseUrl = '') => ({
      id, label: 'Token from /users/{id}', base_url: baseUrl, scheme: 'bearer', credential_header: null, credential_hint: '…',
    })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        profiles: [storedProfile('old', 'https://old.example.com/api'), { ...storedProfile('mine'), label: 'Mine' }],
      }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{"token":"fresh.token"}' }))
      .mockResolvedValueOnce(jsonResponse({ profile: storedProfile('new'), replaced: ['old'] }, 201))
    vi.stubGlobal('fetch', fetchMock)
    setSelectedProfileId('old')
    setPlainBaseUrl('https://old.example.com/api')
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="body-editor"]').setValue('{"email":"a@b.test","password":"hunter2"}')
    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    // Replacement is the server's, keyed by the operation: the client deletes nothing.
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
    expect(fetchMock.mock.calls[2][0]).toMatch(/\/try-it\/profiles$/)
    expect(fetchMock.mock.calls[2][1].method).toBe('POST')
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toMatchObject({
      scheme: 'bearer', credential: 'fresh.token', source: operation.key, label: 'Token from /users/{id}',
    })
    expect(profiles.value.map((profile) => profile.id)).toEqual(['mine', 'new'])
    expect(selectedProfileId.value).toBe('new')
    // The replaced profile was the selected one: its target is released with it, so the
    // new token is not sent to the old environment.
    expect(plainBaseUrl.value).toBe('')
    wrapper.unmount()
  })

  it('leaves the list and the selection untouched when saving the login token fails', async () => {
    const storedProfile = {
      id: 'old', label: 'Token from /users/{id}', base_url: 'https://old.example.com/api', scheme: 'bearer', credential_header: null, credential_hint: '…',
    }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [storedProfile] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{"token":"fresh.token"}' }))
      .mockResolvedValueOnce(jsonResponse({ message: 'Server Error' }, 500))
    vi.stubGlobal('fetch', fetchMock)
    setSelectedProfileId('old')
    setPlainBaseUrl('https://old.example.com/api')
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="body-editor"]').setValue('{"email":"a@b.test","password":"hunter2"}')
    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
    expect(profiles.value.map((profile) => profile.id)).toEqual(['old'])
    expect(selectedProfileId.value).toBe('old')
    expect(plainBaseUrl.value).toBe('https://old.example.com/api')
    wrapper.unmount()
  })

  it('only offers the token of a request that sent no credential', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{"token":"device.token"}' }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="use-token-as-profile"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('prefills the body from a referenced schema when the spec ships no example', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const wrapper = mountPanel(schemaDocument, referencedBodyOperation())
    await flushPromises()

    expect(JSON.parse(wrapper.get<HTMLTextAreaElement>('[data-testid="body-editor"]').element.value))
      .toEqual({ phone: '', password: '' })
    wrapper.unmount()
  })

  it('prefers a hand-written AI example over the generated skeleton', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const withExample = referencedBodyOperation()
    withExample.operation['x-ai-examples'] = [
      { name: 'Unlock', request: { phone: '+905551112233' }, response: {} },
    ]
    const wrapper = mountPanel(schemaDocument, withExample)
    await flushPromises()

    expect(JSON.parse(wrapper.get<HTMLTextAreaElement>('[data-testid="body-editor"]').element.value))
      .toEqual({ phone: '+905551112233' })
    wrapper.unmount()
  })

  // Guards B1 (an unparseable body is never written to the draft store): the report's
  // first scenario, typed exactly as the report states it.
  it('keeps the password of an unfinished body out of the stored draft', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="body-editor"]').setValue('{"password":"review-secret"')
    await wrapper.vm.$nextTick()

    expect(wrapper.get<HTMLButtonElement>('[data-testid="send-request"]').element.disabled).toBe(true)
    // Still on screen: only the stored copy is narrowed.
    expect(wrapper.get<HTMLTextAreaElement>('[data-testid="body-editor"]').element.value)
      .toBe('{"password":"review-secret"')
    expect(window.sessionStorage.getItem('api-dock:try-it-draft') ?? '').not.toContain('review-secret')
    expect(window.localStorage.getItem('api-dock:try-it') ?? '').not.toContain('review-secret')
    wrapper.unmount()
  })

  // Guards B1 (the request body schema, with its $ref, feeds the secret classifier): a
  // passphrase marked format: password and writeOnly is blanked in a valid body.
  it('keeps a schema-marked secret behind a component ref out of the stored draft', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const passphraseDocument: OpenApiDocument = {
      openapi: '3.1.0',
      paths: {},
      components: {
        schemas: {
          VaultRequest: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              passphrase: { type: 'string', format: 'password', writeOnly: true },
            },
          },
        },
      },
    }
    const passphraseOperation: OperationEntry = {
      key: 'post:/vault',
      method: 'post',
      path: '/vault',
      operation: {
        operationId: 'openVault',
        requestBody: {
          content: { 'application/json': { schema: { $ref: '#/components/schemas/VaultRequest' } } },
        },
        responses: { '200': { description: 'OK' } },
      },
      parameters: [],
    }
    const wrapper = mountPanel(passphraseDocument, passphraseOperation)
    await flushPromises()

    await wrapper.get('[data-testid="body-editor"]').setValue('{"title":"notes","passphrase":"schema-secret"}')
    await wrapper.vm.$nextTick()

    expect(wrapper.get<HTMLTextAreaElement>('[data-testid="body-editor"]').element.value)
      .toContain('schema-secret')
    const persisted = window.sessionStorage.getItem('api-dock:try-it-draft') ?? ''

    expect(persisted).not.toContain('schema-secret')
    expect(persisted).toContain('notes')
    wrapper.unmount()
  })

  // Guards B1 (only secret-bearing drafts are withheld): a non-secret half-typed body
  // survives a remount verbatim, so the fix does not just drop every invalid draft.
  it('restores a non-secret invalid draft verbatim after a remount', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const first = mountPanel()
    await flushPromises()

    await first.get('[data-testid="body-editor"]').setValue('{"title":"half')
    await first.vm.$nextTick()
    first.unmount()

    const second = mountPanel()
    await flushPromises()

    expect(second.get<HTMLTextAreaElement>('[data-testid="body-editor"]').element.value).toBe('{"title":"half')
    second.unmount()
  })
})

describe('TryItPanel schema-aware body', () => {
  it('switches between the JSON editor and the form, and form edits update the JSON', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const wrapper = mountPanel(plainDocument, formOperation())
    await flushPromises()

    await wrapper.get('[data-testid="body-view-form"]').trigger('click')

    expect(wrapper.find('[data-testid="body-editor"]').exists()).toBe(false)
    const nameInput = wrapper.get<HTMLInputElement>('[data-testid="body-form"] input[type="text"]')
    await nameInput.setValue('Ada')

    await wrapper.get('[data-testid="body-view-json"]').trigger('click')

    const editor = wrapper.get<HTMLTextAreaElement>('[data-testid="body-editor"]')
    expect(JSON.parse(editor.element.value)).toMatchObject({ name: 'Ada' })
    // Text that does not parse has no value to edit: the form is offered again only once it does.
    await editor.setValue('{broken')
    expect(wrapper.get<HTMLButtonElement>('[data-testid="body-view-form"]').element.disabled).toBe(true)
    expect(wrapper.get('[data-testid="body-error"]').text()).toBe(t('tryIt.invalidJson'))
    wrapper.unmount()
  })

  it('lists a missing required field and a required parameter but keeps sending enabled', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{}' }))
    vi.stubGlobal('fetch', fetchMock)
    const entry = formOperation()
    entry.parameters = [{ name: 'X-Tenant', in: 'header', required: true, schema: { type: 'string' } }]
    const wrapper = mountPanel(plainDocument, entry)
    await flushPromises()

    await wrapper.get('[data-testid="body-editor"]').setValue('{"age": 3}')

    const issues = wrapper.get('[data-testid="request-issues"]').text()
    expect(issues).toContain(t('validation.required', { path: 'name' }))
    expect(issues).toContain(t('validation.requiredParameter', { path: 'X-Tenant', expected: 'header' }))
    const send = wrapper.get<HTMLButtonElement>('[data-testid="send-request"]')
    expect(send.element.disabled).toBe(false)

    await send.trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('sends a multipart body as form fields and base64 files that never reach web storage', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{}' }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel(plainDocument, uploadOperation())
    await flushPromises()

    await wrapper.get('[data-testid="body-editor"]').setValue('{"title":"Hi","meta":{"tag":"x"},"avatar":"stale"}')
    expect(wrapper.get('[data-testid="request-issues"]').text())
      .toContain(t('validation.requiredFile', { path: 'avatar' }))

    await wrapper.get('[data-testid="body-view-form"]').trigger('click')
    const [avatarInput, docsInput] = wrapper.findAll('[data-testid="body-form"] input[type="file"]')
    await chooseFiles(avatarInput.element as HTMLInputElement, [
      new File(['hello'], 'avatar.png', { type: 'image/png' }),
    ])
    await chooseFiles(docsInput.element as HTMLInputElement, [
      new File(['one'], 'one.txt', { type: 'text/plain' }),
      new File(['two'], 'two.bin', { type: '' }),
    ])
    expect(wrapper.find('[data-testid="request-issues"]').exists()).toBe(false)

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await flushPromises()

    const sent = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as Record<string, unknown>
    expect(sent.body_type).toBe('multipart')
    expect(sent.body).toBeUndefined()
    // The file property is a part of its own, never a text field — whatever the JSON says.
    expect(sent.form_fields).toEqual([
      { name: 'title', value: 'Hi' },
      { name: 'meta[tag]', value: 'x' },
    ])
    expect(sent.form_files).toEqual([
      { name: 'avatar', filename: 'avatar.png', content_type: 'image/png', data: btoa('hello') },
      { name: 'docs[]', filename: 'one.txt', content_type: 'text/plain', data: btoa('one') },
      { name: 'docs[]', filename: 'two.bin', data: btoa('two') },
    ])

    const stored = [window.sessionStorage, window.localStorage]
      .flatMap((storage) => Object.keys(storage).map((key) => storage.getItem(key) ?? ''))
      .join('\n')
    for (const leaked of ['avatar.png', 'one.txt', btoa('hello'), btoa('one')]) {
      expect(stored).not.toContain(leaked)
    }
    wrapper.unmount()
  })

  it('sends the request as it was when send was pressed, whatever is edited while files are read', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{}' }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel(plainDocument, uploadOperation())
    await flushPromises()

    await wrapper.get('[data-testid="body-editor"]').setValue('{"title":"Hi"}')
    await wrapper.get('[data-testid="body-view-form"]').trigger('click')
    const [avatarInput] = wrapper.findAll('[data-testid="body-form"] input[type="file"]')
    await chooseFiles(avatarInput.element as HTMLInputElement, [new File(['hello'], 'avatar.png', { type: 'image/png' })])

    // The click runs up to the file read; the edit lands while it is still pending.
    void wrapper.get('[data-testid="send-request"]').trigger('click')
    const title = wrapper.get('[data-testid="body-form"] input[type="text"]').element as HTMLInputElement
    title.value = 'Edited'
    title.dispatchEvent(new Event('input'))
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await flushPromises()

    const sent = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as Record<string, unknown>
    expect(sent.form_fields).toEqual([{ name: 'title', value: 'Hi' }])
    expect(sent.form_files).toEqual([
      { name: 'avatar', filename: 'avatar.png', content_type: 'image/png', data: btoa('hello') },
    ])
    wrapper.unmount()
  })

  it('reports a response field whose type does not match the status schema', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{"id":"1"}' }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel(plainDocument, formOperation())
    await flushPromises()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    const check = wrapper.get('[data-testid="response-check"]')
    expect(check.text()).toBe(t('validation.responseIssueCount', { count: 1 }))
    await check.trigger('click')
    await flushPromises()

    expect(window.document.querySelector('[data-testid="response-issues"]')?.textContent)
      .toContain(t('validation.type', { path: 'id', expected: 'integer', actual: 'string' }))
    wrapper.unmount()
  })

  it.each([
    [{ status: 404, headers: {}, body: '{"id":"1"}' }, 'noSchema'],
    [{ status: 200, headers: {}, body: '<html>', truncated: false }, 'notJson'],
    [{ status: 200, headers: {}, body: '{"id":', truncated: true }, 'truncated'],
    [{ status: 200, headers: {}, body: '[binary]', binary: true }, 'binary'],
  ] as const)('skips the response check with a note (%j)', async (result, state) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse(result))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel(plainDocument, formOperation())
    await flushPromises()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-testid="response-check"]').trigger('click')
    await flushPromises()

    expect(window.document.querySelector('[data-testid="response-issues"]')?.textContent)
      .toContain(t(`validation.${state}`, { status: result.status }))
    wrapper.unmount()
  })

  it('sends a JSON operation exactly as before: no multipart keys, the editor text as body', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: '{}' }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    const raw = String(fetchMock.mock.calls.at(-1)?.[1]?.body)
    const sent = JSON.parse(raw) as Record<string, unknown>
    const { method, path, query, headers, body, ...target } = sent

    expect(Object.keys(target).every((key) => ['url', 'server', 'server_variables', 'server_variable_spec'].includes(key)))
      .toBe(true)
    expect(raw).toBe(JSON.stringify({
      method: 'POST',
      path: '/users/42',
      query: { sort: 'name' },
      headers: { Accept: 'application/json' },
      ...target,
      body: JSON.stringify({ active: true }, null, 2),
    }))
    expect([method, path, query, headers, body]).not.toContain(undefined)
    wrapper.unmount()
  })

  it('allows sending an empty body on DELETE/POST and a raw non-JSON body, and recognises +json media types', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 204, headers: {}, body: '' }))
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
      .mockResolvedValueOnce(jsonResponse({ status: 200, headers: {}, body: 'ok' }))
      .mockResolvedValueOnce(jsonResponse({ profiles: [] }))
    vi.stubGlobal('fetch', fetchMock)

    const deleteOp: OperationEntry = {
      key: 'delete:/users/{id}',
      method: 'delete',
      path: '/users/{id}',
      operation: { responses: { '204': { description: 'No Content' } } },
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', default: '42' } }],
    }
    const delWrapper = mountPanel(plainDocument, deleteOp)
    await flushPromises()

    expect(delWrapper.get<HTMLTextAreaElement>('[data-testid="body-editor"]').element.value).toBe('')
    expect(delWrapper.get<HTMLButtonElement>('[data-testid="send-request"]').element.disabled).toBe(false)
    await delWrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    const sentDelete = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as Record<string, unknown>
    expect(sentDelete.body).toBeUndefined()
    delWrapper.unmount()

    const rawOp: OperationEntry = {
      key: 'post:/webhook',
      method: 'post',
      path: '/webhook',
      operation: {
        requestBody: { content: { 'text/plain': { schema: { type: 'string' } } } },
        responses: { '200': { description: 'OK' } },
      },
      parameters: [],
    }
    const rawWrapper = mountPanel(plainDocument, rawOp)
    await flushPromises()

    await rawWrapper.get('[data-testid="body-editor"]').setValue('plain-webhook-payload')
    expect(rawWrapper.get<HTMLButtonElement>('[data-testid="send-request"]').element.disabled).toBe(false)
    await rawWrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()

    const sentRaw = JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body)) as Record<string, unknown>
    expect(sentRaw.body).toBe('plain-webhook-payload')
    expect(sentRaw.headers).toEqual({ 'Content-Type': 'text/plain' })
    rawWrapper.unmount()

    const vendorJsonOp: OperationEntry = {
      key: 'patch:/people/{id}',
      method: 'patch',
      path: '/people/{id}',
      operation: {
        requestBody: {
          content: {
            'application/merge-patch+json': {
              schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
            },
          },
        },
        responses: { '200': { description: 'OK' } },
      },
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', default: '1' } }],
    }
    const vendorWrapper = mountPanel(plainDocument, vendorJsonOp)
    await flushPromises()

    expect(vendorWrapper.find('[data-testid="body-view-form"]').exists()).toBe(true)
    await vendorWrapper.get('[data-testid="body-editor"]').setValue('{}')
    expect(vendorWrapper.get('[data-testid="request-issues"]').text())
      .toContain(t('validation.required', { path: 'name' }))
    vendorWrapper.unmount()
  })

  it('sends and samples the declared vendor JSON media type unless the reader set a Content-Type', async () => {
    const fetchMock = vi.fn(async (url: string) => jsonResponse(
      url.endsWith('/try-it') ? { status: 200, headers: {}, body: '{}' } : { profiles: [] },
    ))
    vi.stubGlobal('fetch', fetchMock)
    const vendorOp: OperationEntry = {
      key: 'patch:/people',
      method: 'patch',
      path: '/people',
      operation: {
        requestBody: { content: { 'application/merge-patch+json': { example: { name: 'Ann' } } } },
        responses: { '200': { description: 'OK' } },
      },
      parameters: [{ name: 'content-type', in: 'header', schema: { type: 'string' } }],
    }
    const wrapper = mountPanel(plainDocument, vendorOp)
    await flushPromises()

    expect(wrapper.get('[data-testid="curl-sample"]').text())
      .toContain("--header 'Content-Type: application/merge-patch+json'")
    await wrapper.get('[data-testid="sample-laravel"]').trigger('click')
    expect(wrapper.get('[data-testid="sample-code-laravel"]').text())
      .toContain("'Content-Type' => 'application/merge-patch+json'")

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()
    expect(sentPayload(fetchMock).headers).toEqual({ 'Content-Type': 'application/merge-patch+json' })
    await wrapper.get('[data-testid="sample-pest"]').trigger('click')
    expect(wrapper.get('[data-testid="sample-code-pest"]').text()).toContain('application/merge-patch+json')

    await wrapper.get('[data-testid="parameter-header-content-type"]').setValue('application/json')
    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()
    expect(sentPayload(fetchMock).headers).toEqual({ 'content-type': 'application/json' })
    wrapper.unmount()
  })

  it('checks a body against every allOf branch, and leaves file fields to the file check', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const code: OperationEntry = {
      ...formOperation(),
      operation: {
        requestBody: {
          content: {
            'application/json': {
              schema: { allOf: [{ type: 'string', pattern: '^A' }, { type: 'string', pattern: 'Z$' }] },
            },
          },
        },
        responses: { '200': { description: 'OK' } },
      },
    }
    const wrapper = mountPanel(plainDocument, code)
    await flushPromises()

    await wrapper.get('[data-testid="body-editor"]').setValue('"BZ"')
    expect(wrapper.get('[data-testid="request-issues"]').text()).toContain('^A')
    await wrapper.get('[data-testid="body-editor"]').setValue('"AZ"')
    expect(wrapper.find('[data-testid="request-issues"]').exists()).toBe(false)
    wrapper.unmount()

    const upload = mountPanel(plainDocument, uploadOperation())
    await flushPromises()
    await upload.get('[data-testid="body-editor"]').setValue('{}')
    expect(upload.findAll('[data-testid="request-issues"] li').map((item) => item.text())).toEqual([
      t('validation.required', { path: 'title' }),
      t('validation.requiredFile', { path: 'avatar' }),
    ])
    upload.unmount()
  })

  it('replaces the previous request with an imported cURL command, body and files included', async () => {
    const fetchMock = vi.fn(async (url: string) => jsonResponse(
      url.endsWith('/try-it') ? { status: 200, headers: {}, body: '{}' } : { profiles: [] },
    ))
    vi.stubGlobal('fetch', fetchMock)
    const upload = uploadOperation()
    const wrapper = mountPanel(plainDocument, {
      ...upload,
      parameters: [
        { name: 'filter', in: 'query', schema: { type: 'string' } },
        { name: 'X-Tenant', in: 'header', schema: { type: 'string' } },
        { name: 'X-Api-Key', in: 'header', schema: { type: 'string' } },
      ],
    })
    await flushPromises()

    await importCurl(wrapper, `curl -X PUT 'https://acme.example.com/api/avatars?filter=old' -H 'X-Tenant: acme' -d '{"title":"Old"}'`)
    await wrapper.get('[data-testid="parameter-header-X-Api-Key"]').setValue('typed-by-reader')
    await wrapper.get('[data-testid="body-view-form"]').trigger('click')
    const [avatarInput] = wrapper.findAll('[data-testid="body-form"] input[type="file"]')
    await chooseFiles(avatarInput.element as HTMLInputElement, [new File(['x'], 'old.png')])

    await importCurl(
      wrapper,
      "curl -X POST 'https://acme.example.com/api/avatars' -u 'bob:import-secret' -b 'sid=import-secret' -H 'Authorization: Bearer import-secret' -H 'X-Api-Key: import-secret'",
    )
    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await vi.waitFor(() => expect(sentPayload(fetchMock)).toBeDefined())

    const sent = sentPayload(fetchMock)
    expect([sent.method, sent.query, sent.headers, sent.form_fields, sent.form_files])
      .toEqual(['POST', {}, { 'X-Api-Key': 'typed-by-reader' }, [], []])
    expect(JSON.stringify(sent)).not.toContain('import-secret')
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain('import-secret')
    wrapper.unmount()
  })

  it.each(['delete', 'get'] as const)('selects the method curl itself would send on a %s operation', async (operationMethod) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const wrapper = mountPanel(plainDocument, {
      key: `${operationMethod}:/users/{id}`,
      method: operationMethod,
      path: '/users/{id}',
      operation: { responses: { '200': { description: 'OK' } } },
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
    })
    await flushPromises()
    const url = 'https://acme.example.com/api/users/7'
    const selected: Record<string, string> = {}
    const expected = {
      [`curl ${url}`]: 'GET',
      [`curl -G -d a=1 ${url}`]: 'GET',
      [`curl --get --data @filter.txt ${url}`]: 'GET',
      [`curl -I ${url}`]: 'HEAD',
      [`curl -I -G -d a=1 ${url}`]: 'HEAD',
      [`curl -d '{}' ${url}`]: 'POST',
      [`curl --json @body.json ${url}`]: 'POST',
      [`curl -F a=1 ${url}`]: 'POST',
      [`curl --form-string a=1 ${url}`]: 'POST',
      [`curl -sT report.csv ${url}`]: 'PUT',
      [`curl --upload-file report.csv ${url}`]: 'PUT',
      [`curl -X PATCH ${url}`]: 'PATCH',
      [`curl -X GET -d '{}' ${url}`]: 'GET',
      // Flags after a pipe or `&&` belong to another program.
      [`curl -s ${url} | cut -d, -f1`]: 'GET',
      [`curl ${url} |awk -F, '{print $1}'`]: 'GET',
      [`curl ${url} && rsync -T /tmp a b`]: 'GET',
      [`curl ${url}| grep -F id`]: 'GET',
      [`curl '${url}'; tar -T list`]: 'GET',
      [`curl '${url}?a=1;b|c' -d 'x|y; z' | jq .`]: 'POST',
      // Not a method the proxy sends: never the operation's own verb instead.
      [`curl -X TRACE ${url}`]: 'GET',
    }

    for (const command of Object.keys(expected)) {
      await importCurl(wrapper, command)
      selected[command] = wrapper.get<HTMLSelectElement>('[data-testid="method-input"]').element.value
    }

    expect(selected).toEqual(expected)
    wrapper.unmount()
  })

  it('checks a multipart variant against the files actually selected', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const importOperation = (rule: Record<string, unknown>): OperationEntry => ({
      key: 'post:/imports',
      method: 'post',
      path: '/imports',
      operation: {
        requestBody: {
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                properties: { file: { type: 'string', format: 'binary' }, url: { type: 'string' } },
                ...rule,
              },
            },
          },
        },
        responses: { '200': { description: 'OK' } },
      },
      parameters: [],
    })
    const variant = t('validation.variant', { path: t('validation.root'), expected: '', actual: 'object' })
    const issuesOf = (wrapper: ReturnType<typeof mountPanel>) =>
      wrapper.findAll('[data-testid="request-issues"] li').map((item) => item.text())

    const either = mountPanel(plainDocument, importOperation({ oneOf: [{ required: ['file'] }, { required: ['url'] }] }))
    await flushPromises()
    // The text key is never sent as a file, so it must not satisfy the file branch either.
    await either.get('[data-testid="body-editor"]').setValue('{"url":"https://x.test/a.csv","file":"stale"}')
    expect(issuesOf(either)).toEqual([])
    await either.get('[data-testid="body-editor"]').setValue('{}')
    expect(issuesOf(either)).toEqual([variant])
    either.unmount()

    const notBoth = mountPanel(plainDocument, importOperation({ not: { required: ['file', 'url'] } }))
    await flushPromises()
    await notBoth.get('[data-testid="body-editor"]').setValue('{"url":"https://x.test/a.csv"}')
    expect(issuesOf(notBoth)).toEqual([])
    await notBoth.get('[data-testid="body-view-form"]').trigger('click')
    const fileInput = notBoth.get('[data-testid="body-form"] input[type="file"]')
    await chooseFiles(fileInput.element as HTMLInputElement, [new File(['x'], 'a.csv')])
    expect(issuesOf(notBoth)).toEqual([variant])
    notBoth.unmount()
  })
})

/** The last payload posted to the proxy. */
function sentPayload(fetchMock: { mock: { calls: unknown[][] } }): Record<string, unknown> {
  const call = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/try-it')).at(-1)

  return JSON.parse(String((call?.[1] as RequestInit).body)) as Record<string, unknown>
}

async function importCurl(wrapper: ReturnType<typeof mountPanel>, command: string): Promise<void> {
  await wrapper.get('[data-testid="open-curl-import"]').trigger('click')
  const textarea = window.document.body.querySelector<HTMLTextAreaElement>('[data-testid="curl-import-textarea"]')
  textarea!.value = command
  textarea!.dispatchEvent(new Event('input'))
  window.document.body.querySelector('.curl-import-form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await flushPromises()
}

const plainDocument: OpenApiDocument = {
  openapi: '3.1.0',
  servers: [{ url: 'https://acme.example.com/api' }],
  paths: {},
}

describe('TryItPanel code samples', () => {
  const builders = {
    curl: buildCurlSample,
    laravel: buildLaravelSample,
    guzzle: buildGuzzleSample,
    fetch: buildFetchSample,
  }
  // What the default operation's inputs amount to before the reader touches anything.
  const initialState: SampleState = {
    method: 'POST',
    baseUrl: 'https://acme.example.com/api',
    path: '/users/42',
    query: { sort: 'name' },
    headers: { Accept: 'application/json' },
    body: { active: true },
    profile: undefined,
    bodyType: 'json',
    formFields: undefined,
    files: [],
  }

  it('renders each language tab from its builder and keeps the curl test id on cURL', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const wrapper = mountPanel()
    await flushPromises()

    expect(wrapper.get('[data-testid="sample-curl"]').attributes('aria-selected')).toBe('true')
    expect(wrapper.get('[data-testid="curl-sample"]').element.textContent).toBe(buildCurlSample(initialState))

    for (const language of ['laravel', 'guzzle', 'fetch'] as const) {
      await wrapper.get(`[data-testid="sample-${language}"]`).trigger('click')

      expect(wrapper.find('[data-testid="curl-sample"]').exists()).toBe(false)
      expect(wrapper.get(`[data-testid="sample-${language}"]`).attributes('aria-selected')).toBe('true')
      expect(wrapper.get(`[data-testid="sample-code-${language}"]`).element.textContent)
        .toBe(builders[language](initialState))
    }
    wrapper.unmount()
  })

  it('copies the sample of the active tab', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('[data-testid="copy-sample"]').trigger('click')
    await wrapper.get('[data-testid="sample-guzzle"]').trigger('click')
    await wrapper.get('[data-testid="copy-sample"]').trigger('click')

    expect(writeText.mock.calls.map(([text]) => text)).toEqual([
      buildCurlSample(initialState),
      buildGuzzleSample(initialState),
    ])
    wrapper.unmount()
  })

  it('moves between the language tabs with the arrow keys', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const wrapper = mountPanel()
    await flushPromises()

    const list = wrapper.get('[role="tablist"]')
    await list.trigger('keydown', { key: 'ArrowLeft' })
    expect(wrapper.get('[data-testid="sample-pest"]').attributes('aria-selected')).toBe('true')
    await list.trigger('keydown', { key: 'ArrowRight' })
    expect(wrapper.get('[data-testid="sample-curl"]').attributes('tabindex')).toBe('0')
    expect(wrapper.get('[data-testid="sample-laravel"]').attributes('tabindex')).toBe('-1')
    wrapper.unmount()
  })

  it('builds the live samples from the multipart fields and the chosen file names', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ profiles: [] })))
    const wrapper = mountPanel(plainDocument, uploadOperation())
    await flushPromises()

    await wrapper.get('[data-testid="body-editor"]').setValue('{"title":"Hi","avatar":"stale"}')
    await wrapper.get('[data-testid="body-view-form"]').trigger('click')
    const [avatarInput, docsInput] = wrapper.findAll('[data-testid="body-form"] input[type="file"]')
    await chooseFiles(avatarInput.element as HTMLInputElement, [new File(['secret-bytes'], 'avatar.png')])
    await chooseFiles(docsInput.element as HTMLInputElement, [new File(['one'], 'one.txt')])

    const expected: SampleState = {
      method: 'POST',
      baseUrl: 'https://acme.example.com/api',
      path: '/avatars',
      query: {},
      headers: {},
      body: { title: 'Hi', avatar: 'stale' },
      profile: undefined,
      bodyType: 'multipart',
      formFields: { title: 'Hi' },
      files: [
        { name: 'avatar', filename: 'avatar.png' },
        { name: 'docs[]', filename: 'one.txt' },
      ],
    }
    const curl = wrapper.get('[data-testid="curl-sample"]').element.textContent ?? ''
    expect(curl).toContain("--form 'avatar=@\"avatar.png\"'")
    expect(curl).toContain("--form 'docs[]=@\"one.txt\"'")
    expect(curl).not.toContain('stale')
    expect(curl).not.toContain('secret-bytes')

    await wrapper.get('[data-testid="sample-laravel"]').trigger('click')
    expect(wrapper.get('[data-testid="sample-code-laravel"]').element.textContent)
      .toBe(buildLaravelSample(expected))
    wrapper.unmount()
  })
})

describe('TryItPanel Pest draft', () => {
  const proxyResult = {
    status: 201,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: { id: 9, name: 'response-value-77' } }),
    url: 'https://acme.example.com/api/users/42',
  }

  async function sendWith(profileList: unknown[] = []) {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ profiles: profileList }))
      .mockResolvedValueOnce(jsonResponse(proxyResult))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mountPanel()
    await flushPromises()

    return wrapper
  }

  it('shows the hint and no copy button before the first send', async () => {
    const wrapper = await sendWith()
    await wrapper.get('[data-testid="sample-pest"]').trigger('click')

    expect(wrapper.get('[data-testid="pest-hint"]').text()).toBe(t('tryIt.pestHint'))
    expect(wrapper.find('[data-testid="sample-code-pest"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="copy-sample"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows the draft of the sent request with its review note, and copies it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const wrapper = await sendWith()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-testid="sample-pest"]').trigger('click')

    const draft = wrapper.get('[data-testid="sample-code-pest"]').element.textContent ?? ''
    expect(wrapper.find('[data-testid="pest-hint"]').exists()).toBe(false)
    // The server's own path (`https://{tenant}.example.com/api`) is part of the app route.
    expect(draft).toContain("it('POST /api/users/42 returns 201', function () {")
    expect(draft).toContain("->postJson('/api/users/42?sort=name', [")
    expect(draft).toContain("'active' => true")
    expect(draft).toContain("'Accept' => 'application/json'")
    expect(draft).toContain("'data' => [")
    expect(draft).not.toContain('response-value-77')
    expect(wrapper.get('[data-testid="pest-review-note"]').text()).toBe(t('tryIt.pestReviewNote'))

    await wrapper.get('[data-testid="copy-sample"]').trigger('click')
    expect(writeText).toHaveBeenCalledWith(draft)
    wrapper.unmount()
  })

  it('never carries the profile hint or a secret body value of the sent request', async () => {
    const profile = tryItProfile({ credential_hint: '****ab12' })
    const wrapper = await sendWith([profile])

    await wrapper.get('[data-testid="profile-select"]').setValue(profile.id)
    await wrapper.get('[data-testid="body-editor"]').setValue('{"email":"a@b.test","password":"hunter2-sent-secret"}')
    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-testid="sample-pest"]').trigger('click')

    const draft = wrapper.get('[data-testid="sample-code-pest"]').element.textContent ?? ''
    expect(draft).toContain("->withToken('<token>')")
    expect(draft).toContain("'password' => ''")
    expect(draft).not.toContain('ab12')
    expect(draft).not.toContain('hunter2-sent-secret')
    // The masked hint stays out of the notes under the Pest tab as well.
    expect(wrapper.get('.code-sample').text()).not.toContain('ab12')
    wrapper.unmount()
  })

  it('keeps describing the sent request when the inputs change afterwards', async () => {
    const wrapper = await sendWith()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-testid="sample-pest"]').trigger('click')
    const before = wrapper.get('[data-testid="sample-code-pest"]').element.textContent

    await wrapper.get('[data-testid="parameter-path-id"]').setValue('77')
    await wrapper.get('[data-testid="parameter-query-sort"]').setValue('created_at')
    await wrapper.get('[data-testid="body-editor"]').setValue('{"active":false,"note":"edited"}')

    expect(wrapper.get('[data-testid="sample-code-pest"]').element.textContent).toBe(before)
    expect(before).not.toContain('edited')
    wrapper.unmount()
  })

  it('drops the draft when the operation changes', async () => {
    const wrapper = await sendWith()

    await wrapper.get('[data-testid="send-request"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-testid="sample-pest"]').trigger('click')
    expect(wrapper.find('[data-testid="sample-code-pest"]').exists()).toBe(true)

    await wrapper.setProps({ operation: { ...operation, key: 'post:/users/{id}/other' } })

    expect(wrapper.find('[data-testid="pest-hint"]').exists()).toBe(true)
    wrapper.unmount()
  })
})

function formOperation(): OperationEntry {
  return {
    key: 'post:/people',
    method: 'post',
    path: '/people',
    operation: {
      operationId: 'createPerson',
      requestBody: {
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: { name: { type: 'string' }, age: { type: 'integer' } },
              required: ['name'],
            },
          },
        },
      },
      responses: {
        '200': {
          description: 'OK',
          content: {
            'application/json': {
              schema: { type: 'object', properties: { id: { type: 'integer' } } },
            },
          },
        },
      },
    },
    parameters: [],
  }
}

function uploadOperation(): OperationEntry {
  return {
    key: 'post:/avatars',
    method: 'post',
    path: '/avatars',
    operation: {
      operationId: 'uploadAvatar',
      requestBody: {
        content: {
          'multipart/form-data': {
            schema: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                meta: { type: 'object', properties: { tag: { type: 'string' } } },
                avatar: { type: 'string', format: 'binary' },
                docs: { type: 'array', items: { type: 'string', format: 'binary' } },
              },
              required: ['title', 'avatar'],
            },
          },
        },
      },
      responses: { '200': { description: 'OK' } },
    },
    parameters: [],
  }
}

async function chooseFiles(input: HTMLInputElement, chosen: File[]): Promise<void> {
  Object.defineProperty(input, 'files', { value: chosen, configurable: true })
  input.dispatchEvent(new Event('change'))
  await flushPromises()
}

const secureDocument: OpenApiDocument = {
  openapi: '3.1.0',
  servers: [{ url: 'https://acme.example.com/api' }],
  paths: {},
  components: {
    securitySchemes: {
      queryKey: { type: 'apiKey', in: 'query', name: 'api_token' },
    },
  },
}

const secureOperation: OperationEntry = {
  key: 'get:/reports',
  method: 'get',
  path: '/reports',
  operation: { operationId: 'listReports', responses: { '200': { description: 'OK' } } },
  parameters: [
    { name: 'sort', in: 'query', schema: { type: 'string', default: 'name' } },
    { name: 'X-Api-Key', in: 'header', schema: { type: 'string' } },
    { name: 'signature', in: 'query', schema: { type: 'string', format: 'password' } },
    { name: 'api_token', in: 'query', schema: { type: 'string' } },
  ],
}

const schemaDocument: OpenApiDocument = {
  openapi: '3.1.0',
  paths: {},
  components: {
    schemas: {
      ParticipantUnlockRequest: {
        type: 'object',
        properties: {
          phone: { type: 'string', maxLength: 50 },
          password: { type: ['string', 'null'], maxLength: 255 },
        },
        required: ['phone'],
      },
    },
  },
}

function referencedBodyOperation(): OperationEntry {
  return {
    key: 'post:/participants/unlock',
    method: 'post',
    path: '/participants/unlock',
    operation: {
      operationId: 'unlockParticipant',
      requestBody: {
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ParticipantUnlockRequest' },
          },
        },
      },
      responses: { '200': { description: 'OK' } },
    },
    parameters: [],
  }
}

function mountPanel(
  panelDocument: OpenApiDocument = document,
  panelOperation: OperationEntry = operation,
) {
  return mount(TryItPanel, {
    props: {
      document: panelDocument,
      operation: panelOperation,
      baseUrl: '/api-dock',
      csrfToken: 'csrf-token',
    },
  })
}

function tryItProfile(overrides: Record<string, unknown> = {}) {
  return {
    id: 'profile-1',
    label: 'Staging',
    base_url: '',
    scheme: 'bearer',
    credential_header: null,
    credential_hint: '****ab12',
    ...overrides,
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response
}
