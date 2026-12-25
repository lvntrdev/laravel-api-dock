import { describe, expect, it } from 'vitest'

import { flattenFormFields } from '@/lib/codeSamples'
import { buildPestDraft } from '@/lib/pestDraft'
import type { PestDraftInput } from '@/lib/pestDraft'
import type { EditableParameter, TryItProfile } from '@/lib/tryIt'

const TODO_LINE = '// TODO: request body omitted — it could not be checked for credentials.'

function input(overrides: Partial<PestDraftInput> = {}): PestDraftInput {
  return {
    method: 'POST',
    path: '/api/orders',
    query: {},
    headers: {},
    body: '',
    bodyType: 'json',
    formFields: undefined,
    files: [],
    profile: null,
    parameters: [],
    securitySchemes: {},
    schemaSecretNames: new Set<string>(),
    response: { status: 200, body: '' },
    ...overrides,
  }
}

function parameter(name: string, location: string, value: string): EditableParameter {
  return { name, in: location, value }
}

function profile(overrides: Partial<TryItProfile> = {}): TryItProfile {
  return {
    id: 'p1',
    label: 'Staging',
    base_url: 'https://staging.example.test',
    scheme: 'bearer',
    credential_header: null,
    credential_hint: 'sk-live-••••9f2c',
    ...overrides,
  }
}

describe('buildPestDraft secrets', () => {
  const secrets = {
    hint: 'sk-live-••••9f2c',
    bearer: 'Bearer eyJhbGciOiJIUzI1NiJ9.c2VjcmV0.SIGNATURE',
    apiKey: 'xk_live_51HxQkF9aZ',
    querySecret: 'qs-7781-secret',
    password: 'hunter2-correct-horse',
    passphrase: 'open-sesame-4410',
    accessToken: 'at_9c1e7f2b44d0',
  }

  const output = buildPestDraft(input({
    method: 'POST',
    path: '/api/sessions',
    query: { api_token: secrets.querySecret, page: '2' },
    headers: {
      Authorization: secrets.bearer,
      'X-Api-Key': secrets.apiKey,
      Accept: 'application/json',
      'accept-language': 'tr',
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
    },
    parameters: [
      parameter('Authorization', 'header', secrets.bearer),
      parameter('X-Api-Key', 'header', secrets.apiKey),
      parameter('api_token', 'query', secrets.querySecret),
      parameter('page', 'query', '2'),
    ],
    body: JSON.stringify({ email: 'jane@example.test', password: secrets.password, passphrase: secrets.passphrase }),
    schemaSecretNames: new Set(['passphrase']),
    profile: profile(),
    response: {
      status: 201,
      body: JSON.stringify({ access_token: secrets.accessToken, user: { id: 7, roles: [{ name: 'admin' }] } }),
    },
  }))

  it.each(Object.entries(secrets))('never contains the %s value', (_name, value) => {
    expect(output).not.toContain(value)
  })

  it('uses a token placeholder for the bearer profile', () => {
    expect(output).toContain("->withToken('<token>')")
    expect(output).not.toContain("'Authorization' =>")
  })

  it('keeps allowlisted header values and redacts the rest', () => {
    expect(output).toContain("'Accept' => 'application/json'")
    expect(output).toContain("'accept-language' => 'tr'")
    expect(output).toContain("'Content-Type' => 'application/json'")
    expect(output).toContain("'X-Requested-With' => 'XMLHttpRequest'")
    expect(output).toContain("'X-Api-Key' => '<redacted>'")
  })

  it('redacts a secret query value and keeps a plain one', () => {
    expect(output).toContain("->postJson('/api/sessions?api_token=<redacted>&page=2'")
  })

  it('blanks the body credentials and keeps the other fields', () => {
    expect(output).toContain("'email' => 'jane@example.test'")
    expect(output).toContain("'password' => ''")
    expect(output).toContain("'passphrase' => ''")
  })

  it('asserts the status and the response keys only', () => {
    expect(output).toContain("it('POST /api/sessions returns 201', function () {")
    expect(output).toContain('->assertStatus(201)')
    expect(output).toContain(
      [
        '->assertJsonStructure([',
        "            'access_token',",
        "            'user' => [",
        "                'id',",
        "                'roles' => [",
        "                    '*' => [",
        "                        'name',",
      ].join('\n'),
    )
    expect(output).not.toContain('admin')
  })
})

describe('buildPestDraft credentials', () => {
  it('emits basic-auth placeholders and never the hint', () => {
    const output = buildPestDraft(input({ profile: profile({ scheme: 'basic', credential_hint: 'alice:••••ter2' }) }))

    expect(output).toContain("->withBasicAuth('<username>', '<password>')")
    expect(output).not.toContain('alice')
    expect(output).not.toContain('ter2')
  })

  it('uses the profile header name with a credential placeholder', () => {
    const output = buildPestDraft(input({
      profile: profile({ scheme: 'header', credential_header: 'X-Gate', credential_hint: 'gate-••••77' }),
      headers: { 'x-gate': 'gate-real-77' },
    }))

    expect(output).toContain("->withHeader('X-Gate', '<credential>')")
    expect(output).not.toContain('gate-')
    expect(output).not.toContain("'x-gate'")
  })

  it('redacts a secret path value in the call and the description', () => {
    const output = buildPestDraft(input({
      method: 'GET',
      path: '/api/reset/tok%20en-123',
      parameters: [parameter('token', 'path', 'tok en-123')],
    }))

    expect(output).toContain("it('GET /api/reset/<redacted> returns 200'")
    expect(output).toContain("->getJson('/api/reset/<redacted>')")
    expect(output).not.toContain('tok')
  })
})

