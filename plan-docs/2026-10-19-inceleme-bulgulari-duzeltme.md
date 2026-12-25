# İnceleme Bulguları (B1–B6) ve Kalite Kapıları Düzeltmesi

**Date:** 2026-10-19
**Risk level:** high
**Verify:** `vendor/bin/pest --compact && npm test && vendor/bin/phpstan analyse --no-progress --memory-limit=1G && npm run typecheck && npm run build`
**Planning-model:** `opus-5-5`
**Planning-effort:** max
<!-- zirve arm: class = red-line architecture (credential storage boundary + atomic profile replace); the user picked zirve and switched with /effort max (zirve = main = opus-5-5 today, so the arm is expressed by effort). -->

Kaynak rapor: `plan-docs/2026-10-19-api-dock-inceleme-raporu.md` (incelenen sürüm `f5df1a8`). Raporda bildirilen 6 bulgu ve 15 PHPStan hatası, planlama sırasında koddan yeniden doğrulandı. `vue-tsc` ile yapılan ölçümde (yalıtılmış kurulum) path eşlemesi düzeltilince yalnız 3 gerçek `.vue` tip hatası kalıyor.

## Task Özeti

| # | Task | Agent | Model | Effort | Executor | Depends-on |
|---|---|---|---|---|---|---|
| 1 | B1 — Taslakta credential sınırı (bozuk JSON + şema işaretli alanlar) | `security` | `opus-5-5` | xhigh | `claude` | — |
| 2 | B2 — Doğrulama anahtar kelimelerinin diff sınıflandırması | `backend` | `opus-5-5` | high | `claude` | — |
| 3 | B3+B4 — Sunucuda atomik, kaynağa bağlı profil yenileme | `security` | `opus-5-5` | xhigh | `claude` | — |
| 4 | B3+B4 — Panelin yeni yenileme sözleşmesine geçmesi | `frontend` | `opus-5-5` | high | `claude` | Task 1, Task 3 |
| 5 | B5 — MCP aracında opsiyonel gövde | `backend` | `sonnet-5-5` | high | `claude` | — |
| 6 | B6 — Referanslı parametre birleştirme | `frontend` | `sonnet-5-5` | high | `claude` | — |
| 7 | PHPStan hatalarının kök nedenden temizlenmesi | `backend` | `opus-5-5` | high | `claude` | — |
| 8 | TypeScript/Vue tip denetimi kapısı | `frontend` | `sonnet-5-5` | high | `claude` | Task 4, Task 5, Task 6 |
| 9 | B1/B3/B4 için bağımsız regresyon testleri | `backend` | `sonnet-5-5` | high | `claude` | Task 4 |
| 10 | CHANGELOG ve README güncellemesi | `docs` | `sonnet-5-5` | medium | `claude` | Task 2, Task 7, Task 8, Task 9 |

## Amaç

19 Ekim inceleme raporundaki doğrulanmış davranış hatalarını kapatmak ve PHPStan ile TypeScript kontrollerini çalışır, yayın kapısına girebilir hale getirmek. Öncelik yüksek bulgularda: tarayıcı taslağına açık metin parola yazılması (B1) ve kırıcı şema değişikliklerinin `sync --check` kapısından geçmesi (B2). Kalan bulgular profil verisi kaybı (B3, B4) ile PHP ve arayüzün OpenAPI kurallarını farklı uygulaması (B5, B6).

## Kapsam

- **Katmanlar:** Try It arayüzü (taslak saklama, profil yenileme), profil HTTP uç noktası ve deposu, OpenAPI diff motoru, MCP dışa aktarımı (PHP ve AI paneli), parametre birleştirme, araç zinciri (tsconfig, `vue-tsc`), dokümantasyon.
- **Yeni bağımlılık:** `vue-tsc` (devDependency). SFC tip denetimi için resmi tek araç; `tsc` `.vue` dosyalarını denetleyemiyor. Bu plan onaylanırsa bağımlılık da onaylanmış sayılır. `@types/node` eklenmiyor: hatanın tek kaynağı Vite config dosyası ve o dosya tip denetiminden çıkarılıyor.
- **Sözleşme eklemeleri (yalnız ekleme, mevcut alan kaldırılmıyor):**
  - `POST /try-it/profiles` isteği opsiyonel `source` alanı alıyor.
  - Aynı uç noktanın yanıtına `replaced` (id listesi) ekleniyor.
  - Profil JSON'una `source` alanı ekleniyor.
  - `sync --check` / `api-dock:diff` artık bazı doğrulama değişikliklerini `breaking` raporluyor; yeni değişiklik tipi (slug) eklenmiyor.
