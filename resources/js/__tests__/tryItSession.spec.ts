import { afterEach, describe, expect, it, vi } from 'vitest'

import type { OpenApiDocument } from '@/types/openapi'

const STORAGE_KEY = 'api-dock:try-it'

const DRAFT_KEY = 'api-dock:try-it-draft'

afterEach(() => {
  vi.resetModules()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

describe('try-it session persistence', () => {
  it('restores persisted state after a simulated reload', async () => {
    const storage = storageStub()
    vi.stubGlobal('localStorage', storage)

    const session = await import('@/lib/tryItSession')
    session.setSelectedProfileId('profile-1')
    session.setSelectedServer('https://{tenant}.example.com/api')
    session.setServerVariables({ tenant: 'globex', region: 'eu-west' })
    session.setPlainBaseUrl('https://staging.example.com/api')

    vi.resetModules()
    const reloaded = await import('@/lib/tryItSession')

    expect(reloaded.selectedProfileId.value).toBe('profile-1')
    expect(reloaded.selectedServer.value).toBe('https://{tenant}.example.com/api')
    expect(reloaded.serverVariables.value).toEqual({ tenant: 'globex', region: 'eu-west' })
    expect(reloaded.plainBaseUrl.value).toBe('https://staging.example.com/api')
  })

  it('uses defaults when storage is missing', async () => {
    vi.stubGlobal('localStorage', storageStub())

    const session = await import('@/lib/tryItSession')

    expect(session.selectedProfileId.value).toBe('')
    expect(session.selectedServer.value).toBe('')
    expect(session.serverVariables.value).toEqual({})
    expect(session.plainBaseUrl.value).toBe('')
  })

  it('uses defaults without throwing when storage is malformed', async () => {
    vi.stubGlobal('localStorage', storageStub('{not-json'))

    const session = await import('@/lib/tryItSession')

    expect(session.selectedProfileId.value).toBe('')
    expect(session.selectedServer.value).toBe('')
    expect(session.serverVariables.value).toEqual({})
    expect(session.plainBaseUrl.value).toBe('')
  })

  it('drops a persisted profile id that is absent from the available profiles', async () => {
    const storage = storageStub(JSON.stringify({
      selectedProfileId: 'deleted-profile',
      serverVariables: { tenant: 'acme' },
      plainBaseUrl: 'https://staging.example.com/api',
    }))
    vi.stubGlobal('localStorage', storage)
    const session = await import('@/lib/tryItSession')

    session.discardMissingProfile(['profile-1', 'profile-2'])

    expect(session.selectedProfileId.value).toBe('')
    expect(JSON.parse(lastStoredValue(storage))).toMatchObject({ selectedProfileId: '' })
  })

  it('drops a released variable it has no default for, so the server default applies again', async () => {
    vi.stubGlobal('localStorage', storageStub(JSON.stringify({
      selectedProfileId: 'expired',
      serverVariables: { tenant: 'globex', region: 'eu' },
    })))
    const session = await import('@/lib/tryItSession')

    // A list refresh: it still knows the lost profile but no server defaults.
    session.discardMissingProfile(['other'], [
      { id: 'expired', base_url: '', server_variables: { tenant: 'globex' } },
    ])

    expect(session.serverVariables.value).toEqual({ region: 'eu' })
  })

  it('purges state another account left in this browser', async () => {
    const storage = storageStub(JSON.stringify({
      identity: 'account-a',
      selectedProfileId: 'profile-1',
      selectedServer: 'https://{tenant}.example.com/api',
      serverVariables: { tenant: 'acme' },
      plainBaseUrl: 'https://staging.example.com/api',
      operations: { 'get:/orders': { parameters: { status: 'paid' }, body: '' } },
    }))
    vi.stubGlobal('localStorage', storage)
    const session = await import('@/lib/tryItSession')
    expect(session.selectedProfileId.value).toBe('profile-1')

    session.bindIdentity('account-b')

    expect(storage.getItem(STORAGE_KEY)).toBeNull()
    expect(session.selectedProfileId.value).toBe('')
    expect(session.selectedServer.value).toBe('')
    expect(session.serverVariables.value).toEqual({})
    expect(session.plainBaseUrl.value).toBe('')
    expect(session.operationInputs.value).toEqual({})
  })

  it('purges an envelope written before identities were stamped', async () => {
    // Nothing proves an unstamped envelope belongs to whoever is reading now, so even
    // a guest — whose own stamp is '' — does not inherit it.
    const storage = storageStub(JSON.stringify({
      selectedProfileId: 'profile-1',
      plainBaseUrl: 'https://staging.example.com/api',
    }))
    vi.stubGlobal('localStorage', storage)
    const session = await import('@/lib/tryItSession')

    session.bindIdentity('')

    expect(storage.getItem(STORAGE_KEY)).toBeNull()
    expect(session.selectedProfileId.value).toBe('')
    expect(session.plainBaseUrl.value).toBe('')
  })

  it('keeps the state the bound account itself stored', async () => {
    const storage = storageStub(JSON.stringify({
      identity: 'account-a',
      selectedProfileId: 'profile-1',
      plainBaseUrl: 'https://staging.example.com/api',
    }))
    vi.stubGlobal('localStorage', storage)
    const session = await import('@/lib/tryItSession')

    session.bindIdentity('account-a')
    session.setSelectedServer('https://api.example.com')

    expect(session.selectedProfileId.value).toBe('profile-1')
    expect(JSON.parse(lastStoredValue(storage))).toMatchObject({
      identity: 'account-a',
      selectedProfileId: 'profile-1',
    })
  })

  it('never writes credentials, credential header values, or credential hints to storage', async () => {
    const rawCredential = 'raw-super-secret'
    const credentialHeaderValue = 'X-Api-Key raw-header-secret'
    const credentialHint = '****ab12'
    const storage = storageStub(JSON.stringify({
      selectedProfileId: 'profile-1',
      selectedServer: 'https://{tenant}.example.com/api',
      serverVariables: { tenant: 'acme' },
      plainBaseUrl: 'https://staging.example.com/api',
      credential: rawCredential,
      credential_header: credentialHeaderValue,
      credential_hint: credentialHint,
    }))
    vi.stubGlobal('localStorage', storage)
    const session = await import('@/lib/tryItSession')

    session.setSelectedProfileId('profile-2')

    const serialized = lastStoredValue(storage)
    expect(JSON.parse(serialized)).toEqual({
      identity: '',
      selectedProfileId: 'profile-2',
      selectedServer: 'https://{tenant}.example.com/api',
      serverVariables: { tenant: 'acme' },
      plainBaseUrl: 'https://staging.example.com/api',
    })
    expect(serialized).not.toContain(rawCredential)
    expect(serialized).not.toContain(credentialHeaderValue)
    expect(serialized).not.toContain(credentialHint)
    expect(serialized).not.toContain('credential')
    expect(serialized).not.toContain('credential_hint')
  })

  it('keeps the values the reader typed out of localStorage', async () => {
    // localStorage outlives the tab and is shared with whoever opens this browser
    // profile next; a draft is the request itself, so it belongs in neither.
    const storage = storageStub()
    vi.stubGlobal('localStorage', storage)
    const session = await import('@/lib/tryItSession')

    session.setOperationInputs('get:/participants', {
      parameters: { 'query:participant_id': 'p-4711' },
      body: '{"city":"ankara"}',
    })

    expect(storage.setItem).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(DRAFT_KEY) ?? '').toContain('p-4711')
  })

  it('purges drafts another account left in this tab', async () => {
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({
      identity: 'account-a',
      operations: { 'get:/orders': { parameters: { 'query:id': '7' }, body: '' } },
    }))
    vi.stubGlobal('localStorage', storageStub())
    const session = await import('@/lib/tryItSession')
    expect(session.operationInputs.value['get:/orders']).toBeDefined()

    session.bindIdentity('account-b')

    expect(session.operationInputs.value).toEqual({})
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull()
  })

  it('removes drafts an older version left in localStorage', async () => {
    // The envelope is rewritten on bind rather than on the next preference change:
    // a reader who changes nothing would otherwise keep the old drafts on disk.
    const storage = storageStub(JSON.stringify({
      identity: 'account-a',
      selectedProfileId: 'profile-1',
      operations: { 'get:/orders': { parameters: { 'query:participant_id': 'p-4711' }, body: '' } },
    }))
    vi.stubGlobal('localStorage', storage)
    const session = await import('@/lib/tryItSession')

    session.bindIdentity('account-a')

    const serialized = lastStoredValue(storage)
    expect(session.selectedProfileId.value).toBe('profile-1')
    expect(session.operationInputs.value).toEqual({})
    expect(serialized).not.toContain('p-4711')
    expect(JSON.parse(serialized).operations).toBeUndefined()
  })
})

