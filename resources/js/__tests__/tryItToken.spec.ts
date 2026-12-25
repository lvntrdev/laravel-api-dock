import { describe, expect, it } from 'vitest'

import {
  blankSecrets,
  extractToken,
  hasSecretKey,
  hasSubmittedCredential,
  isSecretKey,
  redactTokens,
} from '@/lib/tryItToken'

describe('extractToken', () => {
  it('reads a flat token field', () => {
    expect(extractToken('{"access_token":"abc.def"}')).toBe('abc.def')
  })

  it('walks a data envelope', () => {
    expect(extractToken('{"data":{"token":"nested"}}')).toBe('nested')
  })

  it('prefers the named field over a sibling envelope', () => {
    expect(extractToken('{"data":{"token":"nested"},"access_token":"flat"}')).toBe('flat')
  })

  it('follows an object-shaped token field', () => {
    expect(extractToken('{"access_token":{"token":"inner"}}')).toBe('inner')
  })

  it('returns null when no token field is present', () => {
    expect(extractToken('{"user":{"id":1,"email":"a@b.test"}}')).toBeNull()
  })

  it('returns null for a non-JSON body', () => {
    expect(extractToken('<html>login</html>')).toBeNull()
  })

  it('ignores an empty or oversized value', () => {
    expect(extractToken('{"token":""}')).toBeNull()
    expect(extractToken(JSON.stringify({ token: 'x'.repeat(4_001) }))).toBeNull()
  })
})

describe('redactTokens', () => {
  it('masks a nested token and leaves the rest of the body readable', () => {
    const redacted = redactTokens('{"data":{"access_token":"abc.def","user":{"id":1}}}')

    expect(JSON.parse(redacted)).toEqual({ data: { access_token: '***', user: { id: 1 } } })
  })

  it('masks a credential carried inside a list', () => {
    const redacted = redactTokens('{"items":[{"name":"ci","api_key":"live-key-1"}]}')

    expect(redacted).not.toContain('live-key-1')
    expect(JSON.parse(redacted)).toEqual({ items: [{ name: 'ci', api_key: '***' }] })
  })

  it('returns a non-JSON body unchanged', () => {
    expect(redactTokens('<html>login</html>')).toBe('<html>login</html>')
  })

  it('masks a credential deeper than the token discovery walk reaches', () => {
    const deep = '{"data":{"items":[{"credentials":{"oauth":{"access_token":"secret-deep"}}}]}}'

    expect(redactTokens(deep)).not.toContain('secret-deep')
  })

  it('keeps nothing of a JSON body that cannot be parsed', () => {
    // A truncated payload: the token is complete, the JSON around it is not.
    expect(redactTokens('{"access_token":"secret-cut","profile":{"na')).toBe('')
    expect(redactTokens('  [{"api_key":"k"')).toBe('')
  })
})

describe('hasSecretKey', () => {
  it('reports a password field a request body carries, at any walked depth', () => {
    expect(hasSecretKey('{"user":{"credentials":{"Password":"hunter2"}}}')).toBe(true)
    expect(hasSecretKey('{"a":{"b":{"c":{"d":{"e":{"password":"deep"}}}}}}')).toBe(true)
    expect(hasSecretKey('{"q":"laptop","page":2}')).toBe(false)
    expect(hasSecretKey('not json')).toBe(false)
  })

  it('discards a body nested deeper than the walk can follow', () => {
    // Valid JSON that `JSON.parse` handles, but deeper than the recursive walk's
    // stack: it cannot be proven clean, so nothing of it is kept.
    const deep = `${'['.repeat(20_000)}0${']'.repeat(20_000)}`

    expect(redactTokens(deep)).toBe('')
    expect(hasSecretKey(deep)).toBe(true)
  })
})

