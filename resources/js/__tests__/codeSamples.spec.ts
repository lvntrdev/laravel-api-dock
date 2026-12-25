import { describe, expect, it } from 'vitest'
import {
  buildCurlSample,
  buildFetchSample,
  buildGuzzleSample,
  buildLaravelSample,
  flattenFormFields,
  phpLiteral,
  shellQuote,
} from '@/lib/codeSamples'
import type { SampleState } from '@/lib/codeSamples'
import type { TryItProfile } from '@/lib/tryIt'

function state(overrides: Partial<SampleState> = {}): SampleState {
  return {
    method: 'get',
    baseUrl: 'https://api.test/api/',
    path: '/users',
    query: {},
    headers: {},
    ...overrides,
  }
}

function profile(scheme: TryItProfile['scheme'], header: string | null = null): TryItProfile {
  return {
    id: 'p1',
    label: 'Prod',
    base_url: 'https://api.test',
    scheme,
    credential_header: header,
    credential_hint: '****abcd',
  }
}

const multipart = state({
  method: 'post',
  bodyType: 'multipart',
  formFields: { title: 'Hi', tags: ['a', 'b'], meta: { color: 'red' }, draft: false, skip: null },
  files: [{ name: 'avatar', filename: 'me.png' }],
})

describe('buildCurlSample', () => {
  it('keeps the GET output with query unchanged', () => {
    expect(buildCurlSample(state({ query: { page: '2', q: 'a b' } }))).toBe(
      "curl --request GET \\\n  'https://api.test/api/users?page=2&q=a+b'",
    )
  })

  it('adds a JSON header and data for a JSON body', () => {
    expect(buildCurlSample(state({ method: 'post', body: { name: "O'Neil" } }))).toBe(
      [
        'curl --request POST',
        "'https://api.test/api/users'",
        "--header 'Content-Type: application/json'",
        `--data-raw '{"name":"O'"'"'Neil"}'`,
      ].join(' \\\n  '),
    )
  })

  it('emits --form entries and no JSON content type for multipart', () => {
    const sample = buildCurlSample({ ...multipart, headers: { 'content-type': 'application/json' } })

    expect(sample).toContain("--form-string 'title=Hi'")
    expect(sample).toContain("--form-string 'tags[0]=a'")
    expect(sample).toContain("--form-string 'meta[color]=red'")
    expect(sample).toContain("--form-string 'draft=0'")
    expect(sample).toContain("--form 'avatar=@\"me.png\"'")
    expect(sample).not.toContain('skip')
    expect(sample).not.toContain('Content-Type')
    expect(sample).not.toContain('--data-raw')
  })

  it('never lets a text field read a local file and quotes a file name curl would split', () => {
    const sample = buildCurlSample(state({
      method: 'POST',
      bodyType: 'multipart',
      formFields: { note: '@/etc/passwd', other: '<secret.txt' },
      files: [{ name: 'doc', filename: 'report,final;"a\\b".csv' }],
    }))

    expect(sample).toContain("--form-string 'note=@/etc/passwd'")
    expect(sample).toContain("--form-string 'other=<secret.txt'")
    expect(sample).not.toMatch(/--form 'note=/)
    expect(sample).toContain(`--form 'doc=@"report,final;\\"a\\\\b\\".csv"'`)
  })

  it.each([
    ['bearer', null, "--header 'Authorization: Bearer ****abcd'"],
    ['basic', null, "--header 'Authorization: Basic ****abcd'"],
    ['header', 'X-Api-Key', "--header 'X-Api-Key: ****abcd'"],
  ] as const)('writes the %s credential hint', (scheme, header, expected) => {
    expect(buildCurlSample(state({ profile: profile(scheme, header) }))).toContain(expected)
  })
})

describe('helpers', () => {
  it('quotes single quotes for the shell', () => {
    expect(shellQuote("it's")).toBe(`'it'"'"'s'`)
    expect(shellQuote('a\\b')).toBe("'a\\b'")
  })

  it('escapes backslashes and quotes in PHP strings', () => {
    expect(phpLiteral("a'b\\c")).toBe("'a\\'b\\\\c'")
  })

  it('renders PHP short arrays and keywords', () => {
    expect(phpLiteral({ ok: true, no: false, none: null, n: 3, list: [1, 'x'], empty: [] })).toBe(
      [
        '[',
        "    'ok' => true,",
        "    'no' => false,",
        "    'none' => null,",
        "    'n' => 3,",
        "    'list' => [",
        '        1,',
        "        'x',",
        '    ],',
        "    'empty' => [],",
        ']',
      ].join('\n'),
    )
  })

  it('keeps a nested empty object an object and a root one an array', () => {
    expect(phpLiteral({})).toBe('[]')
    expect(phpLiteral({ meta: {}, list: [{}] })).toBe(
      [
        '[',
        "    'meta' => (object) [],",
        "    'list' => [",
        '        (object) [],',
        '    ],',
        ']',
      ].join('\n'),
    )
  })

  it('flattens nested fields with bracket notation', () => {
    expect(
      flattenFormFields({ a: { b: ['x', { c: 1 }] }, on: true, off: false, gone: null, n: 1.5 }),
    ).toEqual([
      ['a[b][0]', 'x'],
      ['a[b][1][c]', '1'],
      ['on', '1'],
      ['off', '0'],
      ['n', '1.5'],
    ])
  })
})

describe('buildLaravelSample', () => {
  it('uses a plain verb call for GET with the query in the URL', () => {
    expect(buildLaravelSample(state({ query: { page: '2' } }))).toBe(
      "$response = Http::get('https://api.test/api/users?page=2');",
    )
  })

  it('posts a JSON object as a PHP array', () => {
    expect(buildLaravelSample(state({ method: 'post', body: { name: 'Ann', tags: ['a'] } }))).toBe(
      [
        "$response = Http::post('https://api.test/api/users', [",
        "    'name' => 'Ann',",
        "    'tags' => [",
        "        'a',",
        '    ],',
        ']);',
      ].join('\n'),
    )
  })

  it('sends a non-object body raw with its content type', () => {
    expect(
      buildLaravelSample(
        state({ method: 'post', body: 'hello', headers: { 'Content-Type': 'text/plain' } }),
      ),
    ).toBe(
      [
        "$response = Http::withBody('\"hello\"', 'text/plain')",
        "    ->send('POST', 'https://api.test/api/users');",
      ].join('\n'),
    )
  })

  it('keeps an object whose PHP array would encode as a JSON list an object', () => {
    const empty = state({ method: 'post', body: {} })
    const numeric = state({ method: 'post', body: { 0: 'a', 1: {} } })

    expect(buildLaravelSample(empty)).toContain("Http::withBody('{}', 'application/json')\n    ->send('POST'")
    expect(buildLaravelSample(numeric)).toContain(`withBody('{"0":"a","1":{}}', 'application/json')`)
    expect(buildGuzzleSample(empty)).toContain("'json' => (object) [],")
    expect(buildGuzzleSample(numeric)).toContain("'json' => (object) [\n        '0' => 'a',\n        '1' => (object) [],")
    expect(buildLaravelSample(state({ method: 'post', body: { map: { 0: 'a' }, list: ['a'] } })))
      .toContain("'map' => (object) [\n        '0' => 'a',\n    ],\n    'list' => [")
    expect(buildLaravelSample(state({ method: 'post', body: [] }))).toContain("users', [])")
  })

  it('attaches files and passes the fields for multipart', () => {
    const sample = buildLaravelSample(multipart)

    expect(sample).toContain('Http::asMultipart()')
    expect(sample).toContain("->attach('avatar', file_get_contents('me.png'), 'me.png')")
    expect(sample).toContain("'tags[0]' => 'a'")
    expect(sample).toContain("'draft' => '0'")
  })

  it('maps each profile scheme', () => {
    expect(buildLaravelSample(state({ profile: profile('bearer') }))).toContain("Http::withToken('****abcd')")
    expect(buildLaravelSample(state({ profile: profile('basic') }))).toContain(
      "Http::withBasicAuth('****abcd', '')",
    )
    expect(buildLaravelSample(state({ profile: profile('header', 'X-Api-Key') }))).toContain(
      "'X-Api-Key' => '****abcd'",
    )
  })

  it('falls back to send for methods without a facade verb', () => {
    expect(buildLaravelSample(state({ method: 'options' }))).toBe(
      "$response = Http::send('OPTIONS', 'https://api.test/api/users');",
    )
  })

  it('passes an explicit multipart option for file-only DELETE and OPTIONS calls so pendingFiles are not dropped', () => {
    const deleteSample = buildLaravelSample(state({
      method: 'delete',
      bodyType: 'multipart',
      files: [{ name: 'doc', filename: 'a.pdf' }],
    }))
    const optionsSample = buildLaravelSample(state({
      method: 'options',
      bodyType: 'multipart',
      files: [{ name: 'doc', filename: 'a.pdf' }],
    }))

    expect(deleteSample).toContain("->send('DELETE', 'https://api.test/api/users', ['multipart' => []]);")
    expect(optionsSample).toContain("->send('OPTIONS', 'https://api.test/api/users', ['multipart' => []]);")
  })

  it('emits a raw body string without JSON quotes when bodyType is raw', () => {
    const payload = '<order><id>7</id></order>'
    const rawState = state({
      method: 'post',
      bodyType: 'raw',
      body: payload,
      headers: { 'Content-Type': 'application/xml' },
    })

    expect(buildCurlSample(rawState)).toContain(`--data-raw '${payload}'`)
    expect(buildLaravelSample(rawState)).toContain(`withBody('${payload}', 'application/xml')`)
    expect(buildGuzzleSample(rawState)).toContain(`'body' => '${payload}'`)
    expect(buildFetchSample(rawState)).toContain(`body: '${payload}',`)
  })
})

describe('buildGuzzleSample', () => {
  it('requests a bare GET', () => {
    expect(buildGuzzleSample(state())).toBe(
      "$response = (new \\GuzzleHttp\\Client())->request('GET', 'https://api.test/api/users');",
    )
  })

  it('uses json for object bodies and a bearer header', () => {
    const sample = buildGuzzleSample(
      state({ method: 'post', body: { name: 'Ann' }, profile: profile('bearer') }),
    )

    expect(sample).toContain("'Authorization' => 'Bearer ****abcd'")
    expect(sample).toContain("'json' => [")
    expect(sample).toContain("'name' => 'Ann'")
  })

  it('uses body for a raw payload and adds the content type', () => {
    const sample = buildGuzzleSample(state({ method: 'post', body: 'hi' }))

    expect(sample).toContain("'Content-Type' => 'application/json'")
    expect(sample).toContain(`'body' => '"hi"'`)
  })

  it('builds a multipart array with fopen for files', () => {
    const sample = buildGuzzleSample(multipart)

    expect(sample).toContain("'multipart' => [")
    expect(sample).toContain("'name' => 'meta[color]'")
    expect(sample).toContain("'contents' => fopen('me.png', 'r')")
    expect(sample).toContain("'filename' => 'me.png'")
    expect(sample).not.toContain('Content-Type')
  })
})

describe('buildFetchSample', () => {
  it('fetches a bare GET', () => {
    expect(buildFetchSample(state({ query: { q: "o'k" } }))).toBe(
      [
        "const response = await fetch('https://api.test/api/users?q=o%27k', {",
        "  method: 'GET',",
        '})',
      ].join('\n'),
    )
  })

  it('stringifies a JSON body with headers', () => {
    expect(
      buildFetchSample(state({ method: 'post', body: { a: 1 }, profile: profile('header', 'X-K') })),
    ).toBe(
      [
        "const response = await fetch('https://api.test/api/users', {",
        "  method: 'POST',",
        '  headers: {',
        "    'X-K': '****abcd',",
        "    'Content-Type': 'application/json',",
        '  },',
        '  body: JSON.stringify({',
        '    "a": 1',
        '  }),',
        '})',
      ].join('\n'),
    )
  })

  it('builds FormData without a Content-Type for multipart', () => {
    const sample = buildFetchSample(multipart)

    expect(sample).toContain('const form = new FormData()')
    expect(sample).toContain("form.append('tags[1]', 'b')")
    expect(sample).toContain("form.append('avatar', new Blob([/* contents of me.png */]), 'me.png')")
    expect(sample).toContain('body: form,')
    expect(sample).not.toContain('Content-Type')
  })
})