- **Build:** `resources/dist`, en sondaki `**Verify:**` komutundaki `npm run build` ile yeniden üretilir.
- **Kapsam dışı:**
  - Gönderim anında auto-profile tetikleyicisinin (`hasSecretKey`) şema işaretli alanları da görmesi.
  - `$ref` şemalı parametrelerin `isSecretParameter` tarafından çözülmesi.
  - AiPanel ile PHP exporter arasındaki `allOf` katlama ve medya tipi seçim farkı.
  - Operation seviyesindeki diğer cosmetic alanlar (`callbacks` vb.).
  - Laravel 12 / PHP 8.3 matrisi.
  - Raporun `/tmp` altındaki geçici dosyaları.
- **Varsayımlar:**
  - Bir operasyon ve aynı hedef ortam için tek otomatik profil tutulur. Aynı ortama başka hesapla giriş, önceki otomatik profili değiştirir; bugünkü davranış da budur, yalnız kapsamı daralıyor.
  - 0.0.9 ile oluşmuş, `source` alanı olmayan eski otomatik profillere dokunulmaz. Kullanıcı bunları elle siler.
  - Değişiklikler yeni `0.0.10` sürüm kaydına yazılır, çünkü `v0.0.9` tag'i zaten atılmış.

## Alternatifler

- **B1 bozuk JSON:**
  - (a) Her bozuk gövdeyi boş yazmak: güvenli ama parola içermeyen yarım taslağı da kaybettirir.
  - (b) Son geçerli taslağı korumak: kalıcı katmana operasyon bazlı geri okuma bağımlılığı getirir.
  - **(c) Seçilen:** Gövde çözümlenemiyorsa, metinde bilinen ya da şemada işaretli bir credential adı veya `\u` kaçışı geçtiğinde gövde boş saklanır; aksi halde olduğu gibi saklanır. Fail-closed davranır ve sıradan yarım taslağı korur.
- **B3/B4:**
  - (a) Frontend'de istek sırasını tersine çevirmek: `max_profiles` dolu olduğunda kullanıcının kendi profilini düşürür (raporda reddedildi).
  - (b) Id ile değiştirme yapan yeni `PUT` uç noktası: hangi profilin değişeceği yine etikete bakılarak bulunur.
  - **(c) Seçilen:** Aynı `POST` isteğinde `source` gönderilir. Sunucu aynı `source` + aynı normalize `base_url` + aynı `server_variables` taşıyan kayıtları, yenisini yazdığı **tek** `mutate()` adımında kaldırır, sonra kapasite sınırını uygular. Yazma başarısız olursa hiçbir şey silinmez.
- **B5:**
  - (a) Her opsiyonel gövdeyi `body` altına almak: Scramble'ın bütün opsiyonel gövdeli araçlarının şeklini değiştirir.
  - (b) Alanları yaymaya devam edip iç `required` listesini düşürmek: "gövde gönderilirse `reason` zorunlu" kuralını kaybettirir.
  - **(c) Seçilen:** Yalnız `requestBody.required !== true` **ve** iç `required` listesi boş değilse gövde tek bir `body` argümanı olarak verilir. Scramble zorunluluğu iç `required` listesinden türettiği için Scramble çıktısı değişmez.
- **B2:**
  - (a) Bilinen her anahtar kelimeyi tek tek eklemek: gelecekte gelecek anahtar kelimeleri yine `cosmetic` sayar.
  - **(b) Seçilen:** Varsayılan ters çevriliyor. Yalnız açıklama amaçlı (annotation) anahtarlar `cosmetic` kalır. Yönü bilinen kısıtlar (`const`, `uniqueItems`, `multipleOf`, `format`, `nullable`, `min/maxProperties`, `min/maxContains`) bağlama göre daralma/genişleme olarak sınıflanır. Geri kalan bilinmeyen doğrulama değişiklikleri, mevcut `pattern` davranışı gibi fail-closed `breaking` olur.

## Tasks

### Task 1: B1 — Taslakta credential sınırı (bozuk JSON + şema işaretli alanlar) ✅ DONE
**Agent:** `security` · **Model:** `opus-5-5` · **Effort:** xhigh · **Executor:** `claude`

> Agent/Model/Effort gerekçesi: Taslağa ne yazılacağını belirleyen secret sınırı (çekirdek §2 secret). Bu yüzden `security` + `main` + xhigh; şerit `claude` (Codex executor şeridi kapalı, alan da kırmızı çizgi).

#### Amaç
Gönderilmemiş ya da yarım kalmış bir gövdedeki parolanın, ayrıca şemada `format: password` / `writeOnly` olarak işaretli alanların `sessionStorage['api-dock:try-it-draft']` içine açık metin yazılmasını engellemek.