describe('blankSecrets', () => {
  it('empties every credential value and keeps the rest of the body and its layout', () => {
    expect(blankSecrets('{"email":"a@b.test","user":{"Password":"hunter2","pin":1234,"otp_secret":7,"age":30}}'))
      .toBe('{"email":"a@b.test","user":{"Password":"","pin":"","otp_secret":"","age":30}}')
    expect(blankSecrets('{\n  "email": "a@b.test",\n  "password": "hunter2"\n}'))
      .toBe('{\n  "email": "a@b.test",\n  "password": ""\n}')
    expect(blankSecrets('not json')).toBe('not json')
  })

  it('empties a Laravel token guard api_token', () => {
    expect(blankSecrets('{"email":"a@example.test","api_token":"dummy-token"}'))
      .toBe('{"email":"a@example.test","api_token":""}')
  })

  it('empties a structured credential whole and keeps a secret-free body byte for byte', () => {
    expect(blankSecrets('{"password":{"value":"hunter2"},"tags":["a"]}')).toBe('{"password":"","tags":["a"]}')
    expect(blankSecrets('{"id":9007199254740993}')).toBe('{"id":9007199254740993}')
  })

  it('drops an unparseable body that names a credential or carries a unicode escape', () => {
    // A half-typed login body: nothing to walk, so it cannot be emptied field by field.
    expect(blankSecrets('{"password":"review-secret"')).toBe('')
    expect(blankSecrets('{"email":"a@b.test","PASSWD":"hunter2"')).toBe('')
    // `a` spells `a`: the finished body would name `password` without the word in it.
    expect(blankSecrets('{"p\\u0061ssword":"hunter2"')).toBe('')
    // Plain text with no credential name in it has nothing to hide.
    expect(blankSecrets('not json')).toBe('not json')
    expect(blankSecrets('{"email":"a@b.test"')).toBe('{"email":"a@b.test"')
    // The same escape in a body that parses is resolved by the walk instead.
    expect(blankSecrets('{"p\\u0061ssword":"hunter2"}')).toBe('{"password":""}')
  })

  it('empties extra names at any depth, case-insensitively, and only when asked to', () => {
    const extra = new Set(['VaultCodeword'])

    expect(blankSecrets('{"email":"a@b.test","vaultcodeword":"hunter2","keys":[{"VAULTCODEWORD":{"v":"x"}}]}', extra))
      .toBe('{"email":"a@b.test","vaultcodeword":"","keys":[{"VAULTCODEWORD":""}]}')
    expect(blankSecrets('{"vaultcodeword":"hunter2"', extra)).toBe('')
    // Without the argument the built-in list alone decides, as before.
    expect(blankSecrets('{"vaultcodeword":"hunter2"}')).toBe('{"vaultcodeword":"hunter2"}')
    expect(blankSecrets('{"vaultcodeword":"hunter2"')).toBe('{"vaultcodeword":"hunter2"')
    // An empty extra name would match every text; it must not drop a harmless body.
    expect(blankSecrets('{"email":"a@b.test"', new Set(['']))).toBe('{"email":"a@b.test"')
  })

  it('recognises Authorization, tokens, passphrase, and recovery_codes, masks arrays/objects under secret names, and keeps partial non-secret drafts', () => {
    for (const secret of ['Authorization', 'tokens', 'passphrase', 'recovery_codes']) {
      expect(isSecretKey(secret), secret).toBe(true)
    }

    for (const nonSecret of ['token_type', 'page_token', 'next_page_token', 'has_password']) {
      expect(isSecretKey(nonSecret), nonSecret).toBe(false)
    }

    const masked = JSON.parse(redactTokens(JSON.stringify({
      recovery_codes: ['rc-1', 'rc-2'],
      tokens: { main: 'tok-main', nested: { backup: 'tok-backup' } },
      Authorization: 'Bearer live-auth',
      passphrase: 'correct horse battery staple',
      id: 1,
    })))

    expect(masked).toEqual({
      recovery_codes: ['***', '***'],
      tokens: { main: '***', nested: { backup: '***' } },
      Authorization: '***',
      passphrase: '***',
      id: 1,
    })

    // Partial non-secret draft containing "pin" inside "shipping_method" is NOT wiped.
    expect(blankSecrets('{"shipping_method":"dhl"')).toBe('{"shipping_method":"dhl"')
    // Blanking a password preserves sibling 64-bit integer literals without rounding.
    expect(blankSecrets('{"user_id":9007199254740993,"password":"secret"}'))
      .toBe('{"user_id":9007199254740993,"password":""}')
  })

  it('triggers hasSubmittedCredential only on genuine non-empty auth submission fields', () => {
    expect(hasSubmittedCredential('{"email":"a@b.test","password":"secret"}')).toBe(true)
    expect(hasSubmittedCredential('{"refresh_token":"rt_live_1"}')).toBe(true)
    expect(hasSubmittedCredential('{"pin":1234}')).toBe(true)
    expect(hasSubmittedCredential('{"unlock_phrase":"open-sesame"}', new Set(['unlock_phrase']))).toBe(true)

    expect(hasSubmittedCredential('{"device_token":"fcm_123"}')).toBe(false)
    expect(hasSubmittedCredential('{"token_type":"Bearer"}')).toBe(false)
    expect(hasSubmittedCredential('{"page_token":"cursor_2"}')).toBe(false)
    expect(hasSubmittedCredential('{"csrf_token":"csrf_1"}')).toBe(false)
    expect(hasSubmittedCredential('{"has_password":true}')).toBe(false)
    expect(hasSubmittedCredential('{"pin":false}')).toBe(false)
    expect(hasSubmittedCredential('{"password":""}')).toBe(false)
  })
})