describe('buildPestDraft bodies', () => {
  it('omits an unparseable body naming a password with the TODO line', () => {
    const output = buildPestDraft(input({ body: '{"email": "a@b.test", "password": "half-typ' }))

    expect(output).toContain(TODO_LINE)
    expect(output).toContain("->postJson('/api/orders');")
    expect(output).not.toContain('half-typ')
    expect(output).not.toContain('a@b.test')
  })

  it('omits a body that does not parse even without a credential name', () => {
    const output = buildPestDraft(input({ body: 'plain text body' }))

    expect(output).toContain(TODO_LINE)
    expect(output).not.toContain('plain text body')
  })

  it('sends no payload and no TODO for an empty body', () => {
    const output = buildPestDraft(input({ body: '  ' }))

    expect(output).not.toContain('TODO')
    expect(output).toContain("->postJson('/api/orders');")
  })

  it('never passes a body to a bodyless method', () => {
    const output = buildPestDraft(input({ method: 'GET', body: '{"name":"x"}' }))

    expect(output).toContain("->getJson('/api/orders');")
  })

  it('builds fake files and blanked fields for a multipart body', () => {
    const output = buildPestDraft(input({
      bodyType: 'multipart',
      body: '{"title":"Hi","password":"mp-secret-1"}',
      formFields: { title: 'Hi', password: 'mp-secret-1' },
      files: [
        { name: 'avatar', filename: 'me.png' },
        { name: 'docs[]', filename: 'a.pdf' },
        { name: 'docs[]', filename: 'b.pdf' },
      ],
      headers: { 'content-type': 'multipart/form-data; boundary=stale' },
    }))

    expect(output).toContain('// Add to the top of the test file: use Illuminate\\Http\\UploadedFile;')
    expect(output).toContain("'avatar' => UploadedFile::fake()->create('me.png', 1)")
    expect(output).toContain(
      "'docs' => [UploadedFile::fake()->create('a.pdf', 1), UploadedFile::fake()->create('b.pdf', 1)]",
    )
    expect(output).toContain("'title' => 'Hi'")
    expect(output).toContain("'password' => ''")
    expect(output).not.toContain('mp-secret-1')
    expect(output).not.toContain('boundary')
  })

  it('blanks a flattened multipart name by its bracket segment', () => {
    const output = buildPestDraft(input({
      bodyType: 'multipart',
      formFields: [['user[password]', 'flat-secret-2'], ['user[name]', 'bob']],
    }))

    expect(output).toContain("'user[password]' => ''")
    expect(output).toContain("'user[name]' => 'bob'")
    expect(output).not.toContain('flat-secret-2')
  })

  it('leaves the use line out when no file is attached', () => {
    expect(buildPestDraft(input({ body: '{"a":1}' }))).not.toContain('UploadedFile')
  })
})

describe('buildPestDraft request call', () => {
  it.each([
    ['GET', "->getJson('/api/orders');"],
    ['POST', "->postJson('/api/orders', ["],
    ['PUT', "->putJson('/api/orders', ["],
    ['patch', "->patchJson('/api/orders', ["],
    ['DELETE', "->deleteJson('/api/orders', ["],
    ['OPTIONS', "->json('OPTIONS', '/api/orders', ["],
    ['HEAD', "->json('HEAD', '/api/orders');"],
  ])('%s maps to %s', (method, call) => {
    expect(buildPestDraft(input({ method, body: '{"name":"x"}' }))).toContain(call)
  })
})