#### To-Do
- `resources/js/lib/tryItToken.ts`: give `blankSecrets(body, extraKeys?: ReadonlySet<string>)` (and the walk it uses) an optional set of extra secret names, matched case-insensitively like `SECRET_KEYS`, blanked at any depth. Default behaviour without the argument stays unchanged for every other caller (`hasSecretKey` in `sendRequest` is NOT touched).
- Same file: when the body does NOT parse, return `''` if the raw text contains (case-insensitive substring) any name from `SECRET_KEYS` ∪ `extraKeys`, or contains a `\u` escape (a key could be spelled through an escape). Otherwise return the text verbatim. Rewrite the doc comment that says an unparseable body "is returned as it was", and the `ponytail:` note on `SECRET_KEYS`, so they match the new rule.
- `resources/js/lib/tryItSession.ts`: export a pure `bodySecretNames(schema, document): Set<string>` that resolves `$ref`/`allOf` via the existing `resolveSchema` and walks `properties` (recursively), `items`, `additionalProperties` (object form), `anyOf`/`oneOf`, collecting property names whose resolved schema has `format === 'password'` or `writeOnly === true`. It must be cycle-safe (visited set or depth cap) and return an empty set for a missing schema.
- Same file: `classifyInputs(inputs, parameters, securitySchemes, bodySecretNames = new Set())` passes the set to `blankSecrets`; update its doc comment.
- `resources/js/components/TryItPanel.vue`: compute the body schema's secret names once, using the same request-body + media-type resolution `initialBodyText()` already uses (`application/json`, else the first media type). Pass the set into the `classifyInputs` call in the draft watcher. The screen keeps showing what was typed; only the stored copy changes.
- Tests in `resources/js/__tests__/tryItToken.spec.ts` + `resources/js/__tests__/tryItSession.spec.ts`: `{"password":"review-secret"` → `''`; `not json` → verbatim; `\u` escape → `''`; extra names blanked. `bodySecretNames` through a component `$ref`, `allOf`, nested object, array items and a self-referencing schema. `classifyInputs` blanking a `passphrase` (`format: password`, `writeOnly: true`) value. Update the existing assertions that pinned the old verbatim behaviour.
#### Expected Output
- `blankSecrets` with optional extra names and the fail-closed unparseable rule; exported `bodySecretNames`; `classifyInputs` with a 4th parameter; the panel passes schema-derived names; updated/added specs green.
#### Verification
- `npx vitest run resources/js/__tests__/tryItToken.spec.ts resources/js/__tests__/tryItSession.spec.ts resources/js/__tests__/TryItPanel.spec.ts`
#### Risk Notes
- Kasıtlı davranış değişikliği: metninde credential adı geçen bozuk bir gövde, sayfa yenilendiğinde boş (ya da üretilen örnek) gelir. Eski "olduğu gibi sakla" testleri bilinçli olarak güncellenir.
- `writeOnly` alanlar gerçek bir secret olmasa da taslakta boş saklanır; güvenli yön budur.
- Ad eşleşmesi yol değil, ad tabanlı; aynı adı taşıyan başka bir alan da boşaltılır, bu da güvenli yönde kalır.

### Task 2: B2 — Doğrulama anahtar kelimelerinin diff sınıflandırması ✅ DONE
**Agent:** `backend` · **Model:** `opus-5-5` · **Effort:** high · **Executor:** `claude`

> Agent/Model/Effort gerekçesi: Sınıflandırma yönü request/response/shared bağlamına göre akıl yürütme istiyor, `laravel` doktrini devrede; `main`/high. Şerit `claude`, çünkü Codex executor şeridi kapalı (`execution: claude`).

#### Amaç
`const`, `uniqueItems`, `multipleOf` gibi doğrulama kısıtlarındaki değişikliklerin `cosmetic` sayılıp `sync --check` kapısından geçmesini engellemek; uyumluluğu belirlenemeyen değişiklikleri fail-closed `breaking` saymak.

