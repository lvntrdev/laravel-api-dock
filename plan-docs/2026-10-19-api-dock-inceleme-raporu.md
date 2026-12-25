# API Dock inceleme raporu

**Tarih:** 19 Ekim 2026

**İncelenen sürüm:** `f5df1a8cc1d23bc5fd539420c8a4a4cb9fa0b5cf`

**Paket:** `lvntr/api-dock`

**Kapsam:** Laravel paketi, OpenAPI üretim ve karşılaştırma akışı, MCP çıktısı, Try It arayüzü, credential profilleri ve mevcut kalite kontrolleri.

Çalışma alanında `api_docs` adlı ayrı bir dizin bulunmadığından inceleme mevcut `api-dock` deposu üzerinden yapıldı. Başlangıçta çalışma ağacı temizdi. Bu çalışma yalnızca raporlama içerir; paket kaynakları, mevcut testler ve dağıtım varlıkları değiştirilmedi.

## Genel değerlendirme

Mevcut PHP ve arayüz testlerinin tamamı başarılı, ancak **iki yüksek öncelikli ve dört orta öncelikli davranış hatası doğrulandı**. Öncelik, tarayıcı taslaklarında açık metin kimlik bilgisi kalmasını ve API sözleşmesini bozan değişikliklerin CI kontrolünden geçmesini engellemek olmalı.

Profil yenileme akışında iki ayrı veri kaybı durumu, MCP çıktısında zorunluluk hatası ve referanslı parametrelerin arayüzde iki kez gösterilmesi de mevcut. PHPStan ve TypeScript kontrolleri ayrıca başarısız; başarılı test ve derleme sonuçları bu kontrollerin yerini tutmuyor.

| Bulgu | Öncelik | Doğrulanan sorun |
| --- | --- | --- |
| B1 | P1 — yüksek | İstek taslakları açık metin parola saklayabiliyor |
| B2 | P1 — yüksek | Bazı kırıcı şema değişiklikleri `cosmetic` sınıfına düşüyor |
| B3 | P2 — orta | Staging girişi, aynı etiketli production profilini siliyor |
| B4 | P2 — orta | Yeni profil kaydı başarısız olduğunda eski profil kayboluyor |
| B5 | P2 — orta | Opsiyonel request body, MCP aracında zorunlu girdiye dönüşüyor |
| B6 | P2 — orta | Referanslı parametrenin override edilmesi iki ayrı giriş alanı üretiyor |

P1, yayın öncesinde öncelikle ele alınması gereken bulguyu; P2, belirli bir kullanım veya hata koşulunda işlevi bozan bulguyu ifade eder.

## B1 İstek taslaklarında parola saklanması

**Konumlar:** [tryItToken.ts:106](/Volumes/LeventT7/Projects/Paketler/api-dock/resources/js/lib/tryItToken.ts:106), [tryItToken.ts:160](/Volumes/LeventT7/Projects/Paketler/api-dock/resources/js/lib/tryItToken.ts:160), [tryItSession.ts:251](/Volumes/LeventT7/Projects/Paketler/api-dock/resources/js/lib/tryItSession.ts:251), [TryItPanel.vue:266](/Volumes/LeventT7/Projects/Paketler/api-dock/resources/js/components/TryItPanel.vue:266).

Taslak kaydı her gövde düzenlemesinde çalışıyor. `hasSecretKey()` JSON çözümlenemediğinde `false` döndürüyor; `blankSecrets()` bu sonucu gövdeyi değiştirmeden saklama izni olarak kullanıyor. Ayrıca request body şeması `classifyInputs()` çağrısına aktarılmadığından gövdedeki `format: password` ve `writeOnly` işaretleri dikkate alınmıyor.

İki durum arayüz bileşeni üzerinden doğrulandı:

