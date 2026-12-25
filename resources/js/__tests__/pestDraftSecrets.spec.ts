import { describe, expect, it } from 'vitest'

import { buildPestDraft } from '@/lib/pestDraft'
import type { TryItProfile } from '@/lib/tryIt'
import { isSecretKey } from '@/lib/tryItToken'

// Independent secret-boundary checks, derived from the Task 4 guarantee: a Pest draft is
// generated to be committed, so no credential value may appear in it, wherever it was
// typed. Values are planted, then searched for in every encoding a draft could emit.
//
// The input shape follows the plan's snapshot contract
// `{ method, path, query, headers, body, bodyType, formFields, files, profile, parameters,
// securitySchemes, schemaSecretNames, response: { status, body } }`.

type PestInput = Parameters<typeof buildPestDraft>[0]

// Every name `isSecretKey` is documented to cover (TOKEN_KEYS plus the credential names).
const SECRET_NAMES = [
  'access_token',
  'accessToken',
  'token',
  'id_token',
  'idToken',
  'jwt',
  'bearer',
  'plainTextToken',
  'password',
  'passwd',
  'secret',
  'client_secret',
  'api_key',
  'apiKey',
  'refresh_token',
  'private_key',
]

const TODO_LINE = '// TODO: request body omitted — it could not be checked for credentials.'

function bearerProfile(overrides: Partial<TryItProfile> = {}): TryItProfile {
  return {
    id: 'profile-1',
    label: 'Staging',
    base_url: 'https://staging.example.test',
    scheme: 'bearer',
    credential_header: null,
    credential_hint: 'sk-live-HINT-4d1e9a',
    ...overrides,
  }
}

function snapshot(overrides: Record<string, unknown> = {}): PestInput {
  return {
    method: 'POST',
    path: '/api/orders',
    query: {},
    headers: {},
    body: '',
    bodyType: 'json',
    formFields: [],
    files: [],
    profile: null,
    parameters: [],
    securitySchemes: {},
    schemaSecretNames: new Set<string>(),
    response: { status: 200, body: '' },
    ...overrides,
  } as unknown as PestInput
}

/** Raw, URL-encoded, JSON-escaped and base64 forms of a planted value. */
function encodings(value: string): string[] {
  return [
    value,
    encodeURIComponent(value),
    JSON.stringify(value).slice(1, -1),
    base64(value),
    base64(`user:${value}`).slice(0, 12),
  ]
}

/** `btoa` rejects non-Latin-1 text (a masked hint's `•`), so encode as UTF-8 first. */
function base64(value: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value)))
}

function expectAbsent(output: string, ...values: string[]): void {
  for (const value of values) {
    for (const form of encodings(value)) {
      expect(output, `leaked ${form}`).not.toContain(form)
    }
  }
}

function plant(name: string): string {
  return `PLANTED-${name.toUpperCase()}-7c41e9d2`
}

describe('secret name coverage', () => {
  it.each(SECRET_NAMES)('%s is a recognised secret key', (name) => {
    // Guards the loop below against drifting from the production list.
    expect(isSecretKey(name)).toBe(true)
  })
})

describe('planted secrets never reach the draft', () => {
  type Position = [string, (name: string, value: string) => PestInput]

  const positions: Position[] = [
    [
      'header parameter',
      (name, value) =>
        snapshot({
          headers: { [name]: value },
          parameters: [{ name, in: 'header', value }],
        }),
    ],
    [
      'query parameter',
      (name, value) =>
        snapshot({
          method: 'GET',
          query: { [name]: value },
          parameters: [{ name, in: 'query', value }],
        }),
    ],
    [
      'path parameter',
      (name, value) =>
        snapshot({
          method: 'GET',
          path: `/api/reset/${value}`,
          parameters: [{ name, in: 'path', value }],
        }),
    ],
    [
      'top-level body field',
      (name, value) => snapshot({ body: JSON.stringify({ [name]: value, keep: 'visible' }) }),
    ],
    [
      'nested body field',
      (name, value) => snapshot({ body: JSON.stringify({ user: { auth: { [name]: value } } }) }),
    ],
    [
      'body field inside an array',
      (name, value) => snapshot({ body: JSON.stringify({ items: [{ [name]: value }] }) }),
    ],
    [
      'multipart text field',
      (name, value) =>
        snapshot({
          bodyType: 'multipart',
          body: JSON.stringify({ [name]: value }),
          formFields: [[name, value]],
        }),
    ],
    [
      'top-level response field',
      (name, value) =>
        snapshot({ response: { status: 200, body: JSON.stringify({ [name]: value, id: 1 }) } }),
    ],
    [
      'nested response field',
      (name, value) =>
        snapshot({
          response: { status: 201, body: JSON.stringify({ data: { session: { [name]: value } } }) },
        }),
    ],
  ]

  const cases = SECRET_NAMES.flatMap((name) =>
    positions.map(([position, build]) => [name, position, build] as const),
  )

  it.each(cases)('%s in %s', (name, _position, build) => {
    const value = plant(name)
    const output = buildPestDraft(build(name, value))

    expect(output).toContain('it(')
    expectAbsent(output, value)
  })

  it('also catches a name written in a different case', () => {
    const value = plant('upper')
    const output = buildPestDraft(snapshot({ body: JSON.stringify({ PASSWORD: value, Api_Key: value }) }))

    expectAbsent(output, value)
  })

  it('catches a schema-marked secret under an unlisted name', () => {
    const value = plant('passphrase')
    const output = buildPestDraft(
      snapshot({
        body: JSON.stringify({ passphrase: value, nested: { passphrase: value } }),
        schemaSecretNames: new Set(['passphrase']),
      }),
    )

    expectAbsent(output, value)
  })
})