#### To-Do
- `src/Support/SpecDiffer.php`: add `ANNOTATION_SCHEMA_KEYS` = `title`, `description`, `default`, `deprecated`, `readOnly`, `writeOnly`, `examples`, `example`, `externalDocs`, `xml`, `$comment`. In `compareSchema()`'s leftover pass, only these (and `x-*`, already handled) may produce `cosmetic_change`.
- Extend `compareConstraints()` directions with `minProperties`/`minContains` (+1) and `maxProperties`/`maxContains` (-1). Add boolean narrowing rules: `uniqueItems` (`true` is narrower) and OAS 3.0 `nullable` (`true` is wider). Every severity goes through `constraintSeverity()` so request/response/shared direction stays consistent.
- `const`: added → narrowed, removed → widened, value changed → `breaking`. `format`: added → narrowed, removed → widened, changed → `breaking`. `multipleOf`: added → narrowed, removed → widened; when both are numeric, new being a multiple of old → narrowed and old being a multiple of new → widened (exact arithmetic, guard floats). Any other change → `breaking`.
- Every remaining keyword that is neither structural nor annotation (`not`, `if`/`then`/`else`, `dependentRequired`, `dependentSchemas`, `propertyNames`, `patternProperties`, `unevaluatedProperties`, `unevaluatedItems`, `discriminator`, `$defs`, unknown keys) → `breaking` with the existing `schema_constraint_narrowed` slug. Description: "Schema keyword X changed; compatibility cannot be established safely." (mirrors the existing `pattern` branch). Do NOT add a new slug: the slug list in the class doc block is a stable public contract.
- Update the class doc block / `STRUCTURAL_SCHEMA_KEYS` comment so the new partition (structural · directional · annotation · fail-closed) is stated once.
- Tests in `tests/Unit/SpecDifferTest.php`: on a `POST /review` request body, `const v1→v2`, `uniqueItems` added and `multipleOf: 2` added → each `breaking` and `has_breaking: true`. Response-context counterparts of the directional cases → `additive`. A `description` change → still `cosmetic`; a `not` change → `breaking`. In `tests/Feature/SyncCommandTest.php`: `sync --check` exits `1` for the `const` case.
#### Expected Output
- New annotation/fail-closed partition in `SpecDiffer`; directional handling for the listed keywords; new unit + command tests green.
#### Verification
- `vendor/bin/pest tests/Unit/SpecDifferTest.php tests/Feature/SyncCommandTest.php`
#### Risk Notes
- Tüketicilerin CI'ı daha katı hale gelir: eskiden `cosmetic` geçen değişiklikler artık `sync --check`'i kırabilir. Bu bilinçli bir değişiklik ve CHANGELOG'da `Changed` altında duyurulur (Task 10).
- `format` değişikliği varsayılan olarak kısıt sayılıyor (Laravel kuralı → Scramble `format`). Scramble sürüm yükseltmesi `format` farkı üretirse `breaking` görünür; bu doğru sinyal kabul edildi.
- `readOnly`/`writeOnly` JSON Schema'da açıklama amaçlı anahtarlar olduğu için `cosmetic` kalır.

### Task 3: B3+B4 — Sunucuda atomik, kaynağa bağlı profil yenileme ✅ DONE
**Agent:** `security` · **Model:** `opus-5-5` · **Effort:** xhigh · **Executor:** `claude`

> Agent/Model/Effort gerekçesi: Şifreli credential deposunun okuma-değiştirme-yazma akışı ve veri kaybı garantisi (secret + data loss) → `security`/`main`/xhigh. Kırmızı çizgi olduğu için şerit `claude`.

#### Amaç
Otomatik login profilinin yenilenmesini tek istekte ve tek atomik depo adımında yapmak: başka ortamın ya da elle oluşturulmuş profilin silinmesini (B3), yeni kayıt başarısız olunca eskisinin kaybolmasını (B4) ve dolu `max_profiles` durumunda kullanıcının kendi profilinin düşmesini önlemek.

#### To-Do
- `src/Support/AuthProfileStore.php`: accept an optional non-secret `source` attribute in `put()`. Store it trimmed, and expose it from `withoutCredential()` as a string (`''` for records written before this field existed).
- Same file: when `source` is non-empty, inside the SAME `mutate()` closure that inserts the new record, remove every existing record with identical `source` AND identical normalized `base_url` AND identical normalized `server_variables` (order-insensitive). Normalize through the same helpers `put()` already applies, then insert the new record, then apply the `max_profiles` cap. A record without `source` is never matched.
- Report the removed ids out of that same closure without adding them to the profile record shape (smallest change, e.g. a by-reference out-parameter or a dedicated method). If encryption, validation or the cache write throws, nothing is removed: keep the single-write property of `mutate()`.
- `src/Http/Controllers/AuthProfileController.php`: validate `source` as `sometimes|nullable|string|max:255` and pass it through. Respond `201` with `{ profile, replaced: string[] }`. Keep the existing credential-never-echoed and logging guarantees unchanged.
- Tests in `tests/Feature/AuthProfileStoreTest.php`: same source + same target replaces; different `base_url` or `server_variables` keeps; a profile without source and the same label keeps. With `max_profiles` full, the replacement evicts nothing else. A failing cache write in persistent mode keeps the old profile.
- Tests in `tests/Feature/PackageSetupTest.php` (HTTP): the `source` validation 422, the `replaced` ids in the response, and `index` exposing `source`.
#### Expected Output
- `source`-scoped atomic replace in the store; additive `source` request field, `replaced` response field and `source` in profile JSON; feature tests green.
#### Verification
- `vendor/bin/pest tests/Feature/AuthProfileStoreTest.php tests/Feature/PackageSetupTest.php`
#### Risk Notes
- Session modunda atomiklik route seviyesindeki session blocking'e dayanır; persistent modda mevcut cache kilidi kullanılır. Kilit desteklemeyen store'da durum bugünkü gibi best-effort kalır.
- Profil JSON'una alan ekleniyor. Mevcut panel bilinmeyen alanı yok sayıyor (`isTryItProfile` yalnız gerekli alanlara bakıyor); Task 4 bunu teyit eder.
- `server_variables` karşılaştırması normalize değerlerle yapılmazsa aynı ortam farklı görünür ve eski otomatik profil birikir. Testte bu durum kapsanıyor.