1. Gövde editörüne kapanış süslü parantezi olmayan `{"password":"review-secret"` girildi. Gönderme düğmesi devre dışı kaldığı halde `sessionStorage['api-dock:try-it-draft']` içinde `review-secret` bulundu.
2. `passphrase` alanı şemada `type: string`, `format: password`, `writeOnly: true` olarak tanımlandı. Geçerli `{"passphrase":"schema-secret"}` gövdesindeki değer de aynı depoya açık metin yazıldı.

**Etki:** Gönderilmeyen veya henüz tamamlanmamış bir isteğin parolası bile tarayıcının sekme deposuna girebiliyor ve sayfa yenilemesinden sonra kalabiliyor. Doğrulanan etki `sessionStorage` içindeki taslak verisidir.

**Düzeltme yönü:** Çözümlenemeyen JSON'u kalıcı taslağa yazmamak; body şemasını referanslarıyla birlikte çözerek parola alanlarını temizlemek. Geçerli JSON, yazım sırasında oluşan geçersiz ara durumlar ve şemayla işaretlenmiş özel alan adları birlikte kapsanmalı.

## B2 Kırıcı şema değişikliklerinin kozmetik sayılması

**Konumlar:** [SpecDiffer.php:45](/Volumes/LeventT7/Projects/Paketler/api-dock/src/Support/SpecDiffer.php:45), [SpecDiffer.php:1287](/Volumes/LeventT7/Projects/Paketler/api-dock/src/Support/SpecDiffer.php:1287), [SpecDiffer.php:2178](/Volumes/LeventT7/Projects/Paketler/api-dock/src/Support/SpecDiffer.php:2178), [SyncCommand.php:30](/Volumes/LeventT7/Projects/Paketler/api-dock/src/Console/SyncCommand.php:30).

Yapısal olarak karşılaştırılmayan şema alanları genel `compareCosmeticFields()` akışına düşüyor. Bu yüzden doğrulama kurallarını değiştiren bazı alanlar açıklama metni değişikliği gibi sınıflandırılıyor.

`POST /review` operasyonunun JSON request body şemasında aşağıdaki karşılaştırmalar doğrudan `SpecDiffer` ile çalıştırıldı:

| Önce | Sonra | Artık kabul edilmeyen örnek | Gerçek sonuç |
| --- | --- | --- | --- |
| `type: string, const: v1` | `type: string, const: v2` | `"v1"` | `cosmetic`, `has_breaking: false` |
| Tekrarlı öğelere izin veren dizi | `uniqueItems: true` eklenmesi | `["a","a"]` | `cosmetic`, `has_breaking: false` |
| `type: integer` | `multipleOf: 2` eklenmesi | `3` | `cosmetic`, `has_breaking: false` |

