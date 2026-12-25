# Try It: İstek/Yanıt Doğrulama, Şemadan Form + Multipart, Kod Örnekleri + Pest Taslağı

**Date:** 2026-10-19
**Risk level:** high
**Verify:** `vendor/bin/pest --compact && npm test && vendor/bin/phpstan analyse --no-progress --memory-limit=1G && npm run typecheck && npm run build`
**Planning-model:** `opus-5-5`
**Planning-effort:** max
<!-- main tier picked by the user; the session ran at effort max. Class = proxy trust boundary (multipart body building) + secret stripping in the Pest draft. -->

Kaynak: Levent'in paylaştığı 6 maddelik öncelik listesi. Maddeler üç bağımsız alt sisteme dağıldığı için üç alt plana bölündü; bu plan **A** (öncelik 1–3, Try It tarafı). **B** (`api-dock:lint`, paneldeki otomatik diff ekranı, PR özeti) ve **C** (salt-okunur MCP sunucusu) ayrı planlar olarak, bu plan bittikten sonra yazılacak. Referanslar: Scalar kod üretimi (dil sekmeleri), Bump.sh GitHub akışı (plan B).

## Task Özeti

| # | Task | Agent | Model | Effort | Executor | Depends-on |
|---|---|---|---|---|---|---|
| 1 | Şema doğrulayıcı kütüphanesi | `frontend` | `opus-5-5` | high | `claude` | — |
| 2 | Şemadan form bileşeni | `frontend` | `opus-5-5` | high | `claude` | — |
| 3 | Kod örneği üreticileri (cURL, Laravel Http, Guzzle, Fetch) | `frontend` | `sonnet-5-5` | high | `claude` | — |
| 4 | Pest taslağı ve gizli değer ayıklama | `security` | `opus-5-5` | xhigh | `claude` | Task 3 |
| 5 | Proxy'de multipart/dosya gövdesi | `backend` | `opus-5-5` | high | `claude` | — |
| 6 | Panel entegrasyonu 1: doğrulama, form, multipart | `frontend` | `opus-5-5` | high | `claude` | Task 1, Task 2, Task 3, Task 5 |
| 7 | Panel entegrasyonu 2: kod örneği sekmeleri ve Pest | `frontend` | `opus-5-5` | high | `claude` | Task 4, Task 6 |
| 8 | Bağımsız testler: doğrulayıcı kenar durumları ve Pest secret sınırı | `frontend` | `sonnet-5-5` | high | `claude` | Task 1, Task 4 |
| 9 | README ve CHANGELOG | `docs` | `sonnet-5-5` | medium | `claude` | Task 5, Task 7 |

## Amaç

Try It panelini "gönder ve bak" aracından şemayı bilen bir istemciye dönüştürmek:

1. Gönderimden önce eksik zorunlu parametre ve gövde alanlarını göstermek; yanıt geldiğinde gövdeyi o durum kodunun şemasıyla karşılaştırıp `data.id: integer bekleniyordu, string geldi` gibi uyumsuzlukları listelemek.
2. JSON editörünün yanına şemadan üretilen bir form koymak (enum → select, boolean → checkbox, iç içe nesne → fieldset) ve `multipart/form-data` + dosya yüklemeyi desteklemek.
3. cURL'ün yanına Laravel Http, Guzzle ve Fetch örnekleri eklemek; denenen istekten secret'ları ayıklanmış bir Pest test taslağı üretmek.

## Kapsam

- **Katmanlar:** frontend kütüphaneleri (`resources/js/lib`), yeni `SchemaForm.vue`, `TryItPanel.vue`, i18n, stil; PHP tarafında yalnız `ProxyController` (multipart gövde kurma) ve testleri; dokümantasyon.
- **Yeni bağımlılık yok.** Doğrulayıcı kod içinde yazılıyor (bkz. Alternatifler). Multipart gövde, kurulu Guzzle PSR-7 `MultipartStream` ile kuruluyor.
- **Sözleşme eklemeleri (yalnız ekleme):**
  - `POST /try-it` opsiyonel `body_type` (`json` | `multipart`), `form_fields` ve `form_files` alanları alıyor. Alanlar gönderilmezse davranış bugünküyle aynı.
  - `tryIt.ts` içindeki `buildCurlSample` yeni `codeSamples.ts` dosyasına taşınıyor. Paket iç modülü, dışa açık API değil.