### Task 4: B3+B4 — Panelin yeni yenileme sözleşmesine geçmesi ✅ DONE
**Agent:** `frontend` · **Model:** `opus-5-5` · **Effort:** high · **Executor:** `claude`
**Depends-on:** Task 1, Task 3

> Agent/Model/Effort gerekçesi: Profil seçimi, hedef serbest bırakma ve modül durumu arasında reaktif durum akışı var → `main`/high. Şerit `claude`, çünkü Codex executor şeridi kapalı. Task 1 ile aynı `TryItPanel.vue` dosyasını, Task 3 ile de sunucu sözleşmesini paylaşıyor.

#### Amaç
Otomatik profil yenilemesini etiket eşleşmesi ve "önce sil, sonra oluştur" sırasından kurtarıp Task 3'ün tek istekli `source` sözleşmesine bağlamak.

#### To-Do
- `resources/js/lib/tryItProfiles.ts`: add an optional `source` to `ProfileCredentialInput` and send it only when non-empty. On success, read `replaced: string[]` (missing or invalid → `[]`), capture the previous selection from the list BEFORE mutating it, remove the replaced ids, append the created profile, then `switchProfile(created, previous, variableDefaults)`. The previous profile's target is then released exactly as on a delete.
- `resources/js/components/TryItPanel.vue` `useTokenAsProfile()`: delete the label-based `stale` lookup and the `deleteProfile` loop. Pass `source: props.operation.key` when the key is ≤255 characters; a longer key sends no source and replaces nothing. Keep the 64-character label cut for display only. Rewrite the comments that describe delete-before-create.
- Leave `SettingsPanel`'s manual create path sending no `source` (manual profiles are never replaced).
- Tests in `resources/js/__tests__/TryItPanel.spec.ts`:
  - The auto-profile POST carries `source`, and no DELETE request is sent at all.
  - A replaced id disappears from `profiles` and the new one is selected.
  - A 500 on the POST leaves the list and the selection untouched.
  - Update the existing tests that asserted the label-based delete.
#### Expected Output
- One POST per auto-profile with `source`; client list kept in sync through `replaced`; no client-side delete in the login flow.
#### Verification
- `npx vitest run resources/js/__tests__/TryItPanel.spec.ts resources/js/__tests__/SettingsPanel.spec.ts`
#### Risk Notes
- `replaced` içinde seçili profil varsa `switchProfile` önceki profilin hedefini serbest bırakmalı; aksi halde yeni token eski ortama gider. Testte bu kapsanıyor.
- 0.0.9'dan kalan, `source` alanı olmayan otomatik profiller artık otomatik silinmez (varsayım, Kapsam bölümünde yazılı).

### Task 5: B5 — MCP aracında opsiyonel gövde ✅ DONE
**Agent:** `backend` · **Model:** `sonnet-5-5` · **Effort:** high · **Executor:** `claude`

> Agent/Model/Effort gerekçesi: Koşulu planda tam tanımlı, az dosyalı ve net desenli bir fix (PHP + aynası olan Vue) → `base`/high. Şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
İsteğe bağlı bir request body'nin iç `required` alanlarının, MCP aracında kök seviyede zorunlu argümana dönüşmesini engellemek; PHP exporter ile AI panelinin kopyaladığı tanımı aynı sözleşmede tutmak.

#### To-Do
- `src/Export/McpToolExporter.php` `inputSchema()`: also take the existing single-`body`-argument branch when `($requestBody['required'] ?? null) !== true` AND the composed body's `required` list is non-empty. The body schema is inserted whole (inner `required` preserved inside it) and `body` is NOT added to the tool-level `required`. Bodies that are required, or optional with no inner required names, keep today's spread output byte-for-byte.
- `resources/js/components/AiPanel.vue` MCP builder: mirror the same condition, using the `required` source it already reads (`bodySchema.required`). Update the "Mirrors McpToolExporter::inputSchema()" comment.
- Tests in `tests/Unit/McpToolExporterTest.php`: the report's fixture (`required: false`, inner `required: ["reason"]`) → tool has a `body` property with inner `required: ["reason"]` and tool-level `required` without `reason`/`body`. A required body → unchanged spread. An optional body without inner required → unchanged spread.
- Tests in `resources/js/__tests__/AiPanel.spec.ts`: the same three fixtures produce the same `inputSchema` as the PHP expectations.
#### Expected Output
- Optional bodies with inner required fields exported as a single optional `body` argument in both PHP and the AI panel; existing shapes unchanged.
#### Verification
- `vendor/bin/pest tests/Unit/McpToolExporterTest.php && npx vitest run resources/js/__tests__/AiPanel.spec.ts`
#### Risk Notes
- Bu kombinasyonu taşıyan elle yazılmış spec'lerde araç argümanının şekli değişir (alanlar `body` altına iner). Scramble çıktısı etkilenmez; CHANGELOG'da `Fixed` altında belirtilir.