Bu alanlar veri doğrulama kısıtlarıdır. [JSON Schema doğrulama standardı](https://json-schema.org/draft/2020-12/json-schema-validation) bu davranışları tanımlar.

**Etki:** `sync --check`, yalnızca `hasBreaking()` değerine göre başarısız oluyor. Yukarıdaki doğrulanmış sonuçlar ve komutun bu koşulu birlikte değerlendirildiğinde, bu değişikliklerin CI kapısından başarıyla geçeceği görülüyor. İstemcilerin önceden geçerli istekleri yeni sürümde reddedilebilir.

**Düzeltme yönü:** Bu doğrulama alanlarını yapısal karşılaştırmaya almak; daralma/genişleme yönünü request ve response bağlamına göre sınıflandırmak. Uyumluluğu belirlenemeyen doğrulama değişikliklerini otomatik olarak `cosmetic` kabul etmemek. Üç örnek, `sync --check` çıkış kodunu da doğrulayan regresyon senaryolarına dönüştürülmeli.

## B3 Otomatik token kaydı başka ortamın profilini siliyor

**Konum:** [TryItPanel.vue:397](/Volumes/LeventT7/Projects/Paketler/api-dock/resources/js/components/TryItPanel.vue:397).

Eski login profilleri yalnızca görünür `label` eşitliğine göre seçiliyor. Etiket operasyonun path bilgisinden üretiliyor; `base_url`, sunucu değişkenleri ve profilin otomatik oluşturulup oluşturulmadığı karşılaştırılmıyor.

**Tekrar üretim:** `Token from /login` etiketli, `https://prod.example.com/api` adresine ait bir profil oluştur. Aynı panelde hedefi `https://staging.example.com/api` yapıp `/login` isteği gönder. Başarılı token yanıtından sonra arayüzün production profilinin kimliğine `DELETE /try-it/profiles/production` gönderdiği doğrulandı.

**Etki:** Kullanıcının farklı ortam için sakladığı profil, yeni bir ortama giriş yapması nedeniyle siliniyor. Aynı etiketi taşıyan elle oluşturulmuş profil de bu filtreye takılabilir.

**Düzeltme yönü:** Otomatik profiller için görünür etiketten bağımsız bir kimlik kullanmak. Yenileme eşleşmesini en azından operasyon, gerçek hedef ortam ve otomatik profil kökeniyle sınırlandırmak. Farklı hesap profillerinin nasıl korunacağı da bu kimlik tasarımında belirlenmeli.

## B4 Başarısız profil yenilemesi mevcut profili kaybettiriyor

**Konum:** [TryItPanel.vue:408](/Volumes/LeventT7/Projects/Paketler/api-dock/resources/js/components/TryItPanel.vue:408).

Yenileme, önce eski profili silen ve ardından yenisini oluşturan iki ayrı HTTP işleminden oluşuyor. İkinci işlem başarısız olduğunda birincisini geri alan bir mekanizma yok.

**Tekrar üretim:** Mevcut login profiliyle başarılı bir token yanıtı al. Eski profilin `DELETE` isteğini başarılı, yeni profilin `POST` isteğini `500` dönecek şekilde çalıştır. Arayüz hata mesajını gösterirken profil listesinin boş kaldığı doğrulandı. Aynı sonuç yeni kayıt isteğinin bağlantı veya doğrulama nedeniyle başarısız olması halinde de kod akışından beklenir.

**Etki:** Başarısız bir yenileme, önceden kullanılabilen kaydı ortadan kaldırıyor. Silme isteği ayrıca throttle kotasını tükettiği için sınıra yakınken ikinci adımın reddedilmesi de mümkün.

**Düzeltme yönü:** Sunucuda tek işlemle profil yenileme/upsert desteği sağlamak ve mevcut kilitleme yaklaşımı altında uygulamak. Yeni kayıt güvenceye alınmadan eskisini kaldırmamak; `max_profiles` nedeniyle yanlış profilin düşmesini de aynı işlem içinde ele almak. Yalnızca frontend istek sırasını tersine çevirmek kapasite sorununu çözmez.

## B5 MCP çıktısı opsiyonel gövdeyi zorunlu hale getiriyor

**Konumlar:** [McpToolExporter.php:307](/Volumes/LeventT7/Projects/Paketler/api-dock/src/Export/McpToolExporter.php:307), [AiPanel.vue:263](/Volumes/LeventT7/Projects/Paketler/api-dock/resources/js/components/AiPanel.vue:263).

Object gövdenin alanları MCP aracının kök girdilerine taşınırken gövde şemasının `required` listesi koşulsuz olarak aracın `required` listesine ekleniyor. `requestBody.required: false` bu dalda dikkate alınmıyor.

**Tekrar üretim:** Request body isteğe bağlı olsun; gövde gönderilirse `reason` alanını zorunlu kılsın:

```json
{
  "required": false,
  "content": {
    "application/json": {
      "schema": {
        "type": "object",
        "properties": { "reason": { "type": "string" } },
        "required": ["reason"]
      }
    }
  }
}
```

PHP exporter çıktısı ve arayüzün kopyaladığı MCP tanımı, kök seviyede `required: ["reason"]` üretti. Oysa request body'nin zorunluluğu gövdenin kendi alanlarının zorunluluğundan ayrıdır. [OpenAPI Request Body Object](https://spec.openapis.org/oas/v3.1.0.html#request-body-object).

**Etki:** API'nin gövdesiz kabul ettiği çağrı MCP şemasında geçersiz oluyor; araç tüketicisi kullanıcıdan gereksiz bir değer isteyebilir veya çağrıyı reddedebilir.

**Düzeltme yönü:** Opsiyonel gövdeyi ayrı bir `body` girdisiyle temsil ederek iç zorunlulukları o nesnede korumak veya eşdeğer koşullu bir şema kullanmak. PHP ve arayüz aynı sözleşme örnekleriyle doğrulanmalı.

## B6 Referanslı parametre override edildiğinde arayüzde iki kez görünüyor

**Konum:** [operations.ts:161](/Volumes/LeventT7/Projects/Paketler/api-dock/resources/js/lib/operations.ts:161).

Parametreler birleştirilirken referanslı tanım `$ref` metniyle, doğrudan tanım ise `in:name` anahtarıyla saklanıyor. Aynı parametreyi tanımlasalar bile anahtarları farklı olduğu için ikisi de listede kalıyor. OpenAPI'de parametre kimliği isim ve konum çiftidir; operasyon tanımı path seviyesindeki tanımı geçersiz kılar. [OpenAPI Operation Object](https://spec.openapis.org/oas/v3.1.0.html#operation-object).

**Tekrar üretim:** Path seviyesinde `#/components/parameters/UserId` referansıyla `path:id` tanımla ve varsayılanını `old-id` yap. Operasyon seviyesinde aynı `path:id` parametresini doğrudan tanımlayıp varsayılanını `new-id` yap. Arayüzde iki `id` alanı oluştu. İlk alan `chosen-id` olarak değiştirildiğinde gönderilen isteğin hâlâ `/users/new-id` olduğu doğrulandı.

**Etki:** Görünen alanlardan biri düzenlense bile isteği diğer alanın değeri belirliyor. Parametre listesine dayanan doküman ve AI çıktıları da iki tanımı birlikte alabiliyor.

**Düzeltme yönü:** Birleştirme öncesinde referansları çözmek ve tüm parametreleri aynı `(in, name)` anahtarıyla eşleştirmek; operasyon seviyesindeki tanımı son söz sahibi yapmak.

Bu durum [18 Ekim inceleme planında](/Volumes/LeventT7/Projects/Paketler/api-dock/plan-docs/2026-10-18-code-review-8-bulgu.md:40) kapsam dışında bırakılmıştı. Burada mevcut sürümde devam ettiği ayrıca doğrulandı.

## Test ve kalite kontrol sonuçları

| Kontrol | Sonuç |
| --- | --- |
| `vendor/bin/pest --compact` | 330 test başarılı, 1273 assertion |
| `npm test -- --reporter=dot` | 16 dosyada 129 test başarılı |
| `npm run build -- --outDir /tmp/api-dock-review-build-20261019` | Başarılı; depodaki `resources/dist` değiştirilmedi |
| `vendor/bin/pint --test --no-ansi` | Başarılı |
| `composer validate --no-check-publish` | Başarılı |
| `vendor/bin/phpstan analyse --no-progress --memory-limit=1G` | Başarısız; 15 hata |
| `node_modules/.bin/tsc --noEmit` | Başarısız; modül çözümleme, ortam tipi ve bunları izleyen tip hataları |
| Geçici arayüz tekrar üretim kontrolleri | 6 kontrol mevcut hatalı davranışları doğruladı |
| Geçici PHP tekrar üretimleri | 3 diff senaryosu ve 1 MCP senaryosu yukarıdaki çıktıları üretti |

**PHPStan:** Hatalar `AiMetadataOperationExtension`, `FeatureOperationExtension` ve `OutboundRequestGuard` dosyalarında toplanıyor. Eksik `ReflectionClass` generic tipi, belirtilen dönüş tipiyle uyuşmayan middleware ayrıştırma sonucu, iterable olarak tanınmayan route koleksiyonu ve gereksiz/daima doğru kontroller raporlanıyor. Bu 15 teşhis, 15 ayrı çalışma zamanı hatası olarak sayılmadı.

**TypeScript:** [tsconfig.json](/Volumes/LeventT7/Projects/Paketler/api-dock/tsconfig.json:2) içinde `@/*` için `paths` eşlemesi yok. Node tipleri çözümlenemiyor; `Disposable` gibi kullanılan tipler için de mevcut `lib` ayarı yetersiz. Vite alias'ı tek başına TypeScript çözümlemesini yapılandırmıyor. [package.json](/Volumes/LeventT7/Projects/Paketler/api-dock/package.json:5) içinde ayrı bir typecheck komutu bulunmuyor. Vue bileşenlerinin tip denetimi için `vue-tsc` tabanlı bir kontrol de kurulmalı; düz `tsc` sonucu bütün Vue script/template içeriğinin doğrulandığı anlamına gelmez.

**Doğrulama ortamı:** PHP 8.5.10, Node 24.21.0, Laravel 13.37.0, Scramble 0.13.49, Guzzle 8.3.0, Pest 5.3.3, PHPStan 2.3.1, Larastan 3.13.0. Sonuçlar kurulu bağımlılık kümesine aittir; Laravel 12 ve PHP 8.3 kombinasyonu çalıştırılmadı.

Tekrar üretimler uygulama kodunu değiştirmeden `/tmp/api-dock-review-20261019` altında hazırlandı. Arayüz kontrolleri jsdom ve taklit HTTP yanıtlarıyla, PHP karşılaştırmaları gerçek paket sınıflarıyla çalıştı. Bunlar hatalı davranışın varlığını doğrulayan kontrollerdir; düzeltme yapılmış olduğunu göstermez.

```bash
node_modules/.bin/vitest run --config /tmp/api-dock-review-20261019/vitest.config.mjs --reporter=verbose
php /tmp/api-dock-review-20261019/review.php
```

Bu geçici dosyalar temizlenebilir; her bulgunun tekrar üretim girdisi ve gözlenen sonucu yukarıda ayrıca verilmiştir.

## Korunması gereken mevcut yapı

`DocumentGenerator` ile HTTP spec, snapshot ve exporter akışlarının aynı üretim noktasından geçmesi tutarlılığı destekliyor. Outbound isteklerin tek guard üzerinden yapılması, doğrulanan DNS adreslerinin cURL'e sabitlenmesi, redirect'lerin kapalı olması ve gövde sınırları belirgin güvenlik önlemleri. Profil deposu credential'ı şifreleyerek saklıyor ve normal okumalarda maskeli değer döndürüyor. Mevcut testler bu alanların önemli bir bölümünü kapsıyor.

HTTP erişiminde varsayılan `middleware: ['web']` ve `gate.enabled: false` kullanımı README'de açıkça belirtilmiş bir dağıtım tercihidir; bu raporda yeni bir kod hatası olarak sayılmadı. Canlı host uygulamasının erişim ayarları, gerçek ağ davranışı ve tarayıcıdaki görsel görünüm bu incelemenin doğrulama kapsamına girmiyor.

## Önerilen düzeltme sırası

1. **B1:** Taslak saklama sınırını düzelt; eksik JSON ve şemayla işaretlenen credential alanları için koruma ekle.
2. **B2:** Diff sınıflandırmasını düzelt; komut çıkış kodunu doğrulayan CI senaryoları ekle.
3. **B3 ve B4:** Profil kimliğini ortam ve operasyon bazında tanımlayan, tek işlemle yenileyen ortak bir çözüm uygula.
4. **B5 ve B6:** PHP ve arayüzün aynı OpenAPI kurallarını uygulamasını ortak sözleşme örnekleriyle doğrula.
5. **Kalite kontrolleri:** PHPStan'ı temizle, TypeScript/Vue tip denetimini çalışır hale getir ve yayın kontrolüne dahil et.