- **Kalıcılık:** tasarım tercihleri (Form/JSON görünümü, seçili örnek dili) modül seviyesinde `ref`; sayfa yenilenince sıfırlanır. Dosyalar yalnız bellekte tutulur, taslağa yazılmaz. Multipart metin alanları bugünkü gibi `bodyText` içinde JSON olarak durur, böylece taslak ve secret ayıklama mantığı değişmez.
- **Build:** `resources/dist`, en sondaki `**Verify:**` komutundaki `npm run build` ile yeniden üretilir.
- **Kapsam dışı:**
  - Alt plan B ve C (lint, otomatik diff, PR özeti, MCP sunucusu).
  - `application/x-www-form-urlencoded` gövdesi.
  - İç içe nesnelerin içindeki dosya alanları (yalnız üst seviye dosya alanları ve dosya dizileri).
  - `oneOf`/`anyOf` için varyant seçici; form bu alanlarda JSON girişine düşer.
  - Doğrulayıcıda `prefixItems`, `if`/`then`/`else`, `not`, `dependent*`, `unevaluated*`.
  - JSON olmayan yanıtların doğrulanması; istemci tarafında boyut ön kontrolü.
  - Normal kod örneklerinde secret maskeleme: cURL bugün nasıl davranıyorsa (gövde yazıldığı gibi, profil credential'ı maskeli ipucu) yeni diller de öyle davranır. Ayıklama yalnız Pest taslağında yapılır, çünkü o dosya repoya girmek için üretilir.
- **Varsayımlar:**
  - Yeni girdiler `CHANGELOG.md` içinde `## Unreleased` başlığı altına yazılır. Mevcut `[0.0.10]` başlığı henüz tag'lenmemiş; sürüm kararı Levent'te.
  - Doğrulama gönderimi engellemez. Yalnız bugünkü gibi geçersiz JSON engeller; yanlış veriyle bilerek istek atmak geçerli bir test senaryosu.

## Alternatifler

- **Doğrulayıcı:**
  - (a) `ajv`: tam JSON Schema desteği, ama şemayı `new Function` ile derliyor; `unsafe-eval` içermeyen CSP'li host uygulamalarda panel kırılır. Bundle'a ~120 KB ekler.
  - (b) `@cfworker/json-schema`: eval kullanmıyor, ama yeni bağımlılık ve OpenAPI 3.0 `nullable` desteği yok.
  - **(c) Seçilen:** mevcut `resolveSchema` üstünde kod içi doğrulayıcı. OpenAPI'de pratikte kullanılan anahtar kelimeleri kapsar, CSP güvenli, bağımlılık yok. Desteklenmeyen anahtar kelimeler sessizce geçilir (yanlış alarm yerine kaçırma; panel bir yardım aracı, kapı değil).
- **Panel → proxy dosya taşıma:**
  - (a) Panelden proxy'ye gerçek multipart istek: Laravel tarafında ikinci bir doğrulama yolu, `UploadedFile` geçici dosyaları ve iki farklı istek biçimi.
  - **(b) Seçilen:** dosyalar JSON içinde base64 olarak gider, proxy hedefe gerçek multipart gövde kurar. Tek taşıma biçimi, mevcut `max_request_bytes` sınırı aynen geçerli. Bedeli ~%33 boyut artışı; README'de büyük dosya için sınırın artırılması anlatılır.
- **Doğruluk kaynağı:**
  - (a) Form durumu kaynak, JSON ondan türetilir: formun bilmediği alanlar kaybolur.
  - **(b) Seçilen:** JSON metni (`bodyText`) kaynak kalır. Form çözümlenmiş değeri düzenler ve `JSON.stringify(v, null, 2)` olarak geri yazar; bilinmeyen anahtarlar korunur. Taslak, secret ayıklama ve cURL zaten `bodyText` okuduğu için hiçbiri değişmez.

## Tasks

### Task 1: Şema doğrulayıcı kütüphanesi ✅ DONE
**Agent:** `frontend` · **Model:** `opus-5-5` · **Effort:** high · **Executor:** `claude`
**Depends-on:** —
**Scope-paths:** `resources/js/lib/schemaValidation.ts`, `resources/js/__tests__/schemaValidation.spec.ts`

> Agent/Model/Effort gerekçesi: JSON Schema semantiği (3.0 `nullable` ile 3.1 tip dizileri, `readOnly`/`writeOnly` yönü, union) akıl yürütme istiyor → `main`/high. Şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
Bir değeri OpenAPI şemasına karşı doğrulayıp yol bazlı, makine okunur sorun listesi döndüren saf bir kütüphane. Panel (Task 6) bunu hem istek hem yanıt için kullanacak.

#### To-Do
- New `resources/js/lib/schemaValidation.ts`: export `validateAgainstSchema(value, schema, document, direction: 'request' | 'response'): SchemaIssue[]` where `SchemaIssue = { path: string, code: string, expected?: string, actual?: string }`. Paths use dot/bracket notation from the root (`data.items[2].id`, root = `''`). Resolve `$ref`/`allOf` through the existing `resolveSchema` from `resources/js/lib/schema.ts`; do not copy its logic.
- Types: OAS 3.1 `type` arrays and 3.0 `nullable: true`; `integer` requires `Number.isInteger`; `number` accepts integers. Issue `code: 'type'` with `expected` and `actual` (`string`, `integer`, `number`, `boolean`, `null`, `array`, `object`).
- Objects: `required` (skip `readOnly` properties when `direction === 'request'`, skip `writeOnly` properties when `direction === 'response'`; `code: 'required'`), `properties`, `additionalProperties: false` (`code: 'additional'`) or schema form.
- Scalars and arrays: `enum`, `const`, `minimum`/`maximum`, both `exclusiveMinimum`/`exclusiveMaximum` forms (3.0 boolean, 3.1 number), `multipleOf`, `minLength`/`maxLength` counted in code points, `pattern` (an invalid regex is skipped inside try/catch), `minItems`/`maxItems`/`uniqueItems`, `items`. Light `format` checks only for `date-time`, `date`, `email`, `uuid`, `uri`; any other format passes.
- `oneOf`/`anyOf`: treated as "at least one branch validates with zero issues"; when none does, emit ONE issue `code: 'variant'` at that path, not the branch issues.
- Guards: recursion depth cap 64 (deeper values pass), stop collecting at `MAX_ISSUES = 50`. A missing/unresolvable schema returns `[]`.
- Same file: export `responseSchemaFor(document, operation, status: number)` that picks the response by exact code, then `NXX` (e.g. `2XX`), then `default`, and returns the schema of `application/json` or the first `+json` media type, else `null`.
- New `resources/js/__tests__/schemaValidation.spec.ts`: one case per keyword above (pass and fail), a `$ref` + `allOf` schema, `nullable` vs `type: ['string','null']`, `readOnly` required skipped on request only, the `variant` collapse, a self-referencing schema terminating, and `responseSchemaFor` exact/`2XX`/`default`/no-JSON.
#### Expected Output
- `schemaValidation.ts` with the two exports; spec green.
#### Verification
- `npx vitest run resources/js/__tests__/schemaValidation.spec.ts`
#### Risk Notes
- Desteklenmeyen anahtar kelimeler geçer sayılır; bu bilinçli (yanlış alarm, kaçırmaktan daha zararlı: kullanıcı paneli kapatır). README'de kapsanan liste yazılır (Task 9).
- `pattern` değerleri ECMAScript regex olarak çalıştırılır; PCRE'ye özgü bir desen derlenemezse atlanır.

### Task 2: Şemadan form bileşeni ✅ DONE
**Agent:** `frontend` · **Model:** `opus-5-5` · **Effort:** high · **Executor:** `claude`
**Depends-on:** —
**Scope-paths:** `resources/js/components/SchemaForm.vue`, `resources/js/lib/schemaForm.ts`, `resources/js/__tests__/SchemaForm.spec.ts`, `resources/js/lib/i18n.ts`, `resources/js/style.css`

> Agent/Model/Effort gerekçesi: Özyinelemeli bileşen, iki yönlü değer akışı ve bilinmeyen anahtarların korunması → `main`/high. Şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
İstek gövdesi şemasından düzenlenebilir bir form üretmek. Form JSON metninin yerine geçmez; aynı değeri başka bir görünümle düzenler.

#### To-Do
- New `resources/js/lib/schemaForm.ts`: export `fieldKind(schema, document)` returning one of `select` (has `enum`), `checkbox` (boolean), `number`, `integer`, `date` (`format: date`), `password` (`format: password` or `writeOnly`), `text`, `object`, `array`, `file` (`format: binary`, or `contentMediaType` present), `json` (union, unresolvable or anything else). Export `isFileSchema(schema, document)` (true for a file schema and for an array whose `items` is a file schema).
- New `resources/js/components/SchemaForm.vue` (recursive, `<script setup lang="ts">`): props `schema`, `document`, `modelValue: unknown`, `files?: Record<string, File[]>`, `depth?: number`; emits `update:modelValue` and `update:files`. Renders one native control per `fieldKind`, a `<fieldset>` with `<legend>` for objects, add/remove rows for arrays. Required properties carry the `required` attribute and a visible marker. Every control has a `<label for>`.
- File controls: `<input type="file">` (`multiple` for file arrays) only at the top level of the body object. They emit `update:files` keyed by property name and never write into `modelValue`.
- A `json` field is a single-line input holding `JSON.stringify` of the value; it writes back only when the text parses, otherwise it shows an inline error and keeps the last valid value.
- Unknown keys present in `modelValue` but absent from `properties` are preserved untouched in every emitted value. Depth cap 5: deeper objects render as a `json` field. Emitted values are new objects, never mutated props.
- `resources/js/lib/i18n.ts`: add tr/en keys under `form.*` (add row, remove row, invalid JSON, required marker, choose file, empty option). `resources/js/style.css`: form layout using the existing CSS variables, no new colours.
- New `resources/js/__tests__/SchemaForm.spec.ts`: `fieldKind` table; mounting with an enum, boolean, nested object, array of objects and binary property; editing each emits the expected value; an unknown key survives an edit; a file selection emits `update:files` only; invalid text in a `json` field does not emit.
#### Expected Output
- `SchemaForm.vue` + `schemaForm.ts`, new i18n keys and styles; spec green.
#### Verification
- `npx vitest run resources/js/__tests__/SchemaForm.spec.ts`
#### Risk Notes
- Formun ürettiği JSON iki boşluk girintili yazılır; kullanıcının elle yaptığı biçim düzeni Form görünümünde düzenleme yapılınca kaybolur. Kabul edildi; JSON görünümünde düzenleme biçimi korur.

### Task 3: Kod örneği üreticileri (cURL, Laravel Http, Guzzle, Fetch) ✅ DONE
**Agent:** `frontend` · **Model:** `sonnet-5-5` · **Effort:** high · **Executor:** `claude`
**Depends-on:** —
**Scope-paths:** `resources/js/lib/codeSamples.ts`, `resources/js/lib/tryIt.ts`, `resources/js/__tests__/codeSamples.spec.ts`, `resources/js/components/TryItPanel.vue`

> Agent/Model/Effort gerekçesi: Mevcut `buildCurlSample` kalıbını izleyen saf string üreticiler; davranış kuralı net, `base`/high yeterli. Şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
Aynı istek durumundan dört dilde kopyalanabilir örnek üretmek; cURL'ün bugünkü çıktısı bit bit aynı kalacak.

#### To-Do
- New `resources/js/lib/codeSamples.ts`: move `buildCurlSample`, `CurlState` and their private helpers (`joinUrl`, `appendQuery`, `shellQuote`, `hasHeader`) out of `resources/js/lib/tryIt.ts` unchanged; rename the state type to `SampleState` with `CurlState` kept as an alias. Update the import in `resources/js/components/TryItPanel.vue`. No other behaviour change in `tryIt.ts`.
- Extend `SampleState` with optional `bodyType?: 'json' | 'multipart'`, `formFields?: unknown` (the parsed multipart text fields) and `files?: { name: string, filename: string }[]`. When `bodyType === 'multipart'`, cURL emits one `--form 'name=value'` per flattened field and `--form 'name=@filename'` per file, and no JSON Content-Type header.
- Export `flattenFormFields(value: unknown): [string, string][]`: bracket notation for nested objects/arrays (`tags[0]`, `meta[color]`), booleans as `'1'`/`'0'`, `null` skipped, numbers via `String()`. Export `phpLiteral(value: unknown, indent?: number): string`: PHP short-array syntax, strings single-quoted with `\` and `'` escaped, `null`/`true`/`false` as keywords.
- `buildLaravelSample(state)`: `Http::withHeaders([...])->{method}('url', [...])` for JSON object bodies, `->withBody('raw', 'type')->send('METHOD', 'url')` for any other body, `->asMultipart()->attach('name', file_get_contents('filename'), 'filename')` per file for multipart. The profile credential uses the same masked hint cURL uses (`withToken('<hint>')` for bearer, `withBasicAuth` for basic, a header otherwise).
- `buildGuzzleSample(state)`: `(new \GuzzleHttp\Client())->request('METHOD', 'url', ['headers' => [...], 'json' => [...]])`; `'body'` for non-JSON bodies; `'multipart' => [['name' => ..., 'contents' => ...], ...]` with `fopen('filename', 'r')` for files.
- `buildFetchSample(state)`: `await fetch(url, { method, headers, body: JSON.stringify(...) })`; for multipart a `FormData` built with `append` per field and a file placeholder comment, with NO Content-Type header (the browser sets the boundary).
- New `resources/js/__tests__/codeSamples.spec.ts`: GET with query, POST JSON, raw text body, multipart with a file, each profile scheme, quote/backslash escaping in `phpLiteral` and `shellQuote`, `flattenFormFields` nesting. The existing panel and server-selection curl assertions must pass unchanged.
#### Expected Output
- `codeSamples.ts` with five builders and two helpers; `tryIt.ts` no longer contains curl code; specs green.
#### Verification
- `npx vitest run codeSamples TryItPanel tryItServers`
#### Risk Notes
- Taşıma sırasında cURL çıktısında tek karakter fark bile mevcut testleri kırar; testler değiştirilmeden geçmeli.

### Task 4: Pest taslağı ve gizli değer ayıklama ✅ DONE
**Agent:** `security` · **Model:** `opus-5-5` · **Effort:** xhigh · **Executor:** `claude`
**Depends-on:** Task 3
**Scope-paths:** `resources/js/lib/pestDraft.ts`, `resources/js/__tests__/pestDraft.spec.ts`, `resources/js/lib/tryItSession.ts`

> Agent/Model/Effort gerekçesi: Üretilen dosya repoya girmek için kopyalanıyor; credential, header ve gövde secret'larının hiçbirinin sızmaması gereken secret sınırı (çekirdek §2 secret) → `security`/`main`/xhigh. Kırmızı çizgi olduğu için şerit `claude`. Task 3'ün `phpLiteral` ve `flattenFormFields` yardımcılarını kullanıyor.

#### Amaç
Gönderilmiş istek ve gelen yanıttan, host uygulamanın kendi test paketine konabilecek bir Pest testi taslağı üretmek; hiçbir gerçek credential, token veya secret içermemesi garanti.

#### To-Do
- New `resources/js/lib/pestDraft.ts`: export `buildPestDraft(input)` where `input` is the send-time snapshot `{ method, path (app-relative, path params substituted), query, headers, body, bodyType, formFields, files, profile, parameters, securitySchemes, schemaSecretNames, response: { status, body } }`. Output: `it('<METHOD> <path> returns <status>', function () { ... });` using `phpLiteral` from `resources/js/lib/codeSamples.ts`.
- Credentials: the profile becomes a placeholder per scheme — `->withToken('<token>')`, `->withBasicAuth('<username>', '<password>')`, or `->withHeader('<credential_header>', '<credential>')`. The profile's `credential_hint` is NEVER emitted, masked or not.
- Header parameters keep their value only for an allowlist (`Accept`, `Accept-Language`, `Content-Type`, `X-Requested-With`, compared case-insensitively); every other header value becomes `'<redacted>'`. Path/query values for which `isSecretParameter` is true become `'<redacted>'`; export `isSecretParameter` from `resources/js/lib/tryItSession.ts` (no behaviour change there).
- Body: run it through the existing `blankSecrets(body, schemaSecretNames)` from `tryItToken.ts`. When it returns `''` for a non-empty body, omit the payload and emit `// TODO: request body omitted — it could not be checked for credentials.` Multipart files become `UploadedFile::fake()->create('<filename>', 1)` with `use Illuminate\Http\UploadedFile;` in the header comment.
- Request call: `getJson`/`postJson`/`putJson`/`patchJson`/`deleteJson`, else `->json('METHOD', ...)`. Assertions: `->assertStatus(<status>)` plus `->assertJsonStructure([...])` built from response KEYS only (depth 4, `'*'` for arrays of objects, scalars contribute their key); no response value ever appears. A non-JSON or empty response gets only `assertStatus`.
- New `resources/js/__tests__/pestDraft.spec.ts`: a bearer profile with a real-looking credential and hint, an `Authorization`/`X-Api-Key` header param, a secret query param, a body with `password` and a schema-marked `passphrase`, a response with `access_token` — assert none of the secret strings appears anywhere in the output; allowlisted headers survive; unparseable body with `password` yields the TODO line; method mapping table; multipart fake file.
#### Expected Output
- `pestDraft.ts` exporting `buildPestDraft`; `isSecretParameter` exported; spec green.
#### Verification
- `npx vitest run resources/js/__tests__/pestDraft.spec.ts resources/js/__tests__/tryItSession.spec.ts`
#### Risk Notes
- Ad tabanlı secret tespiti (mevcut `isSecretKey`) beklenmeyen bir alan adındaki secret'ı kaçırabilir; header tarafı bu yüzden allowlist ile fail-closed. Gövdede kalan risk README'de "taslağı commit'lemeden önce gözden geçirin" notuyla belirtilir.

### Task 5: Proxy'de multipart/dosya gövdesi ✅ DONE
**Agent:** `backend` · **Model:** `opus-5-5` · **Effort:** high · **Executor:** `claude`
**Depends-on:** —
**Scope-paths:** `src/Http/Controllers/ProxyController.php`, `tests/Feature/ProxyControllerTest.php`, `tests/Feature/ProxySecurityTest.php`

> Agent/Model/Effort gerekçesi: Dışarıya istek atan proxy'de yeni gövde biçimi; header injection ve boyut sınırı gibi güven sınırı kontrolleri → `main`/high. Mevcut giriş aynı yoldan geçtiği için kırmızı çizgi değil; şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
Panelin JSON içinde gönderdiği alan ve base64 dosyalardan hedefe gerçek bir `multipart/form-data` gövdesi kurmak; mevcut JSON yolu hiç değişmeden.

#### To-Do
- `src/Http/Controllers/ProxyController.php` validation: optional `body_type` in `json,multipart` (default `json`); `form_fields` array (max 200) of `{name: string max 255, value: string max 65535}`; `form_files` array (max 10) of `{name: string max 255, filename: string max 255, content_type: string max 255, data: string}`.
- Reject (422) any `name` or `filename` containing CR, LF, `"` or NUL; reject a `content_type` that does not match `^[\w.+-]+/[\w.+-]+$`; decode `data` with `base64_decode($data, true)` and reject `false`.
- When `body_type === 'multipart'` and the method is not GET/HEAD: build the body with `GuzzleHttp\Psr7\MultipartStream` (fields first, then files with their `filename` and `Content-Type`), cast it to string, and send it with content type `multipart/form-data; boundary=<stream boundary>`. Remove any client-supplied `Content-Type` header from `headers` before sending. `body` is ignored in this mode.
- Apply the existing `max_request_bytes` cap to the BUILT multipart string (same error response the JSON path returns today). Skip decoding entirely for GET/HEAD or `body_type === 'json'`.
- Tests in `tests/Feature/ProxyControllerTest.php`: a field + a file arrive at the target as multipart (`Http::assertSent` checks `isMultipart`/body contains the field, filename and decoded bytes, and the boundary header); client `Content-Type` is replaced; JSON path unchanged when `body_type` is absent.
- Tests in `tests/Feature/ProxySecurityTest.php`: CRLF/quote in `name` and `filename` → 422 and nothing sent; invalid base64 → 422; built body over `max_request_bytes` → rejected and nothing sent; 11 files → 422.
#### Expected Output
- Multipart support in `ProxyController` behind `body_type`; new tests green; existing proxy tests unchanged and green.
#### Verification
- `vendor/bin/pest tests/Feature/ProxyControllerTest.php tests/Feature/ProxySecurityTest.php`
#### Risk Notes
- Base64 ~%33 büyütür; varsayılan 256 KB sınırla ~190 KB dosya gönderilebilir. Sınır yapılandırılabilir, README'de anlatılır (Task 9).
- Guzzle 7 altındaki eski psr7 v2 sürümleri Content-Disposition parametrelerini kaçışlamıyor olabilir; CR/LF/`"` reddi bu yüzden sürümden bağımsız açık doğrulama olarak yapılıyor.

### Task 6: Panel entegrasyonu 1: doğrulama, form, multipart ✅ DONE
**Agent:** `frontend` · **Model:** `opus-5-5` · **Effort:** high · **Executor:** `claude`
**Depends-on:** Task 1, Task 2, Task 3, Task 5
**Scope-paths:** `resources/js/components/TryItPanel.vue`, `resources/js/lib/i18n.ts`, `resources/js/style.css`, `resources/js/__tests__/TryItPanel.spec.ts`

> Agent/Model/Effort gerekçesi: 758 satırlık panelde taslak, secret ve gönderim akışına dokunmadan üç yeni yeteneği bağlamak reaktif durum akışını iyi okumayı istiyor → `main`/high. Şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
Task 1, 2, 3 ve 5'in parçalarını panele bağlamak: Form/JSON görünümü, multipart gönderim, gönderim öncesi ve yanıt sonrası doğrulama listesi.

#### To-Do
- `resources/js/components/TryItPanel.vue`: compute `bodyKind` from the operation's request body media types — `application/json` → `json`, else `multipart/form-data` → `multipart`, else `raw` (today's text editor only). For `json`/`multipart` add a Form/JSON toggle backed by a module-level `bodyView` ref (default `json`). Form view renders `SchemaForm` bound to the parsed `bodyText` value and writes back `JSON.stringify(value, null, 2)`; when `bodyText` does not parse, the Form view is disabled with the existing invalid-JSON message.
- Multipart: files live in a component-local `ref<Record<string, File[]>>` only (never in `bodyText`, the draft or web storage). `sendRequest()` sends `body_type: 'multipart'`, `form_fields` from `flattenFormFields(parsed body minus file properties)` and `form_files` with base64 data read via `FileReader`/`arrayBuffer`. JSON operations send exactly today's payload.
- Request issues: before sending (live, computed) list missing required path/query/header parameters and `validateAgainstSchema(parsed body, body schema, document, 'request')` issues; for multipart, exclude file properties from the schema check and report missing required files separately. Shown as a non-blocking list above the send button; only invalid JSON keeps blocking as today.
- Response issues: after a response, run `responseSchemaFor(document, operation, status)` and validate the FULL parsed response body (not the 20 000-char display copy) with `direction: 'response'`. Show the issue list in the response modal; show a note when the status has no JSON schema; skip with a note when the body is binary, not JSON or was truncated by the proxy.
- `resources/js/lib/i18n.ts`: tr/en keys under `validation.*` that turn each issue `code` of a `SchemaIssue` into a sentence (`data.id: integer bekleniyordu, string geldi` / `data.id: expected integer, got string`), plus the toggle, file and note texts. `resources/js/style.css`: issue list and toggle styles with the existing variables.
- `resources/js/__tests__/TryItPanel.spec.ts`: toggle switches views and Form edits update the JSON editor; a missing required field shows an issue but send stays enabled; a multipart operation sends `body_type`, `form_fields` and base64 `form_files` (fetch stub inspects the payload); a response with `id: "1"` against an integer schema shows the type issue; a JSON operation's payload is byte-identical to today's; files never reach `sessionStorage`.
#### Expected Output
- Panel with Form/JSON toggle, multipart sending and both issue lists; all existing panel tests still green.
#### Verification
- `npx vitest run TryItPanel`
- Screenshot check: run the `ui-smoke` skill (Playwright, session-launched browser) on the symlinked host app's docs page with a JSON and a multipart operation open, Form view on, and an issue list visible. If no host app is reachable, report "UI screenshot not run" instead.
#### Risk Notes
- Yanıt doğrulaması tam gövdeyi bir kez daha `JSON.parse` eder; proxy zaten `max_response_bytes` ile sınırladığı için maliyet sınırlı.
- `FileReader` ile base64 kodlama büyük dosyada UI'yı kısa süre bekletebilir; boyut sınırı proxy'de olduğu için kabul edildi.