### Task 6: B6 — Referanslı parametre birleştirme ✅ DONE
**Agent:** `frontend` · **Model:** `sonnet-5-5` · **Effort:** high · **Executor:** `claude`

> Agent/Model/Effort gerekçesi: Tek fonksiyonluk, algoritması planda tanımlı bir fix → `base`/high. Şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
Path seviyesindeki `$ref` parametre ile operasyon seviyesindeki aynı `(in, name)` parametresinin iki ayrı alan olarak görünmesini engellemek; operasyon tanımını son söz sahibi yapmak (PHP `overrideParameters` ile aynı kural).

#### To-Do
- `resources/js/lib/operations.ts`: pass `document` into `mergeParameters()`. Key each entry by `${in}:${name}` after resolving a `$ref` through the existing `resolvePointer`. An unresolvable ref, or a ref resolving to something without `in`/`name`, keeps its `$ref` string as the key. Store the ORIGINAL entry (ref or inline) so downstream resolution is unchanged; a later operation-level entry overrides the path-level one.
- New `resources/js/__tests__/operations.spec.ts` (`collectOperations`), covering four cases:
  - Path-level `#/components/parameters/UserId` (`path:id`, default `old-id`) plus operation-level inline `path:id` (default `new-id`) → exactly one parameter, the operation's.
  - The inverse (inline at path level, `$ref` at operation level) → the operation's ref wins.
  - A dangling ref is kept.
  - `operationParameters()` (from the try-it lib) yields a single `id` with value `new-id`.
#### Expected Output
- `mergeParameters` keyed on `(in, name)` for both refs and inline parameters; new spec green.
#### Verification
- `npx vitest run resources/js/__tests__/operations.spec.ts resources/js/__tests__/TryItPanel.spec.ts`
#### Risk Notes
- `parameters` dizisinin sırası, ilk ekleme konumunu korur (`Map` davranışı); görünür parametre sırası değişmez.

### Task 7: PHPStan hatalarının kök nedenden temizlenmesi ✅ DONE
**Agent:** `backend` · **Model:** `opus-5-5` · **Effort:** high · **Executor:** `claude`

> Agent/Model/Effort gerekçesi: Hataların ikisi gerçek sözleşme hatası (null dönen middleware adı, iterable olmayan route koleksiyonu), biri SSRF guard'ında. Bu yüzden `main`/high ve `laravel` doktrini devrede. Şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
`vendor/bin/phpstan analyse` (level 8) çıktısını 0 hataya indirmek ve hataları bastırmadan, kök nedeninden düzeltmek.

#### To-Do
- Obey PHPStan's own instruction text: no `@phpstan-ignore`, no baseline, no `assert()` or inline `@var` to override inference, no casts to silence, no widened parameter/return types.
- `src/Extensions/AiMetadataOperationExtension.php`: give `reflectionClass()` its `ReflectionClass<…>` generic, and remove the five redundant `array_values()` calls on values already typed as lists.
- `src/Extensions/FeatureOperationExtension.php`:
  - `middlewareParts()` returns `string|null` where `string` is declared: fix the logic (decide what an empty or null middleware name means and handle it), not the signature, unless null is genuinely valid and every caller handles it.
  - Line ~361: iterate the route collection through `getRoutes()`.
  - Remove the redundant `array_values()` and the always-true `is_string()`.
- `src/Support/OutboundRequestGuard.php` is the SSRF guard. NEVER remove or weaken a runtime check because PHPStan calls it always-true/false, unless the narrowing comes from a native type or a runtime check earlier in the same flow. If it comes only from PHPDoc, keep the runtime check and correct the PHPDoc instead. This applies to the port `> 65535` comparison (~293), the `is_string()` (~926) and the `@var` at ~934; the redundant `array_values()` (~559) may go.
#### Expected Output
- PHPStan reports 0 errors over `src`; behaviour unchanged except the two real contract fixes in `FeatureOperationExtension`.
#### Verification
- `vendor/bin/phpstan analyse --no-progress --memory-limit=1G`
- `vendor/bin/pest tests/Feature/ProxySecurityTest.php tests/Feature/ProxyControllerTest.php tests/Feature/AiMetadataTest.php tests/Feature/HostScrambleConfigTest.php`
#### Risk Notes
- `OutboundRequestGuard` güvenlik sınırı: bir runtime kontrolün "ölü kod" diye silinmesi, ileride PHPDoc ile gerçeğin ayrıştığı gün SSRF açığına dönüşür. Kural To-Do'da açıkça yazılı.
- `middlewareParts()` düzeltmesi feature/auth metadata çıktısını değiştirebilir; AiMetadata/feature testleri bunu yakalar.