describe('buildPestDraft body encoding', () => {
  it('sends a multipart request as form data, not through a JSON helper', () => {
    const output = buildPestDraft(input({
      method: 'PUT',
      bodyType: 'multipart',
      formFields: { title: 'Hi', draft: false, count: 3, skip: null, meta: {}, tags: ['a'], map: { 0: 'x' } },
      files: [{ name: 'avatar', filename: 'me.png' }],
    }))

    expect(output).toContain("'Content-Type' => 'multipart/form-data'")
    expect(output).toContain("->put('/api/orders', [")
    expect(output).not.toContain('Json(')
    // Form fields are strings; an empty value sends no part at all.
    expect(output).toContain("'draft' => '0'")
    expect(output).toContain("'count' => '3'")
    expect(output).toContain("'tags' => [\n                'a',\n            ],")
    expect(output).toContain("'map' => [\n                'x',")
    expect(output).not.toContain("'skip'")
    expect(output).not.toContain("'meta'")
  })

  it('keeps the array index a multipart field is sent under when an earlier item sends no part', () => {
    const formFields = { tags: [null, 'second'], rows: [{ id: null }, { id: 5 }], tail: ['first', null] }
    const output = buildPestDraft(input({ bodyType: 'multipart', formFields }))

    expect(flattenFormFields(formFields)).toEqual([['tags[1]', 'second'], ['rows[1][id]', '5'], ['tail[0]', 'first']])
    expect(output).toContain("'tags' => [\n                '1' => 'second',\n            ],")
    expect(output).toContain("'rows' => [\n                '1' => [\n                    'id' => '5',\n")
    expect(output).toContain("'tail' => [\n                'first',\n            ],")
    expect(output).not.toContain('(object)')
  })

  it('passes a vendor JSON type to the helper, whose own Content-Type would override withHeaders', () => {
    const output = buildPestDraft(input({
      method: 'PATCH',
      body: '{"a":1}',
      headers: { 'Content-Type': 'application/merge-patch+json' },
    }))

    expect(output).toContain("->patchJson('/api/orders', [\n            'a' => 1,\n        ], [\n            'Content-Type' => 'application/merge-patch+json',\n        ]);")
    expect(output).not.toContain('withHeaders')
  })

  it('keeps an empty root object an object', () => {
    expect(buildPestDraft(input({ body: '{}' }))).toContain("->postJson('/api/orders', [], [], JSON_FORCE_OBJECT);")
    expect(buildPestDraft(input({ body: '[]' }))).toContain("->postJson('/api/orders', []);")
  })

  it('does not label an omitted non-JSON body as JSON', () => {
    const output = buildPestDraft(input({ body: 'a=1', headers: { 'Content-Type': 'text/plain' } }))

    expect(output).toContain(TODO_LINE)
    expect(output).toContain("'Content-Type' => 'text/plain'")
    expect(output).toContain("->post('/api/orders');")
  })
})

describe('buildPestDraft response assertions', () => {
  it('asserts only the status for a non-JSON response', () => {
    const output = buildPestDraft(input({ response: { status: 500, body: '<html>oops</html>' } }))

    expect(output).toContain('$response->assertStatus(500);')
    expect(output).not.toContain('assertJsonStructure')
    expect(output).not.toContain('oops')
  })

  it('asserts only the status for an empty response', () => {
    const output = buildPestDraft(input({ response: { status: 204, body: '' } }))

    expect(output).toContain('$response->assertStatus(204);')
    expect(output).not.toContain('assertJsonStructure')
  })

  it('lists only the keys every item of a list shares and stops at depth four', () => {
    const output = buildPestDraft(input({
      response: {
        status: 200,
        body: JSON.stringify({
          data: [{ id: 1, name: 'a', extra: true }, { id: 2, name: 'b' }],
          a: { b: { c: { d: { e: 'deep-value' } } } },
        }),
      },
    }))

    expect(output).toContain("'data' => [\n                '*' => [\n                    'id',\n                    'name',\n")
    expect(output).not.toContain("'extra'")
    expect(output).toContain("'c' => [\n                        'd',\n")
    expect(output).not.toContain("'e'")
    expect(output).not.toContain('deep-value')
  })

  it('asserts only the nested keys every item shares', () => {
    const output = buildPestDraft(input({
      response: {
        status: 200,
        body: JSON.stringify({
          data: [
            { profile: { id: 1, name: 'a' }, tags: { x: 1 } },
            { profile: null, tags: { x: 2, y: 3 } },
          ],
        }),
      },
    }))

    expect(output).toContain(
      "'*' => [\n                    'profile',\n                    'tags' => [\n                        'x',\n                    ],\n",
    )
    expect(output).not.toContain("'id'")
    expect(output).not.toContain("'y'")
  })

  it('emits a nested empty request object as an object', () => {
    const output = buildPestDraft(input({ body: '{"meta":{}}' }))

    expect(output).toContain("'meta' => (object) [],")
  })

  it('redacts query and path parameters whose $ref schema carries format:password or writeOnly', () => {
    const doc = {
      openapi: '3.1.0',
      components: {
        schemas: {
          SecretPin: { type: 'string', format: 'password', writeOnly: true },
          AliasedPin: { $ref: '#/components/schemas/SecretPin' },
        },
      },
    }
    const output = buildPestDraft(input({
      method: 'GET',
      path: '/api/unlock/9988-path-secret',
      query: { pin: '4321-query-secret', page: '1' },
      parameters: [
        { name: 'code', in: 'path', value: '9988-path-secret', schema: { $ref: '#/components/schemas/AliasedPin' } },
        { name: 'pin', in: 'query', value: '4321-query-secret', schema: { $ref: '#/components/schemas/AliasedPin' } },
      ],
      document: doc,
    }))

    expect(output).not.toContain('9988-path-secret')
    expect(output).not.toContain('4321-query-secret')
    expect(output).toContain('/api/unlock/<redacted>?pin=<redacted>&page=1')
  })
})