### Task 7: Panel entegrasyonu 2: kod örneği sekmeleri ve Pest ✅ DONE
**Agent:** `frontend` · **Model:** `opus-5-5` · **Effort:** high · **Executor:** `claude`
**Depends-on:** Task 4, Task 6
**Scope-paths:** `resources/js/components/TryItPanel.vue`, `resources/js/lib/i18n.ts`, `resources/js/style.css`, `resources/js/__tests__/TryItPanel.spec.ts`
**Merge-ack:** Task 6 alone already carries 6 To-Do bullets over 4 files in a 758-line component; adding the sample tabs and the send-time Pest snapshot would push one turn past the task-size ceiling.

> Agent/Model/Effort gerekçesi: Gönderim anı snapshot'ı ve sekmeler Task 6'nın yeni durumuna bağlanıyor; aynı bileşen, aynı akış → `main`/high. Şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
cURL bloğunu dil sekmeli bir örnek alanına çevirmek ve son gönderilen istekten Pest taslağını göstermek.

#### To-Do
- `resources/js/components/TryItPanel.vue`: replace the single curl block with a tab strip `cURL · Laravel · Guzzle · Fetch · Pest` backed by a module-level `sampleLanguage` ref (default `curl`). The copy button copies the active tab. The `<pre>` keeps `data-testid="curl-sample"` while cURL is active, and each tab gets `data-testid="sample-<lang>"`, so existing tests stay valid.
- The four live samples are computed from the current inputs (same inputs `curlSample` uses today, plus `bodyType`, parsed form fields and selected file names). The existing credential note stays under all four.
- Capture a `sentSample` snapshot in `sendRequest()` at send time (same moment as `sentTarget`) holding exactly the `buildPestDraft` input minus the response; fill `response` when it arrives. The Pest tab renders `buildPestDraft(sentSample)`; before the first send it shows a hint text instead. Changing the operation clears the snapshot.
- `resources/js/lib/i18n.ts`: tr/en keys for tab labels, the Pest hint and a "review before committing" note under the Pest tab. `resources/js/style.css`: tab strip styles reusing the existing tab look in `OperationDetail.vue`.
- `resources/js/__tests__/TryItPanel.spec.ts`: each tab renders its builder's output; copy copies the active tab; Pest tab shows the hint before send and a draft after send; the draft contains no profile hint and no secret body value from the sent request; editing the inputs after send does not change the Pest draft.
#### Expected Output
- Sample tabs with five languages; Pest draft bound to the sent request; panel tests green.
#### Verification
- `npx vitest run TryItPanel tryItServers`
- Screenshot check: run the `ui-smoke` skill (Playwright, session-launched browser) on the symlinked host app with the Laravel and Pest tabs open after one send. If no host app is reachable, report "UI screenshot not run" instead.
#### Risk Notes
- Pest snapshot'ı gönderim anındaki değerleri tutar; yanıt modalı açıkken girdi değişirse taslak eski isteği gösterir. Bu kasıtlı, çünkü taslak gerçekten gönderilmiş isteği temsil etmeli.