### Task 8: TypeScript/Vue tip denetimi kapısı ✅ DONE
**Agent:** `frontend` · **Model:** `sonnet-5-5` · **Effort:** high · **Executor:** `claude`
**Depends-on:** Task 4, Task 5, Task 6

> Agent/Model/Effort gerekçesi: Araç yapılandırması ve ölçülmüş 3 tip hatası, desen net → `base`/high. Şerit `claude`, çünkü Codex executor şeridi kapalı. Diğer task'ların değiştirdiği `TryItPanel.vue`/`AiPanel.vue` üzerinde son kod denetlensin diye en sonda koşuyor.

#### Amaç
TypeScript ve Vue SFC tip denetimini çalışır hale getirmek ve tek komutla (`npm run typecheck`) yayın kapısına girebilir yapmak.

#### To-Do
- `tsconfig.json`: add `baseUrl` + `paths` `{"@/*": ["resources/js/*"]}` (mirrors the Vite alias) and `skipLibCheck: true`. Drop the Vite config file from `include` (it is node-only and would otherwise need `@types/node`). Add `ESNext.Disposable` to `lib` only if an error still requires it after `skipLibCheck`.
- Run `npm install --save-dev vue-tsc@^3` (approved by this plan; compatible with `typescript` ^5.9 and `vue` ^3.5). Add `"typecheck": "vue-tsc --noEmit"` to `package.json` scripts.
- Fix the measured SFC errors at the root, with no `any`, `@ts-ignore`/`@ts-expect-error`, or blind `as` casts:
  - `resources/js/components/TryItPanel.vue` — TS2352, `SchemaObject` → `ParameterObject` conversion.
  - `resources/js/components/OperationDetail.vue` — TS2345 on the tabs component props.
  - `resources/js/components/AiPanel.vue` — TS2345, `"path"` not assignable to `"header" | "query"`.
- Fix any additional error the final code surfaces the same way. If more than ~10 appear, stop and report rather than mass-casting.
#### Expected Output
- `npm run typecheck` exits 0; `vue-tsc` in `devDependencies` and the lockfile; `tsconfig.json` resolves `@/*`.
#### Verification
- `npm run typecheck`
- `npx vitest run resources/js/__tests__/TryItPanel.spec.ts resources/js/__tests__/AiPanel.spec.ts resources/js/__tests__/SettingsPanel.spec.ts`
#### Risk Notes
- `skipLibCheck` yalnız `node_modules` bildirimlerini atlar, proje kodunun denetimi tam kalır.
- Vite config dosyası tip denetimi dışında kalır; Vite onu esbuild ile yüklediği için çalışma zamanı etkilenmez.

### Task 9: B1/B3/B4 için bağımsız regresyon testleri ✅ DONE
**Agent:** `backend` · **Model:** `sonnet-5-5` · **Effort:** high · **Executor:** `claude`
**Depends-on:** Task 4

> Agent/Model/Effort gerekçesi: Secret ve veri kaybı bulgularında kenar durumlar ağır. Testleri kodu yazan `security`/`frontend` ajanından farklı bir ajan, raporun tekrar üretim adımlarından yazıyor (bağımsız göz) → `base`/high. Şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
Raporun tekrar üretim adımlarını, düzeltmeler geri alındığında kırılacak kalıcı regresyon testlerine dönüştürmek; testleri kodu yazan ajanın değil, gereksinimin şekillendirmesini sağlamak.