describe('body credential names', () => {
  const bodyDocument: OpenApiDocument = {
    components: {
      schemas: {
        Passphrase: { type: 'string', format: 'password', writeOnly: true },
        Credentials: {
          type: 'object',
          properties: {
            email: { type: 'string' },
            passphrase: { $ref: '#/components/schemas/Passphrase' },
          },
        },
        // Self-referencing twice over: through array items and through a direct field.
        Node: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            node_key: { type: 'string', writeOnly: true },
            children: { type: 'array', items: { $ref: '#/components/schemas/Node' } },
            parent: { $ref: '#/components/schemas/Node' },
          },
        },
        Signup: {
          allOf: [
            { $ref: '#/components/schemas/Credentials' },
            {
              type: 'object',
              properties: {
                recovery_code: { type: 'string', writeOnly: true },
                profile: {
                  type: 'object',
                  properties: {
                    nickname: { type: 'string' },
                    pin: { type: 'string', format: 'password' },
                  },
                },
                devices: {
                  type: 'array',
                  items: { type: 'object', properties: { unlock_code: { type: 'string', writeOnly: true } } },
                },
                vault: {
                  type: 'object',
                  additionalProperties: { type: 'object', properties: { vault_key: { format: 'password' } } },
                },
                backup: { anyOf: [{ type: 'string', format: 'password' }, { type: 'null' }] },
                login: { oneOf: [{ type: 'object', properties: { otp: { type: 'string', writeOnly: true } } }] },
                tree: { $ref: '#/components/schemas/Node' },
              },
            },
          ],
        },
      },
    },
  }

  it('collects marked names through refs, allOf, nesting, items, maps, unions and cycles', async () => {
    const { bodySecretNames } = await import('@/lib/tryItSession')

    expect([...bodySecretNames({ $ref: '#/components/schemas/Signup' }, bodyDocument)].sort()).toEqual([
      'backup',
      'node_key',
      'otp',
      'passphrase',
      'pin',
      'recovery_code',
      'unlock_code',
      'vault_key',
    ])
  })

  it('returns no names for a missing or dangling schema', async () => {
    const { bodySecretNames } = await import('@/lib/tryItSession')

    expect(bodySecretNames(undefined, bodyDocument).size).toBe(0)
    expect(bodySecretNames({ $ref: '#/components/schemas/Missing' }, bodyDocument).size).toBe(0)
  })

  it('empties a body field the schema marks although no built-in name covers it', async () => {
    const { bodySecretNames, classifyInputs } = await import('@/lib/tryItSession')
    const customDoc: OpenApiDocument = {
      components: {
        schemas: {
          Codename: { type: 'string', format: 'password', writeOnly: true },
          CustomCredentials: {
            type: 'object',
            properties: {
              email: { type: 'string' },
              codename: { $ref: '#/components/schemas/Codename' },
            },
          },
        },
      },
    }
    const names = bodySecretNames({ $ref: '#/components/schemas/CustomCredentials' }, customDoc)

    expect(classifyInputs(
      { parameters: {}, body: '{"email":"a@b.test","codename":"review-secret"}' },
      [],
      undefined,
      names,
    ).body).toBe('{"email":"a@b.test","codename":""}')
    // A half-typed body naming the marked field is not kept at all.
    expect(classifyInputs({ parameters: {}, body: '{"codename":"hunter2"' }, [], undefined, names).body)
      .toBe('')
    // Without the schema's names the built-in list alone decides.
    expect(classifyInputs({ parameters: {}, body: '{"codename":"hunter2"}' }, [], undefined).body)
      .toBe('{"codename":"hunter2"}')
  })

  it('detects OAS 3.1 sibling secret markers on $ref, chained $refs, and $ref parameter schemas', async () => {
    const { bodySecretNames, classifyInputs } = await import('@/lib/tryItSession')
    const doc: OpenApiDocument = {
      openapi: '3.1.0',
      components: {
        schemas: {
          PlainCode: { type: 'string', minLength: 4 },
          SecretCode: { type: 'string', format: 'password', writeOnly: true },
          AliasedCode: { $ref: '#/components/schemas/SecretCode' },
          UnlockBody: {
            type: 'object',
            properties: {
              pin: { $ref: '#/components/schemas/PlainCode', format: 'password', writeOnly: true } as unknown as { $ref: string },
              passphrase: { $ref: '#/components/schemas/AliasedCode' },
            },
          },
        },
      },
    }

    const names = bodySecretNames({ $ref: '#/components/schemas/UnlockBody' }, doc)
    expect([...names].sort()).toEqual(['passphrase', 'pin'])

    const classified = classifyInputs(
      {
        parameters: { 'query:pin': '4321-secret', 'query:page': '2' },
        body: '{"pin":"9988","passphrase":"chained-secret"}',
      },
      [
        { name: 'pin', in: 'query', schema: { $ref: '#/components/schemas/AliasedCode' } },
        { name: 'page', in: 'query', schema: { type: 'integer' } },
      ],
      undefined,
      names,
      doc,
    )

    expect(classified.parameters).toEqual({ 'query:page': '2' })
    expect(classified.body).toBe('{"pin":"","passphrase":""}')
  })
})

function storageStub(initialValue: string | null = null): Storage {
  let value = initialValue

  return {
    get length() {
      return value === null ? 0 : 1
    },
    clear: vi.fn(() => {
      value = null
    }),
    getItem: vi.fn((key: string) => key === STORAGE_KEY ? value : null),
    key: vi.fn((index: number) => index === 0 && value !== null ? STORAGE_KEY : null),
    removeItem: vi.fn((key: string) => {
      if (key === STORAGE_KEY) {
        value = null
      }
    }),
    setItem: vi.fn((key: string, nextValue: string) => {
      if (key === STORAGE_KEY) {
        value = nextValue
      }
    }),
  }
}

function lastStoredValue(storage: Storage): string {
  const setItem = vi.mocked(storage.setItem)
  const call = setItem.mock.calls.at(-1)

  expect(call?.[0]).toBe(STORAGE_KEY)

  return String(call?.[1])
}