### Task 8: Bağımsız testler: doğrulayıcı kenar durumları ve Pest secret sınırı ✅ DONE
**Agent:** `frontend` · **Model:** `sonnet-5-5` · **Effort:** high · **Executor:** `claude`
**Depends-on:** Task 1, Task 4
**Scope-paths:** `resources/js/__tests__/schemaValidationEdge.spec.ts`, `resources/js/__tests__/pestDraftSecrets.spec.ts`

> Agent/Model/Effort gerekçesi: Testler uygulamayı yazanın dışında, JSON Schema semantiğinden ve secret garantisinden türetilen bağımsız göz; mekanik ama kapsamlı → `base`/high. Şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
Task 1 ve Task 4'ün garantilerini, uygulamayı okumadan spesifikasyondan türetilen testlerle sabitlemek.

#### To-Do
- New `resources/js/__tests__/schemaValidationEdge.spec.ts`, derived from JSON Schema / OAS semantics, not from the implementation: `1.0` is a valid `integer`; `exclusiveMinimum: true` (3.0) vs `exclusiveMinimum: 5` (3.1); emoji counted as one character for `maxLength`; `uniqueItems` with deep-equal objects; `nullable: true` together with `enum` lacking `null`; `additionalProperties` schema applied only to undeclared keys; a 100-level nested value hitting the depth cap without throwing; more than 50 issues capped at 50.
- New `resources/js/__tests__/pestDraftSecrets.spec.ts`: a property-style loop over every name in the secret list plus header/query/body/response positions, asserting the planted secret value never appears in `buildPestDraft` output; a basic-auth profile; a header-scheme profile with a custom header name; a body nested 6 levels with a credential at the bottom; an unparseable body containing `password`.
- Do NOT modify production code. A failing test is reported with the spec reference it encodes; the fix goes back to the owning task.
#### Expected Output
- Two new spec files; any failure reported, not patched.
#### Verification
- `npx vitest run resources/js/__tests__/schemaValidationEdge.spec.ts resources/js/__tests__/pestDraftSecrets.spec.ts`
#### Risk Notes
- Spesifikasyondan türetilen bir test bilinçli olarak desteklenmeyen bir anahtar kelimeye dayanırsa (Kapsam dışı listesi) test o durumu "geçer" olarak sabitler, hata olarak değil.