describe('credential profiles', () => {
  it('emits placeholders for a basic-auth profile and never the hint', () => {
    const profile = bearerProfile({ scheme: 'basic', credential_hint: 'alice:••••hunter2-9f3b' })
    const output = buildPestDraft(
      snapshot({
        profile,
        headers: { Authorization: `Basic ${btoa('alice:hunter2-9f3b')}` },
      }),
    )

    expect(output).toContain("->withBasicAuth('<username>', '<password>')")
    expectAbsent(output, 'alice', 'hunter2-9f3b', btoa('alice:hunter2-9f3b'), profile.credential_hint)
    expect(output).not.toContain('withToken')
  })

  it('emits a token placeholder for a bearer profile and never the hint', () => {
    const profile = bearerProfile()
    const output = buildPestDraft(
      snapshot({ profile, headers: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.REAL.SIG' } }),
    )

    expect(output).toContain("->withToken('<token>')")
    expectAbsent(output, profile.credential_hint, 'eyJhbGciOiJIUzI1NiJ9.REAL.SIG')
  })

  it('uses the profile header name with a placeholder for a header-scheme profile', () => {
    const profile = bearerProfile({
      scheme: 'header',
      credential_header: 'X-Internal-Gate',
      credential_hint: 'gate-HINT-b81c05',
    })
    const output = buildPestDraft(
      snapshot({ profile, headers: { 'X-Internal-Gate': 'gate-REAL-VALUE-55aa' } }),
    )

    expect(output).toContain("->withHeader('X-Internal-Gate', '<credential>')")
    expectAbsent(output, 'gate-HINT-b81c05', 'gate-REAL-VALUE-55aa')
  })

  it('redacts a credential header even when it is not in the allowlist and not the profile header', () => {
    const output = buildPestDraft(
      snapshot({
        headers: { 'X-Tenant-Key': 'tenant-REAL-31ff', Accept: 'application/json' },
        parameters: [{ name: 'X-Tenant-Key', in: 'header', value: 'tenant-REAL-31ff' }],
      }),
    )

    expectAbsent(output, 'tenant-REAL-31ff')
    expect(output).toContain('application/json')
  })

  it('does not leak a declared apiKey scheme parameter', () => {
    const output = buildPestDraft(
      snapshot({
        method: 'GET',
        query: { sig: 'sig-REAL-9910' },
        parameters: [{ name: 'sig', in: 'query', value: 'sig-REAL-9910' }],
        securitySchemes: { signed: { type: 'apiKey', in: 'query', name: 'sig' } },
      }),
    )

    expectAbsent(output, 'sig-REAL-9910')
  })
})

describe('bodies', () => {
  it('blanks a credential six levels deep', () => {
    const value = plant('deep')
    const body = JSON.stringify({ a: { b: { c: { d: { e: { f: { password: value } } } } } }, name: 'kept' })
    const output = buildPestDraft(snapshot({ body }))

    expectAbsent(output, value)
  })

  it('blanks a credential six levels deep through arrays', () => {
    const value = plant('deep-array')
    const body = JSON.stringify({ a: [{ b: [{ c: [{ client_secret: value }] }] }] })
    const output = buildPestDraft(snapshot({ body }))

    expectAbsent(output, value)
  })

  it('blanks a deep credential whose name only the schema knows', () => {
    const value = plant('deep-schema')
    const body = JSON.stringify({ a: { b: { c: { d: { e: { f: { pin: value } } } } } } })
    const output = buildPestDraft(snapshot({ body, schemaSecretNames: new Set(['pin']) }))

    expectAbsent(output, value)
  })

  it('omits an unparseable body naming a password and emits the TODO line', () => {
    const output = buildPestDraft(snapshot({ body: '{"user": "bob-the-user", "password": "hunter2-half-typed' }))

    expect(output).toContain(TODO_LINE)
    expectAbsent(output, 'hunter2-half-typed', 'bob-the-user')
  })

  it('omits an unparseable body that could spell a credential through a unicode escape', () => {
    const output = buildPestDraft(snapshot({ body: '{"pass\\u0077ord": "esc-REAL-22b0", ' }))

    expect(output).toContain(TODO_LINE)
    expectAbsent(output, 'esc-REAL-22b0')
  })

  it('keeps the draft clean for a body that is too deep to walk', () => {
    const value = plant('abyss')
    let nested: unknown = { password: value }

    for (let level = 0; level < 5_000; level += 1) {
      nested = { n: nested }
    }

    // JSON.stringify of 5k levels is fine; the walk in the library must fail closed.
    const output = buildPestDraft(snapshot({ body: JSON.stringify(nested) }))

    expectAbsent(output, value)
  })
})

describe('responses', () => {
  it('never prints a response value, only keys', () => {
    const output = buildPestDraft(
      snapshot({
        response: {
          status: 200,
          body: JSON.stringify({
            access_token: plant('resp-token'),
            profile: { email: 'jane.doe@private.example', nickname: 'jd-9981' },
          }),
        },
      }),
    )

    expectAbsent(output, plant('resp-token'), 'jane.doe@private.example', 'jd-9981')
    expect(output).toContain('assertStatus(200)')
  })

  it('does not echo a non-JSON response body', () => {
    const output = buildPestDraft(
      snapshot({ response: { status: 500, body: `<html>${plant('html')} token=abc</html>` } }),
    )

    expectAbsent(output, plant('html'))
    expect(output).toContain('assertStatus(500)')
  })
})