#### To-Do
- Derive every case from `plan-docs/2026-10-19-api-dock-inceleme-raporu.md` (B1, B3, B4 "Tekrar üretim" sections), not from the implementation. Each test must fail if its fix is reverted (state, in a one-line comment per test, which fix it guards).
- B1 tests in `resources/js/__tests__/TryItPanel.spec.ts` (mounted panel, jsdom). Typing the incomplete body `{"password":"review-secret"` must leave no `review-secret` anywhere in `sessionStorage['api-dock:try-it-draft']`. The same holds for a `passphrase` declared `type: string, format: password, writeOnly: true` behind a component `$ref`, with a valid body. A non-secret invalid draft (`{"title":"half`) survives a remount verbatim.
- B3 tests in `tests/Feature/PackageSetupTest.php` (HTTP): a `production` profile created with `source` and target `https://prod.example.com/api`, then a POST with the same `source` and target `https://staging.example.com/api` → the production profile still exists. A manually created profile with the same label is untouched.
- B4 tests in `tests/Feature/AuthProfileStoreTest.php`: a replacement whose write fails (persistent mode, failing cache `put`) leaves the previous profile readable. With `max_profiles` reached, a replacement never evicts an unrelated profile.
- Do not modify production code. If a case fails, report it as a finding with the failing assertion instead of adjusting the test to pass.
#### Expected Output
- New regression tests for B1/B3/B4 in the three files, each annotated with the fix it guards; all green against the fixed code.
#### Verification
- `npx vitest run resources/js/__tests__/TryItPanel.spec.ts`
- `vendor/bin/pest tests/Feature/AuthProfileStoreTest.php tests/Feature/PackageSetupTest.php`
#### Risk Notes
- Task 3/4 testleriyle örtüşme beklenir; burada amaç kapsam genişletmek değil, raporun birebir senaryolarını yazarından bağımsız olarak sabitlemek.

### Task 10: CHANGELOG ve README güncellemesi ✅ DONE
**Agent:** `docs` · **Model:** `sonnet-5-5` · **Effort:** medium · **Executor:** `claude`
**Depends-on:** Task 2, Task 7, Task 8, Task 9

> Agent/Model/Effort gerekçesi: Mevcut CHANGELOG biçimini izleyen sürüm notu ve küçük README düzeltmeleri → `base`/medium. Şerit `claude`, çünkü Codex executor şeridi kapalı.

#### Amaç
Bu planın değişikliklerini yeni `0.0.10` kaydına ve gerekiyorsa README'ye, `release.sh`'in beklediği biçimde yazmak.

#### To-Do
- Read how `release.sh` checks `CHANGELOG.md` (`## [X.Y.Z]` heading, empty `## Unreleased`). Add `## [0.0.10] - 2026-10-19` above `[0.0.9]`, in the existing voice: bold lead sentence, then why. Sections:
  - **Security:** B1 drafts — unparseable bodies naming a credential, and schema `format: password`/`writeOnly` fields, are no longer stored.
  - **Changed:** stricter `api-dock:diff` / `sync --check` classification (list the keyword groups); profile `source` field and the `replaced` response (additive); auto-profile replacement scoped to the same operation + target, and legacy 0.0.9 auto-profiles without `source` are left for manual deletion.
  - **Fixed:** B4 failed refresh no longer loses the old profile; B5 optional body in MCP tools; B6 duplicate referenced parameter.
  - **Added:** `npm run typecheck` (`vue-tsc`).
- `README.md`: update every sentence that describes auto-profile replacement, diff/`sync --check` severity rules or the try-it profile endpoint payload, so it matches the new behaviour. Add nothing else.
- Do not edit released sections (`[0.0.9]` and older).
#### Expected Output
- `CHANGELOG.md` with a complete `[0.0.10]` section; README sentences consistent with the shipped behaviour.
#### Verification
- `grep -n "^## \[0.0.10\]" CHANGELOG.md`
#### Risk Notes
- Yayınlanmış `0.0.9` kaydındaki "previous login of the same endpoint is replaced" cümlesine dokunulmaz; düzeltmesi `0.0.10` altında anlatılır.

## Geri Alma Stratejisi

- Her task ayrı ve geri alınabilir bir diff; migration ya da yıkıcı veri işlemi yok.
- **Profil deposu:** `source` alanı yalnız ekleniyor. Kod geri alınırsa oturumdaki `source` anahtarı zararsız kalır, çünkü `withoutCredential()` alanları tek tek seçiyor. `replaced` yanıt alanını eski panel yok sayar.
- **SpecDiffer:** daha katı sınıflandırma tüketici CI'ını kırarsa Task 2 tek başına geri alınabilir. Tüketici tarafında geçici çözüm, snapshot'ı `api-dock:sync` (check'siz) ile güncellemektir.
- **Araç zinciri:** `vue-tsc` kaldırmak için `npm uninstall vue-tsc` yeter, `tsconfig.json` değişikliği tek dosya.

## Doğrulama Stratejisi

- **Test:** her task'ın kendi dar komutu (task içinde). Plan sonunda başlıktaki tek `**Verify:**` çalışır: tam Pest + Vitest + PHPStan (0 hata) + `npm run typecheck` + build.
- **Regresyon:** raporun altı tekrar üretim senaryosu kalıcı test olarak eklenir (Task 1–6 ve Task 9). Plan sonunda Codex review otomatik çalışır.
- **Manuel (opsiyonel, host uygulamada):**
  - Login gövdesine yarım JSON yazıp `sessionStorage`'ı kontrol et.
  - Prod ve staging hedefleriyle iki kez login olup profil listesinde ikisinin de kaldığını gör.