### Task 9: README ve CHANGELOG ✅ DONE
**Agent:** `docs` · **Model:** `sonnet-5-5` · **Effort:** medium · **Executor:** `claude`
**Depends-on:** Task 5, Task 7
**Scope-paths:** `README.md`, `CHANGELOG.md`

> Agent/Model/Effort gerekçesi: Teslim edilen davranışı anlatan düz dokümantasyon → `docs`/`base`/medium. Şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
Yeni yetenekleri ve proxy sözleşmesindeki eklemeleri belgelemek.

#### To-Do
- `CHANGELOG.md`: add entries under `## Unreleased` (create the heading above `## [0.0.10]` if absent) — `Added`: request/response schema validation, schema form + multipart/file upload, Laravel Http / Guzzle / Fetch samples, Pest draft; `Changed`: `POST /try-it` accepts optional `body_type`, `form_fields`, `form_files`.
- `README.md` Try-it security contract: multipart files travel base64-encoded inside the JSON request, the `max_request_bytes` cap applies to the built multipart body, and uploads need a raised cap (show the config key). State that names/filenames with CR/LF/quotes are rejected.
- `README.md` feature section: validation (non-blocking, supported keyword list, unsupported keywords pass), Form/JSON toggle, sample tabs, and that the Pest draft strips credentials but must be reviewed before committing.
#### Expected Output
- Updated `README.md` and `CHANGELOG.md` consistent with the shipped behaviour.
#### Verification
- `grep -n -A8 "^## Unreleased" CHANGELOG.md`
#### Risk Notes
- `[0.0.10]` başlığına dokunulmaz; sürüm numarası verme kararı Levent'te.

## Geri Alma Stratejisi

- Her task ayrı ve geri alınabilir bir diff; migration, DB veya kalıcı veri değişikliği yok, bu yüzden Şema Özeti bölümü de yok.
- **Proxy:** `body_type`, `form_fields`, `form_files` yalnız ekleniyor. Task 5 geri alınırsa eski panel bu alanları zaten göndermez; yeni panel multipart dışındaki her işlemde bugünkü payload'u gönderdiği için JSON akışı etkilenmez.
- **Panel:** Task 6 ve 7 geri alınırsa kütüphaneler (Task 1–4) kullanılmadan kalır, zararsızdır. cURL taşıması (Task 3) bit bit aynı çıktı ürettiği için tek başına geri alınabilir.

## Doğrulama Stratejisi

- **Test:** her task'ın kendi dar komutu (task içinde). Plan sonunda başlıktaki tek `**Verify:**` çalışır: tam Pest + Vitest + PHPStan + `npm run typecheck` + build.
- **Secret sınırı:** Task 4 kendi testleri, Task 8 bağımsız testleri ile iki kez sabitleniyor. Plan sonunda Codex review otomatik çalışır.
- **Arayüz:** Task 6 ve 7'de `ui-smoke` ekran görüntüsü kontrolü; host uygulama yoksa "çalıştırılmadı" diye raporlanır.
- **Manuel (opsiyonel, host uygulamada):**
  - Multipart bir uç noktaya küçük bir dosya gönderip hedefte alındığını görmek.
  - Bir login isteğinden sonra Pest sekmesindeki taslakta token, parola ve profil ipucunun olmadığını gözle kontrol etmek.
