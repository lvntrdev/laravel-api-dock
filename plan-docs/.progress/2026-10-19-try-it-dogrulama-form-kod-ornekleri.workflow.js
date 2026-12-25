export const meta = {
  name: '2026-10-19-try-it-dogrulama-form-kod-ornekleri',
  description: 'Plan 2026-10-19-try-it-dogrulama-form-kod-ornekleri — 9 task / 9 agent (Depends-on promise-DAG).',
  phases: [
    { title: 'Task 1', detail: 'T1: Şema doğrulayıcı kütüphanesi' },
    { title: 'Task 2', detail: 'T2: Şemadan form bileşeni' },
    { title: 'Task 3', detail: 'T3: Kod örneği üreticileri (cURL, Laravel Http, Guzzle, Fetch)' },
    { title: 'Task 4', detail: 'T4: Pest taslağı ve gizli değer ayıklama' },
    { title: 'Task 5', detail: 'T5: Proxy’de multipart/dosya gövdesi' },
    { title: 'Task 6', detail: 'T6: Panel entegrasyonu 1: doğrulama, form, multipart' },
    { title: 'Task 7', detail: 'T7: Panel entegrasyonu 2: kod örneği sekmeleri ve Pest' },
    { title: 'Task 8', detail: 'T8: Bağımsız testler: doğrulayıcı kenar durumları ve Pest secret sınırı' },
    { title: 'Task 9', detail: 'T9: README ve CHANGELOG' }
  ],
};

// bosun plan-to-workflow tarafından üretildi — elle düzenleme yerine yeniden derle.
// Promise-DAG: her unit yalnız kendi Depends-on promise'larını bekler; seviye barrier'ı yoktur.
// Deterministik: zaman/rastgelelik çağrısı içermez (Workflow kısıtı) — çeşitlilik task numarasına göre.
// Guard 1: her agent() AÇIK model taşır (pinli) — oturum modeli MİRAS ALINMAZ ([1m]/max sızıntısı kapalı).
// Guard 5: her unit dependency sınırında token devre-kesici (hook-bağımsız fren) — tavan aşılırsa yeni fan-out durur.

// Gövde DÜZ: Workflow runtime meta'yı ayırıp geri kalanını async gövde olarak derler —
// ikinci bir 'export' anahtar kelimesi SyntaxError olur. Dönüş değeri top-level return'dür.
// CLAUDE_PARALLEL (3): ortak working tree'ye aynı anda yazan Workflow ajanlarını sınırlar.
const CLAUDE_PARALLEL = 3;
const _claudeLaneWaiters = [];
let _claudeLaneActive = 0;
const _acquireClaudeLane = () => new Promise((resolve) => {
  if (_claudeLaneActive < CLAUDE_PARALLEL) {
    _claudeLaneActive += 1;
    resolve();
    return;
  }
  _claudeLaneWaiters.push(resolve);
});
const _releaseClaudeLane = () => {
  const next = _claudeLaneWaiters.shift();
  if (next) {
    next();
    return;
  }
  _claudeLaneActive -= 1;
};

// WORKFLOW_TOKEN_CEILING — GÜVENLİK TAVANI, kalite bütçesi DEĞİL (normal koşunun üstü,
// runaway'in altı). Her unit dependency sınırında token yanması tavanı aşarsa fan-out durur —
// hook ateşlemese bile çalışan fren. Etkin sınır, kullanıcı bütçesi (budget.total, "+Nk") ile
// bu tavanın küçüğüdür; BOSUN_ALLOW_WORKFLOW_CEILING_OVERRIDE=1 bilinçli tavan opt-out'udur.
// BOSUN_WORKFLOW_TOKEN_CEILING env ile
// override (eski ad AI_KIT_WORKFLOW_TOKEN_CEILING hâlâ okunur — DEPRECATED fallback;
// runtime'da okunur → script metni env'den bağımsız, deterministik kalır).
// lib/env.mjs BURADA import EDİLEMEZ: script Workflow sandbox'ında koşar, kit
// modüllerini göremez → aynı iki-adlı öncelik satır içinde tekrarlanır.
// Pozitif OLMAYAN değer (0, negatif, NaN) tavanı KAPATMAZ — kapatmanın tek yolu
// BOSUN_ALLOW_WORKFLOW_CEILING_OVERRIDE=1. `-1` sessizce sonsuz tavan demek olurdu.
const _CEILING_ENV = Number(
  (typeof process !== 'undefined' && process.env
    && (process.env.BOSUN_WORKFLOW_TOKEN_CEILING
      || process.env.AI_KIT_WORKFLOW_TOKEN_CEILING)) || 0,
);
const WORKFLOW_TOKEN_CEILING = _CEILING_ENV > 0 ? _CEILING_ENV : 400_000;
const _CEILING_OVERRIDE = (typeof process !== 'undefined' && process.env
  && process.env.BOSUN_ALLOW_WORKFLOW_CEILING_OVERRIDE === '1') || false;

// Tavan BU workflow'un KENDİ yakımına uygulanır. `budget.spent()` turn kümülatifidir
// (ana döngü + aynı turn'deki tüm workflow'lar), o yüzden mutlak karşılaştırma uzun bir
// oturumda İLK kapıda tetikler: her unit null döner, 0 agent koşar — sahte "runaway".
// Taban script girişinde alınır; fren yalnız bu koşunun yaktığı token'ı görür.
const _BURN_BASELINE = budget.spent();

// Bağımlı task raporları: ajan ayrı bağlamdır, önceki task'ın bulduğunu GÖRMEZ.
// Kuyruk özeti prompt SONUNA eklenir (cache prefix'i bozulmasın).
const _DEP_CHARS = 700;
const _depBlock = (deps) => {
  if (!deps || !deps.length) return "";
  const lines = deps.map((d) => {
    const body = String((d && d.report) || "").trim().replace(/\s+/g, " ");
    return `Task ${d.task} (${d.agent}) — ${d.title}: ${body.slice(-_DEP_CHARS)}`;
  });
  return "\n\n── Bağımlı task'ların sonucu (bağlam — TEKRAR KEŞFETME) ──\n" + lines.join("\n");
};
// Cold verifier bağımlılıkları: yalnız task kimliği; üretici raporu KESİNLİKLE yok.
const _depBlockCold = (deps) => {
  if (!deps || !deps.length) return "";
  const lines = deps.map((d) => `Task ${d.task} (${d.agent}) — ${d.title}`);
  return "\n\n── Bağımlı task'lar (cold verification — rapor yok) ──\n" + lines.join("\n");
};

// Sabit prompt preamble (scope · ortak ağaç · değişmez sınırlar · execution floor ·
// repo kökü/haritası · retry notu kuralları) — HER agent() prompt'unda AYNI metin,
// script'te BİR KEZ. `_x` = alias'a özgü ek satır(lar), `_n` = ilerleme notu yolu.
const _PRE = (_x, _n) => `── bosun sabit preamble ──
- YALNIZ kendi task scope'un: aşağıdaki plan bölümünün dışına çıkma; başka task'ın dosyalarına dokunma; scope creep yok.
- Paralel çakışma yaratma: aynı aşamadaki diğer ajanlarla ORTAK working tree paylaşıyorsun (worktree izolasyonu yok) — yalnız kendi dosya kümene dokun.
- Değişmez sınırlar (çekirdeği GÖRMÜYORSUN — kural burada, link değil): commit'lenmiş migration DÜZENLENMEZ (yenisi eklenir); tam DB reset (migrate:fresh/refresh/reset, db:wipe) YASAK; secret verbatim tekrarlanmaz (yalnız dosya:satır ile atıf); \`git commit\`/\`push\`/\`reset --hard\`/\`clean -fd\` onaysız YASAK.
── Execution floor (binding — applies to this task) ──
1. Non-terminating / interactive foreground commands are FORBIDDEN. Every Bash command self-terminates or has a tight timeout/gtimeout wrap.
   Never run bare tinker, serve, dev, watch, tail -f, journalctl -f, or a REPL (node/python/mysql/psql without a terminating flag); use node -e, python -c, mysql -e, or tinker --execute=.
2. Do NOT background your own Bash command. Verification runs FOREGROUND and SHORT, and you read its output;
   no run_in_background plus long-poll Monitor.
3. Cross-layer / full-suite build is FORBIDDEN. Verify only your own layer with the narrow --filter of the changed surface;
   the consolidated build/test runs ONCE at the end of the plan, in the controller's own foreground call — not in this task, and not in a verifier dispatch.
4. Convergence budget: if the same command returns the same error repeatedly, STOP and report the partial state plus blocker;
   never enter an infinite retry loop.
5. Checkpoint discipline — do NOT gamble the whole task on one heroic turn. A turn that is cut off mid-stream (API stall,
   interruption) restarts from ZERO, so after each To-Do item lands: bring the tree to a coherent state and append that item
   to the progress note named in this prompt. The next attempt reads that note and continues instead of redoing your work.${_x}

Bir task list kullanırsan her item başına [<agent> <model>/<effort>] etiketi ekle.
Sonda: değişen dosyaları (mutlak yol) + doğrulama komutları ve GERÇEK çıktılarını listele. Kanıtsız "çalışıyor" deme.

Mutlak repo kökü: /Volumes/LeventT7/Projects/Paketler/api-dock
(Tüm dosya yollarını bu köke göre MUTLAK ver; çalışma dizinini varsayma.)
Plan dosyası: plan-docs/2026-10-19-try-it-dogrulama-form-kod-ornekleri.md

── Önceki deneme kontrolü (retry güvenliği) ──
İlerleme notun: ${_n}
- BAŞLAMADAN önce bu dosyaya bak. VARSA: bu task'ın bir önceki denemesi yarıda kesilmiş demektir (turn mid-stream ölür ve baştan başlatılır). Biten maddeleri TEKRARLAMA, kaldığı yerden devam et.
- Not bir İPUCUDUR, kanıt değil: her maddeyi gerçek ağaçla doğrula — \`git status --porcelain -- <kendi To-Do dosyaların>\` ve dosyayı OKU.
- \`git status\`u YALNIZ kendi To-Do dosyalarınla sınırla: ortak working tree'de başka bir ajanın uçuştaki değişikliği senin "önceki denemen" DEĞİLDİR; onu devralmak başka bir task'ın işini bozar.
- Her To-Do maddesi bitince nota tek satır ekle (\`- [x] <madde> — <dosya>\`); dizin yoksa oluştur (\`mkdir -p\`).
- Not GEÇİCİ çalışma dosyasıdır: stage ETME, commit ETME, teslim ettiğin değişiklik kümesine sayma (repo \`.gitignore\`'unda olmayabilir).
- Task tamamen bitince notu SİL — yarım kalmışlık işareti odur, biten task'ta kalırsa sonraki koşuyu yanıltır.

`;

const done = {};
let _aborted = false;

done[1] = (async () => {
  const _deps = (await Promise.all([])).filter(Boolean);
  const _userExhausted = budget.total && budget.remaining() <= 0;
  const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
  if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
    if (!_aborted) {
      // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
      // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
      log(_userExhausted
        ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
        : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
    }
    _aborted = true;
    return null;
  }
  await _acquireClaudeLane();
  try {
    const _userExhausted = budget.total && budget.remaining() <= 0;
    const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
    if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
      if (!_aborted) {
        // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
        // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
        log(_userExhausted
          ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
          : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
      }
      _aborted = true;
      return null;
    }
    phase('Task 1');
    return await agent(`${_PRE("", "/Volumes/LeventT7/Projects/Paketler/api-dock/plan-docs/.progress/2026-10-19-try-it-dogrulama-form-kod-ornekleri-task-1.md")}Task 1: Şema doğrulayıcı kütüphanesi
Agent/Model/Effort: frontend / claude-opus-5-5 / high
Effort talimatı (high): standart derinlik: recursive cascade, regresyon ve edge case'leri gözet.

── Plan bölümü (Task 1) — TAM metin; plan dosyasını ayrıca aramana gerek yok ──
### Task 1: Şema doğrulayıcı kütüphanesi
**Agent:** \`frontend\` · **Model:** \`opus-5-5\` · **Effort:** high · **Executor:** \`claude\`
**Depends-on:** —
**Scope-paths:** \`resources/js/lib/schemaValidation.ts\`, \`resources/js/__tests__/schemaValidation.spec.ts\`

> Agent/Model/Effort gerekçesi: JSON Schema semantiği (3.0 \`nullable\` ile 3.1 tip dizileri, \`readOnly\`/\`writeOnly\` yönü, union) akıl yürütme istiyor → \`main\`/high. Şerit \`claude\`, çünkü Codex executor şeridi kapalı.

#### Amaç
Bir değeri OpenAPI şemasına karşı doğrulayıp yol bazlı, makine okunur sorun listesi döndüren saf bir kütüphane. Panel (Task 6) bunu hem istek hem yanıt için kullanacak.

#### To-Do
- New \`resources/js/lib/schemaValidation.ts\`: export \`validateAgainstSchema(value, schema, document, direction: 'request' | 'response'): SchemaIssue[]\` where \`SchemaIssue = { path: string, code: string, expected?: string, actual?: string }\`. Paths use dot/bracket notation from the root (\`data.items[2].id\`, root = \`''\`). Resolve \`$ref\`/\`allOf\` through the existing \`resolveSchema\` from \`resources/js/lib/schema.ts\`; do not copy its logic.
- Types: OAS 3.1 \`type\` arrays and 3.0 \`nullable: true\`; \`integer\` requires \`Number.isInteger\`; \`number\` accepts integers. Issue \`code: 'type'\` with \`expected\` and \`actual\` (\`string\`, \`integer\`, \`number\`, \`boolean\`, \`null\`, \`array\`, \`object\`).
- Objects: \`required\` (skip \`readOnly\` properties when \`direction === 'request'\`, skip \`writeOnly\` properties when \`direction === 'response'\`; \`code: 'required'\`), \`properties\`, \`additionalProperties: false\` (\`code: 'additional'\`) or schema form.
- Scalars and arrays: \`enum\`, \`const\`, \`minimum\`/\`maximum\`, both \`exclusiveMinimum\`/\`exclusiveMaximum\` forms (3.0 boolean, 3.1 number), \`multipleOf\`, \`minLength\`/\`maxLength\` counted in code points, \`pattern\` (an invalid regex is skipped inside try/catch), \`minItems\`/\`maxItems\`/\`uniqueItems\`, \`items\`. Light \`format\` checks only for \`date-time\`, \`date\`, \`email\`, \`uuid\`, \`uri\`; any other format passes.
- \`oneOf\`/\`anyOf\`: treated as "at least one branch validates with zero issues"; when none does, emit ONE issue \`code: 'variant'\` at that path, not the branch issues.
- Guards: recursion depth cap 64 (deeper values pass), stop collecting at \`MAX_ISSUES = 50\`. A missing/unresolvable schema returns \`[]\`.
- Same file: export \`responseSchemaFor(document, operation, status: number)\` that picks the response by exact code, then \`NXX\` (e.g. \`2XX\`), then \`default\`, and returns the schema of \`application/json\` or the first \`+json\` media type, else \`null\`.
- New \`resources/js/__tests__/schemaValidation.spec.ts\`: one case per keyword above (pass and fail), a \`$ref\` + \`allOf\` schema, \`nullable\` vs \`type: ['string','null']\`, \`readOnly\` required skipped on request only, the \`variant\` collapse, a self-referencing schema terminating, and \`responseSchemaFor\` exact/\`2XX\`/\`default\`/no-JSON.
#### Expected Output
- \`schemaValidation.ts\` with the two exports; spec green.
#### Verification
- \`npx vitest run resources/js/__tests__/schemaValidation.spec.ts\`
#### Risk Notes
- Desteklenmeyen anahtar kelimeler geçer sayılır; bu bilinçli (yanlış alarm, kaçırmaktan daha zararlı: kullanıcı paneli kapatır). README'de kapsanan liste yazılır (Task 9).
- \`pattern\` değerleri ECMAScript regex olarak çalıştırılır; PCRE'ye özgü bir desen derlenemezse atlanır.

── Plan bölümü sonu ──` + _depBlock(_deps), { agentType: 'bosun:frontend-engineer', model: 'opus', effort: 'high', label: "Task 1: Şema doğrulayıcı kütüphanesi · frontend opus/high", phase: 'Task 1' })
      .then((report) => ({ task: 1, title: "Şema doğrulayıcı kütüphanesi", agent: "frontend", report }));
  } finally {
    _releaseClaudeLane();
  }
})();

done[2] = (async () => {
  const _deps = (await Promise.all([])).filter(Boolean);
  const _userExhausted = budget.total && budget.remaining() <= 0;
  const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
  if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
    if (!_aborted) {
      // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
      // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
      log(_userExhausted
        ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
        : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
    }
    _aborted = true;
    return null;
  }
  await _acquireClaudeLane();
  try {
    const _userExhausted = budget.total && budget.remaining() <= 0;
    const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
    if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
      if (!_aborted) {
        // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
        // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
        log(_userExhausted
          ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
          : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
      }
      _aborted = true;
      return null;
    }
    phase('Task 2');
    return await agent(`${_PRE("", "/Volumes/LeventT7/Projects/Paketler/api-dock/plan-docs/.progress/2026-10-19-try-it-dogrulama-form-kod-ornekleri-task-2.md")}Task 2: Şemadan form bileşeni
Agent/Model/Effort: frontend / claude-opus-5-5 / high
Effort talimatı (high): standart derinlik: recursive cascade, regresyon ve edge case'leri gözet.

── Plan bölümü (Task 2) — TAM metin; plan dosyasını ayrıca aramana gerek yok ──
### Task 2: Şemadan form bileşeni
**Agent:** \`frontend\` · **Model:** \`opus-5-5\` · **Effort:** high · **Executor:** \`claude\`
**Depends-on:** —
**Scope-paths:** \`resources/js/components/SchemaForm.vue\`, \`resources/js/lib/schemaForm.ts\`, \`resources/js/__tests__/SchemaForm.spec.ts\`, \`resources/js/lib/i18n.ts\`, \`resources/js/style.css\`

> Agent/Model/Effort gerekçesi: Özyinelemeli bileşen, iki yönlü değer akışı ve bilinmeyen anahtarların korunması → \`main\`/high. Şerit \`claude\`, çünkü Codex executor şeridi kapalı.

#### Amaç
İstek gövdesi şemasından düzenlenebilir bir form üretmek. Form JSON metninin yerine geçmez; aynı değeri başka bir görünümle düzenler.

#### To-Do
- New \`resources/js/lib/schemaForm.ts\`: export \`fieldKind(schema, document)\` returning one of \`select\` (has \`enum\`), \`checkbox\` (boolean), \`number\`, \`integer\`, \`date\` (\`format: date\`), \`password\` (\`format: password\` or \`writeOnly\`), \`text\`, \`object\`, \`array\`, \`file\` (\`format: binary\`, or \`contentMediaType\` present), \`json\` (union, unresolvable or anything else). Export \`isFileSchema(schema, document)\` (true for a file schema and for an array whose \`items\` is a file schema).
- New \`resources/js/components/SchemaForm.vue\` (recursive, \`<script setup lang="ts">\`): props \`schema\`, \`document\`, \`modelValue: unknown\`, \`files?: Record<string, File[]>\`, \`depth?: number\`; emits \`update:modelValue\` and \`update:files\`. Renders one native control per \`fieldKind\`, a \`<fieldset>\` with \`<legend>\` for objects, add/remove rows for arrays. Required properties carry the \`required\` attribute and a visible marker. Every control has a \`<label for>\`.
- File controls: \`<input type="file">\` (\`multiple\` for file arrays) only at the top level of the body object. They emit \`update:files\` keyed by property name and never write into \`modelValue\`.
- A \`json\` field is a single-line input holding \`JSON.stringify\` of the value; it writes back only when the text parses, otherwise it shows an inline error and keeps the last valid value.
- Unknown keys present in \`modelValue\` but absent from \`properties\` are preserved untouched in every emitted value. Depth cap 5: deeper objects render as a \`json\` field. Emitted values are new objects, never mutated props.
- \`resources/js/lib/i18n.ts\`: add tr/en keys under \`form.*\` (add row, remove row, invalid JSON, required marker, choose file, empty option). \`resources/js/style.css\`: form layout using the existing CSS variables, no new colours.
- New \`resources/js/__tests__/SchemaForm.spec.ts\`: \`fieldKind\` table; mounting with an enum, boolean, nested object, array of objects and binary property; editing each emits the expected value; an unknown key survives an edit; a file selection emits \`update:files\` only; invalid text in a \`json\` field does not emit.
#### Expected Output
- \`SchemaForm.vue\` + \`schemaForm.ts\`, new i18n keys and styles; spec green.
#### Verification
- \`npx vitest run resources/js/__tests__/SchemaForm.spec.ts\`
#### Risk Notes
- Formun ürettiği JSON iki boşluk girintili yazılır; kullanıcının elle yaptığı biçim düzeni Form görünümünde düzenleme yapılınca kaybolur. Kabul edildi; JSON görünümünde düzenleme biçimi korur.

── Plan bölümü sonu ──` + _depBlock(_deps), { agentType: 'bosun:frontend-engineer', model: 'opus', effort: 'high', label: "Task 2: Şemadan form bileşeni · frontend opus/high", phase: 'Task 2' })
      .then((report) => ({ task: 2, title: "Şemadan form bileşeni", agent: "frontend", report }));
  } finally {
    _releaseClaudeLane();
  }
})();

done[3] = (async () => {
  const _deps = (await Promise.all([])).filter(Boolean);
  const _userExhausted = budget.total && budget.remaining() <= 0;
  const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
  if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
    if (!_aborted) {
      // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
      // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
      log(_userExhausted
        ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
        : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
    }
    _aborted = true;
    return null;
  }
  await _acquireClaudeLane();
  try {
    const _userExhausted = budget.total && budget.remaining() <= 0;
    const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
    if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
      if (!_aborted) {
        // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
        // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
        log(_userExhausted
          ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
          : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
      }
      _aborted = true;
      return null;
    }
    phase('Task 3');
    return await agent(`${_PRE("", "/Volumes/LeventT7/Projects/Paketler/api-dock/plan-docs/.progress/2026-10-19-try-it-dogrulama-form-kod-ornekleri-task-3.md")}Task 3: Kod örneği üreticileri (cURL, Laravel Http, Guzzle, Fetch)
Agent/Model/Effort: frontend / claude-sonnet-5-5 / high
Effort talimatı (high): standart derinlik: recursive cascade, regresyon ve edge case'leri gözet.

── Plan bölümü (Task 3) — TAM metin; plan dosyasını ayrıca aramana gerek yok ──
### Task 3: Kod örneği üreticileri (cURL, Laravel Http, Guzzle, Fetch)
**Agent:** \`frontend\` · **Model:** \`sonnet-5-5\` · **Effort:** high · **Executor:** \`claude\`
**Depends-on:** —
**Scope-paths:** \`resources/js/lib/codeSamples.ts\`, \`resources/js/lib/tryIt.ts\`, \`resources/js/__tests__/codeSamples.spec.ts\`, \`resources/js/components/TryItPanel.vue\`

> Agent/Model/Effort gerekçesi: Mevcut \`buildCurlSample\` kalıbını izleyen saf string üreticiler; davranış kuralı net, \`base\`/high yeterli. Şerit \`claude\`, çünkü Codex executor şeridi kapalı.

#### Amaç
Aynı istek durumundan dört dilde kopyalanabilir örnek üretmek; cURL'ün bugünkü çıktısı bit bit aynı kalacak.

#### To-Do
- New \`resources/js/lib/codeSamples.ts\`: move \`buildCurlSample\`, \`CurlState\` and their private helpers (\`joinUrl\`, \`appendQuery\`, \`shellQuote\`, \`hasHeader\`) out of \`resources/js/lib/tryIt.ts\` unchanged; rename the state type to \`SampleState\` with \`CurlState\` kept as an alias. Update the import in \`resources/js/components/TryItPanel.vue\`. No other behaviour change in \`tryIt.ts\`.
- Extend \`SampleState\` with optional \`bodyType?: 'json' | 'multipart'\`, \`formFields?: unknown\` (the parsed multipart text fields) and \`files?: { name: string, filename: string }[]\`. When \`bodyType === 'multipart'\`, cURL emits one \`--form 'name=value'\` per flattened field and \`--form 'name=@filename'\` per file, and no JSON Content-Type header.
- Export \`flattenFormFields(value: unknown): [string, string][]\`: bracket notation for nested objects/arrays (\`tags[0]\`, \`meta[color]\`), booleans as \`'1'\`/\`'0'\`, \`null\` skipped, numbers via \`String()\`. Export \`phpLiteral(value: unknown, indent?: number): string\`: PHP short-array syntax, strings single-quoted with \`\\\` and \`'\` escaped, \`null\`/\`true\`/\`false\` as keywords.
- \`buildLaravelSample(state)\`: \`Http::withHeaders([...])->{method}('url', [...])\` for JSON object bodies, \`->withBody('raw', 'type')->send('METHOD', 'url')\` for any other body, \`->asMultipart()->attach('name', file_get_contents('filename'), 'filename')\` per file for multipart. The profile credential uses the same masked hint cURL uses (\`withToken('<hint>')\` for bearer, \`withBasicAuth\` for basic, a header otherwise).
- \`buildGuzzleSample(state)\`: \`(new \\GuzzleHttp\\Client())->request('METHOD', 'url', ['headers' => [...], 'json' => [...]])\`; \`'body'\` for non-JSON bodies; \`'multipart' => [['name' => ..., 'contents' => ...], ...]\` with \`fopen('filename', 'r')\` for files.
- \`buildFetchSample(state)\`: \`await fetch(url, { method, headers, body: JSON.stringify(...) })\`; for multipart a \`FormData\` built with \`append\` per field and a file placeholder comment, with NO Content-Type header (the browser sets the boundary).
- New \`resources/js/__tests__/codeSamples.spec.ts\`: GET with query, POST JSON, raw text body, multipart with a file, each profile scheme, quote/backslash escaping in \`phpLiteral\` and \`shellQuote\`, \`flattenFormFields\` nesting. The existing panel and server-selection curl assertions must pass unchanged.
#### Expected Output
- \`codeSamples.ts\` with five builders and two helpers; \`tryIt.ts\` no longer contains curl code; specs green.
#### Verification
- \`npx vitest run codeSamples TryItPanel tryItServers\`
#### Risk Notes
- Taşıma sırasında cURL çıktısında tek karakter fark bile mevcut testleri kırar; testler değiştirilmeden geçmeli.

── Plan bölümü sonu ──` + _depBlock(_deps), { agentType: 'bosun:frontend-engineer', model: 'sonnet', effort: 'high', label: "Task 3: Kod örneği üreticileri (cURL, Laravel Http, Guzzle, Fetch) · frontend sonnet/high", phase: 'Task 3' })
      .then((report) => ({ task: 3, title: "Kod örneği üreticileri (cURL, Laravel Http, Guzzle, Fetch)", agent: "frontend", report }));
  } finally {
    _releaseClaudeLane();
  }
})();

done[5] = (async () => {
  const _deps = (await Promise.all([])).filter(Boolean);
  const _userExhausted = budget.total && budget.remaining() <= 0;
  const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
  if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
    if (!_aborted) {
      // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
      // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
      log(_userExhausted
        ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
        : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
    }
    _aborted = true;
    return null;
  }
  await _acquireClaudeLane();
  try {
    const _userExhausted = budget.total && budget.remaining() <= 0;
    const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
    if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
      if (!_aborted) {
        // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
        // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
        log(_userExhausted
          ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
          : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
      }
      _aborted = true;
      return null;
    }
    phase('Task 5');
    return await agent(`${_PRE("", "/Volumes/LeventT7/Projects/Paketler/api-dock/plan-docs/.progress/2026-10-19-try-it-dogrulama-form-kod-ornekleri-task-5.md")}Task 5: Proxy'de multipart/dosya gövdesi
Agent/Model/Effort: backend / claude-opus-5-5 / high
Effort talimatı (high): standart derinlik: recursive cascade, regresyon ve edge case'leri gözet.

── Plan bölümü (Task 5) — TAM metin; plan dosyasını ayrıca aramana gerek yok ──
### Task 5: Proxy'de multipart/dosya gövdesi
**Agent:** \`backend\` · **Model:** \`opus-5-5\` · **Effort:** high · **Executor:** \`claude\`
**Depends-on:** —
**Scope-paths:** \`src/Http/Controllers/ProxyController.php\`, \`tests/Feature/ProxyControllerTest.php\`, \`tests/Feature/ProxySecurityTest.php\`

> Agent/Model/Effort gerekçesi: Dışarıya istek atan proxy'de yeni gövde biçimi; header injection ve boyut sınırı gibi güven sınırı kontrolleri → \`main\`/high. Mevcut giriş aynı yoldan geçtiği için kırmızı çizgi değil; şerit \`claude\`, çünkü Codex executor şeridi kapalı.

#### Amaç
Panelin JSON içinde gönderdiği alan ve base64 dosyalardan hedefe gerçek bir \`multipart/form-data\` gövdesi kurmak; mevcut JSON yolu hiç değişmeden.

#### To-Do
- \`src/Http/Controllers/ProxyController.php\` validation: optional \`body_type\` in \`json,multipart\` (default \`json\`); \`form_fields\` array (max 200) of \`{name: string max 255, value: string max 65535}\`; \`form_files\` array (max 10) of \`{name: string max 255, filename: string max 255, content_type: string max 255, data: string}\`.
- Reject (422) any \`name\` or \`filename\` containing CR, LF, \`"\` or NUL; reject a \`content_type\` that does not match \`^[\\w.+-]+/[\\w.+-]+$\`; decode \`data\` with \`base64_decode($data, true)\` and reject \`false\`.
- When \`body_type === 'multipart'\` and the method is not GET/HEAD: build the body with \`GuzzleHttp\\Psr7\\MultipartStream\` (fields first, then files with their \`filename\` and \`Content-Type\`), cast it to string, and send it with content type \`multipart/form-data; boundary=<stream boundary>\`. Remove any client-supplied \`Content-Type\` header from \`headers\` before sending. \`body\` is ignored in this mode.
- Apply the existing \`max_request_bytes\` cap to the BUILT multipart string (same error response the JSON path returns today). Skip decoding entirely for GET/HEAD or \`body_type === 'json'\`.
- Tests in \`tests/Feature/ProxyControllerTest.php\`: a field + a file arrive at the target as multipart (\`Http::assertSent\` checks \`isMultipart\`/body contains the field, filename and decoded bytes, and the boundary header); client \`Content-Type\` is replaced; JSON path unchanged when \`body_type\` is absent.
- Tests in \`tests/Feature/ProxySecurityTest.php\`: CRLF/quote in \`name\` and \`filename\` → 422 and nothing sent; invalid base64 → 422; built body over \`max_request_bytes\` → rejected and nothing sent; 11 files → 422.
#### Expected Output
- Multipart support in \`ProxyController\` behind \`body_type\`; new tests green; existing proxy tests unchanged and green.
#### Verification
- \`vendor/bin/pest tests/Feature/ProxyControllerTest.php tests/Feature/ProxySecurityTest.php\`
#### Risk Notes
- Base64 ~%33 büyütür; varsayılan 256 KB sınırla ~190 KB dosya gönderilebilir. Sınır yapılandırılabilir, README'de anlatılır (Task 9).
- Guzzle 7 altındaki eski psr7 v2 sürümleri Content-Disposition parametrelerini kaçışlamıyor olabilir; CR/LF/\`"\` reddi bu yüzden sürümden bağımsız açık doğrulama olarak yapılıyor.

── Plan bölümü sonu ──` + _depBlock(_deps), { agentType: 'bosun:backend-engineer', model: 'opus', effort: 'high', label: "Task 5: Proxy'de multipart/dosya gövdesi · backend opus/high", phase: 'Task 5' })
      .then((report) => ({ task: 5, title: "Proxy'de multipart/dosya gövdesi", agent: "backend", report }));
  } finally {
    _releaseClaudeLane();
  }
})();

done[4] = (async () => {
  const _deps = (await Promise.all([done[3]])).filter(Boolean);
  const _userExhausted = budget.total && budget.remaining() <= 0;
  const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
  if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
    if (!_aborted) {
      // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
      // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
      log(_userExhausted
        ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
        : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
    }
    _aborted = true;
    return null;
  }
  await _acquireClaudeLane();
  try {
    const _userExhausted = budget.total && budget.remaining() <= 0;
    const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
    if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
      if (!_aborted) {
        // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
        // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
        log(_userExhausted
          ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
          : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
      }
      _aborted = true;
      return null;
    }
    phase('Task 4');
    return await agent(`${_PRE("", "/Volumes/LeventT7/Projects/Paketler/api-dock/plan-docs/.progress/2026-10-19-try-it-dogrulama-form-kod-ornekleri-task-4.md")}Task 4: Pest taslağı ve gizli değer ayıklama
Agent/Model/Effort: security / claude-opus-5-5 / xhigh
Effort talimatı (xhigh): kırmızı çizgi derinliği (auth/permission/tenant/queue/payment sınıfı): regresyon, yetki/tenant sızıntısı ve edge case'lere özellikle dikkat et.

── Plan bölümü (Task 4) — TAM metin; plan dosyasını ayrıca aramana gerek yok ──
### Task 4: Pest taslağı ve gizli değer ayıklama
**Agent:** \`security\` · **Model:** \`opus-5-5\` · **Effort:** xhigh · **Executor:** \`claude\`
**Depends-on:** Task 3
**Scope-paths:** \`resources/js/lib/pestDraft.ts\`, \`resources/js/__tests__/pestDraft.spec.ts\`, \`resources/js/lib/tryItSession.ts\`

> Agent/Model/Effort gerekçesi: Üretilen dosya repoya girmek için kopyalanıyor; credential, header ve gövde secret'larının hiçbirinin sızmaması gereken secret sınırı (çekirdek §2 secret) → \`security\`/\`main\`/xhigh. Kırmızı çizgi olduğu için şerit \`claude\`. Task 3'ün \`phpLiteral\` ve \`flattenFormFields\` yardımcılarını kullanıyor.

#### Amaç
Gönderilmiş istek ve gelen yanıttan, host uygulamanın kendi test paketine konabilecek bir Pest testi taslağı üretmek; hiçbir gerçek credential, token veya secret içermemesi garanti.

#### To-Do
- New \`resources/js/lib/pestDraft.ts\`: export \`buildPestDraft(input)\` where \`input\` is the send-time snapshot \`{ method, path (app-relative, path params substituted), query, headers, body, bodyType, formFields, files, profile, parameters, securitySchemes, schemaSecretNames, response: { status, body } }\`. Output: \`it('<METHOD> <path> returns <status>', function () { ... });\` using \`phpLiteral\` from \`resources/js/lib/codeSamples.ts\`.
- Credentials: the profile becomes a placeholder per scheme — \`->withToken('<token>')\`, \`->withBasicAuth('<username>', '<password>')\`, or \`->withHeader('<credential_header>', '<credential>')\`. The profile's \`credential_hint\` is NEVER emitted, masked or not.
- Header parameters keep their value only for an allowlist (\`Accept\`, \`Accept-Language\`, \`Content-Type\`, \`X-Requested-With\`, compared case-insensitively); every other header value becomes \`'<redacted>'\`. Path/query values for which \`isSecretParameter\` is true become \`'<redacted>'\`; export \`isSecretParameter\` from \`resources/js/lib/tryItSession.ts\` (no behaviour change there).
- Body: run it through the existing \`blankSecrets(body, schemaSecretNames)\` from \`tryItToken.ts\`. When it returns \`''\` for a non-empty body, omit the payload and emit \`// TODO: request body omitted — it could not be checked for credentials.\` Multipart files become \`UploadedFile::fake()->create('<filename>', 1)\` with \`use Illuminate\\Http\\UploadedFile;\` in the header comment.
- Request call: \`getJson\`/\`postJson\`/\`putJson\`/\`patchJson\`/\`deleteJson\`, else \`->json('METHOD', ...)\`. Assertions: \`->assertStatus(<status>)\` plus \`->assertJsonStructure([...])\` built from response KEYS only (depth 4, \`'*'\` for arrays of objects, scalars contribute their key); no response value ever appears. A non-JSON or empty response gets only \`assertStatus\`.
- New \`resources/js/__tests__/pestDraft.spec.ts\`: a bearer profile with a real-looking credential and hint, an \`Authorization\`/\`X-Api-Key\` header param, a secret query param, a body with \`password\` and a schema-marked \`passphrase\`, a response with \`access_token\` — assert none of the secret strings appears anywhere in the output; allowlisted headers survive; unparseable body with \`password\` yields the TODO line; method mapping table; multipart fake file.
#### Expected Output
- \`pestDraft.ts\` exporting \`buildPestDraft\`; \`isSecretParameter\` exported; spec green.
#### Verification
- \`npx vitest run resources/js/__tests__/pestDraft.spec.ts resources/js/__tests__/tryItSession.spec.ts\`
#### Risk Notes
- Ad tabanlı secret tespiti (mevcut \`isSecretKey\`) beklenmeyen bir alan adındaki secret'ı kaçırabilir; header tarafı bu yüzden allowlist ile fail-closed. Gövdede kalan risk README'de "taslağı commit'lemeden önce gözden geçirin" notuyla belirtilir.

── Plan bölümü sonu ──` + _depBlock(_deps), { agentType: 'bosun:security-auditor', model: 'opus', effort: 'xhigh', label: "Task 4: Pest taslağı ve gizli değer ayıklama · security opus/xhigh", phase: 'Task 4' })
      .then((report) => ({ task: 4, title: "Pest taslağı ve gizli değer ayıklama", agent: "security", report }));
  } finally {
    _releaseClaudeLane();
  }
})();

done[6] = (async () => {
  const _deps = (await Promise.all([done[1], done[2], done[3], done[5]])).filter(Boolean);
  const _userExhausted = budget.total && budget.remaining() <= 0;
  const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
  if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
    if (!_aborted) {
      // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
      // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
      log(_userExhausted
        ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
        : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
    }
    _aborted = true;
    return null;
  }
  await _acquireClaudeLane();
  try {
    const _userExhausted = budget.total && budget.remaining() <= 0;
    const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
    if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
      if (!_aborted) {
        // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
        // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
        log(_userExhausted
          ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
          : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
      }
      _aborted = true;
      return null;
    }
    phase('Task 6');
    return await agent(`${_PRE("", "/Volumes/LeventT7/Projects/Paketler/api-dock/plan-docs/.progress/2026-10-19-try-it-dogrulama-form-kod-ornekleri-task-6.md")}Task 6: Panel entegrasyonu 1: doğrulama, form, multipart
Agent/Model/Effort: frontend / claude-opus-5-5 / high
Effort talimatı (high): standart derinlik: recursive cascade, regresyon ve edge case'leri gözet.

── Plan bölümü (Task 6) — TAM metin; plan dosyasını ayrıca aramana gerek yok ──
### Task 6: Panel entegrasyonu 1: doğrulama, form, multipart
**Agent:** \`frontend\` · **Model:** \`opus-5-5\` · **Effort:** high · **Executor:** \`claude\`
**Depends-on:** Task 1, Task 2, Task 3, Task 5
**Scope-paths:** \`resources/js/components/TryItPanel.vue\`, \`resources/js/lib/i18n.ts\`, \`resources/js/style.css\`, \`resources/js/__tests__/TryItPanel.spec.ts\`

> Agent/Model/Effort gerekçesi: 758 satırlık panelde taslak, secret ve gönderim akışına dokunmadan üç yeni yeteneği bağlamak reaktif durum akışını iyi okumayı istiyor → \`main\`/high. Şerit \`claude\`, çünkü Codex executor şeridi kapalı.

#### Amaç
Task 1, 2, 3 ve 5'in parçalarını panele bağlamak: Form/JSON görünümü, multipart gönderim, gönderim öncesi ve yanıt sonrası doğrulama listesi.

#### To-Do
- \`resources/js/components/TryItPanel.vue\`: compute \`bodyKind\` from the operation's request body media types — \`application/json\` → \`json\`, else \`multipart/form-data\` → \`multipart\`, else \`raw\` (today's text editor only). For \`json\`/\`multipart\` add a Form/JSON toggle backed by a module-level \`bodyView\` ref (default \`json\`). Form view renders \`SchemaForm\` bound to the parsed \`bodyText\` value and writes back \`JSON.stringify(value, null, 2)\`; when \`bodyText\` does not parse, the Form view is disabled with the existing invalid-JSON message.
- Multipart: files live in a component-local \`ref<Record<string, File[]>>\` only (never in \`bodyText\`, the draft or web storage). \`sendRequest()\` sends \`body_type: 'multipart'\`, \`form_fields\` from \`flattenFormFields(parsed body minus file properties)\` and \`form_files\` with base64 data read via \`FileReader\`/\`arrayBuffer\`. JSON operations send exactly today's payload.
- Request issues: before sending (live, computed) list missing required path/query/header parameters and \`validateAgainstSchema(parsed body, body schema, document, 'request')\` issues; for multipart, exclude file properties from the schema check and report missing required files separately. Shown as a non-blocking list above the send button; only invalid JSON keeps blocking as today.
- Response issues: after a response, run \`responseSchemaFor(document, operation, status)\` and validate the FULL parsed response body (not the 20 000-char display copy) with \`direction: 'response'\`. Show the issue list in the response modal; show a note when the status has no JSON schema; skip with a note when the body is binary, not JSON or was truncated by the proxy.
- \`resources/js/lib/i18n.ts\`: tr/en keys under \`validation.*\` that turn each issue \`code\` of a \`SchemaIssue\` into a sentence (\`data.id: integer bekleniyordu, string geldi\` / \`data.id: expected integer, got string\`), plus the toggle, file and note texts. \`resources/js/style.css\`: issue list and toggle styles with the existing variables.
- \`resources/js/__tests__/TryItPanel.spec.ts\`: toggle switches views and Form edits update the JSON editor; a missing required field shows an issue but send stays enabled; a multipart operation sends \`body_type\`, \`form_fields\` and base64 \`form_files\` (fetch stub inspects the payload); a response with \`id: "1"\` against an integer schema shows the type issue; a JSON operation's payload is byte-identical to today's; files never reach \`sessionStorage\`.
#### Expected Output
- Panel with Form/JSON toggle, multipart sending and both issue lists; all existing panel tests still green.
#### Verification
- \`npx vitest run TryItPanel\`
- Screenshot check: run the \`ui-smoke\` skill (Playwright, session-launched browser) on the symlinked host app's docs page with a JSON and a multipart operation open, Form view on, and an issue list visible. If no host app is reachable, report "UI screenshot not run" instead.
#### Risk Notes
- Yanıt doğrulaması tam gövdeyi bir kez daha \`JSON.parse\` eder; proxy zaten \`max_response_bytes\` ile sınırladığı için maliyet sınırlı.
- \`FileReader\` ile base64 kodlama büyük dosyada UI'yı kısa süre bekletebilir; boyut sınırı proxy'de olduğu için kabul edildi.

── Plan bölümü sonu ──` + _depBlock(_deps), { agentType: 'bosun:frontend-engineer', model: 'opus', effort: 'high', label: "Task 6: Panel entegrasyonu 1: doğrulama, form, multipart · frontend opus/high", phase: 'Task 6' })
      .then((report) => ({ task: 6, title: "Panel entegrasyonu 1: doğrulama, form, multipart", agent: "frontend", report }));
  } finally {
    _releaseClaudeLane();
  }
})();

done[7] = (async () => {
  const _deps = (await Promise.all([done[4], done[6]])).filter(Boolean);
  const _userExhausted = budget.total && budget.remaining() <= 0;
  const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
  if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
    if (!_aborted) {
      // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
      // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
      log(_userExhausted
        ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
        : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
    }
    _aborted = true;
    return null;
  }
  await _acquireClaudeLane();
  try {
    const _userExhausted = budget.total && budget.remaining() <= 0;
    const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
    if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
      if (!_aborted) {
        // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
        // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
        log(_userExhausted
          ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
          : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
      }
      _aborted = true;
      return null;
    }
    phase('Task 7');
    return await agent(`${_PRE("", "/Volumes/LeventT7/Projects/Paketler/api-dock/plan-docs/.progress/2026-10-19-try-it-dogrulama-form-kod-ornekleri-task-7.md")}Task 7: Panel entegrasyonu 2: kod örneği sekmeleri ve Pest
Agent/Model/Effort: frontend / claude-opus-5-5 / high
Effort talimatı (high): standart derinlik: recursive cascade, regresyon ve edge case'leri gözet.

── Plan bölümü (Task 7) — TAM metin; plan dosyasını ayrıca aramana gerek yok ──
### Task 7: Panel entegrasyonu 2: kod örneği sekmeleri ve Pest
**Agent:** \`frontend\` · **Model:** \`opus-5-5\` · **Effort:** high · **Executor:** \`claude\`
**Depends-on:** Task 4, Task 6
**Scope-paths:** \`resources/js/components/TryItPanel.vue\`, \`resources/js/lib/i18n.ts\`, \`resources/js/style.css\`, \`resources/js/__tests__/TryItPanel.spec.ts\`
**Merge-ack:** Task 6 alone already carries 6 To-Do bullets over 4 files in a 758-line component; adding the sample tabs and the send-time Pest snapshot would push one turn past the task-size ceiling.

> Agent/Model/Effort gerekçesi: Gönderim anı snapshot'ı ve sekmeler Task 6'nın yeni durumuna bağlanıyor; aynı bileşen, aynı akış → \`main\`/high. Şerit \`claude\`, çünkü Codex executor şeridi kapalı.

#### Amaç
cURL bloğunu dil sekmeli bir örnek alanına çevirmek ve son gönderilen istekten Pest taslağını göstermek.

#### To-Do
- \`resources/js/components/TryItPanel.vue\`: replace the single curl block with a tab strip \`cURL · Laravel · Guzzle · Fetch · Pest\` backed by a module-level \`sampleLanguage\` ref (default \`curl\`). The copy button copies the active tab. The \`<pre>\` keeps \`data-testid="curl-sample"\` while cURL is active, and each tab gets \`data-testid="sample-<lang>"\`, so existing tests stay valid.
- The four live samples are computed from the current inputs (same inputs \`curlSample\` uses today, plus \`bodyType\`, parsed form fields and selected file names). The existing credential note stays under all four.
- Capture a \`sentSample\` snapshot in \`sendRequest()\` at send time (same moment as \`sentTarget\`) holding exactly the \`buildPestDraft\` input minus the response; fill \`response\` when it arrives. The Pest tab renders \`buildPestDraft(sentSample)\`; before the first send it shows a hint text instead. Changing the operation clears the snapshot.
- \`resources/js/lib/i18n.ts\`: tr/en keys for tab labels, the Pest hint and a "review before committing" note under the Pest tab. \`resources/js/style.css\`: tab strip styles reusing the existing tab look in \`OperationDetail.vue\`.
- \`resources/js/__tests__/TryItPanel.spec.ts\`: each tab renders its builder's output; copy copies the active tab; Pest tab shows the hint before send and a draft after send; the draft contains no profile hint and no secret body value from the sent request; editing the inputs after send does not change the Pest draft.
#### Expected Output
- Sample tabs with five languages; Pest draft bound to the sent request; panel tests green.
#### Verification
- \`npx vitest run TryItPanel tryItServers\`
- Screenshot check: run the \`ui-smoke\` skill (Playwright, session-launched browser) on the symlinked host app with the Laravel and Pest tabs open after one send. If no host app is reachable, report "UI screenshot not run" instead.
#### Risk Notes
- Pest snapshot'ı gönderim anındaki değerleri tutar; yanıt modalı açıkken girdi değişirse taslak eski isteği gösterir. Bu kasıtlı, çünkü taslak gerçekten gönderilmiş isteği temsil etmeli.

── Plan bölümü sonu ──` + _depBlock(_deps), { agentType: 'bosun:frontend-engineer', model: 'opus', effort: 'high', label: "Task 7: Panel entegrasyonu 2: kod örneği sekmeleri ve Pest · frontend opus/high", phase: 'Task 7' })
      .then((report) => ({ task: 7, title: "Panel entegrasyonu 2: kod örneği sekmeleri ve Pest", agent: "frontend", report }));
  } finally {
    _releaseClaudeLane();
  }
})();

done[8] = (async () => {
  const _deps = (await Promise.all([done[1], done[4]])).filter(Boolean);
  const _userExhausted = budget.total && budget.remaining() <= 0;
  const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
  if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
    if (!_aborted) {
      // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
      // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
      log(_userExhausted
        ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
        : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
    }
    _aborted = true;
    return null;
  }
  await _acquireClaudeLane();
  try {
    const _userExhausted = budget.total && budget.remaining() <= 0;
    const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
    if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
      if (!_aborted) {
        // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
        // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
        log(_userExhausted
          ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
          : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
      }
      _aborted = true;
      return null;
    }
    phase('Task 8');
    return await agent(`${_PRE("", "/Volumes/LeventT7/Projects/Paketler/api-dock/plan-docs/.progress/2026-10-19-try-it-dogrulama-form-kod-ornekleri-task-8.md")}Task 8: Bağımsız testler: doğrulayıcı kenar durumları ve Pest secret sınırı
Agent/Model/Effort: frontend / claude-sonnet-5-5 / high
Effort talimatı (high): standart derinlik: recursive cascade, regresyon ve edge case'leri gözet.

── Plan bölümü (Task 8) — TAM metin; plan dosyasını ayrıca aramana gerek yok ──
### Task 8: Bağımsız testler: doğrulayıcı kenar durumları ve Pest secret sınırı
**Agent:** \`frontend\` · **Model:** \`sonnet-5-5\` · **Effort:** high · **Executor:** \`claude\`
**Depends-on:** Task 1, Task 4
**Scope-paths:** \`resources/js/__tests__/schemaValidationEdge.spec.ts\`, \`resources/js/__tests__/pestDraftSecrets.spec.ts\`

> Agent/Model/Effort gerekçesi: Testler uygulamayı yazanın dışında, JSON Schema semantiğinden ve secret garantisinden türetilen bağımsız göz; mekanik ama kapsamlı → \`base\`/high. Şerit \`claude\`, çünkü Codex executor şeridi kapalı.

#### Amaç
Task 1 ve Task 4'ün garantilerini, uygulamayı okumadan spesifikasyondan türetilen testlerle sabitlemek.

#### To-Do
- New \`resources/js/__tests__/schemaValidationEdge.spec.ts\`, derived from JSON Schema / OAS semantics, not from the implementation: \`1.0\` is a valid \`integer\`; \`exclusiveMinimum: true\` (3.0) vs \`exclusiveMinimum: 5\` (3.1); emoji counted as one character for \`maxLength\`; \`uniqueItems\` with deep-equal objects; \`nullable: true\` together with \`enum\` lacking \`null\`; \`additionalProperties\` schema applied only to undeclared keys; a 100-level nested value hitting the depth cap without throwing; more than 50 issues capped at 50.
- New \`resources/js/__tests__/pestDraftSecrets.spec.ts\`: a property-style loop over every name in the secret list plus header/query/body/response positions, asserting the planted secret value never appears in \`buildPestDraft\` output; a basic-auth profile; a header-scheme profile with a custom header name; a body nested 6 levels with a credential at the bottom; an unparseable body containing \`password\`.
- Do NOT modify production code. A failing test is reported with the spec reference it encodes; the fix goes back to the owning task.
#### Expected Output
- Two new spec files; any failure reported, not patched.
#### Verification
- \`npx vitest run resources/js/__tests__/schemaValidationEdge.spec.ts resources/js/__tests__/pestDraftSecrets.spec.ts\`
#### Risk Notes
- Spesifikasyondan türetilen bir test bilinçli olarak desteklenmeyen bir anahtar kelimeye dayanırsa (Kapsam dışı listesi) test o durumu "geçer" olarak sabitler, hata olarak değil.

── Plan bölümü sonu ──` + _depBlock(_deps), { agentType: 'bosun:frontend-engineer', model: 'sonnet', effort: 'high', label: "Task 8: Bağımsız testler: doğrulayıcı kenar durumları ve Pest secret sınırı · frontend sonnet/high", phase: 'Task 8' })
      .then((report) => ({ task: 8, title: "Bağımsız testler: doğrulayıcı kenar durumları ve Pest secret sınırı", agent: "frontend", report }));
  } finally {
    _releaseClaudeLane();
  }
})();

done[9] = (async () => {
  const _deps = (await Promise.all([done[5], done[7]])).filter(Boolean);
  const _userExhausted = budget.total && budget.remaining() <= 0;
  const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
  if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
    if (!_aborted) {
      // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
      // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
      log(_userExhausted
        ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
        : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
    }
    _aborted = true;
    return null;
  }
  await _acquireClaudeLane();
  try {
    const _userExhausted = budget.total && budget.remaining() <= 0;
    const _ceilingHit = WORKFLOW_TOKEN_CEILING > 0 && (budget.spent() - _BURN_BASELINE) > WORKFLOW_TOKEN_CEILING;
    if (_aborted || _userExhausted || (_ceilingHit && !_CEILING_OVERRIDE)) {
      if (!_aborted) {
        // Hangi dal tetiklediyse ONU raporla: kullanıcı bütçesi tükendiğinde bu
        // workflow'un kendi yakımı 0k olabilir — tavanı suçlamak yanlış teşhis olur.
        log(_userExhausted
          ? `⛔ Devre-kesici: kullanıcı bütçesi tükendi (${Math.round(budget.spent()/1000)}k/${Math.round(budget.total/1000)}k). Fan-out durduruldu — kısmi sonuç dönüyor.`
          : `⛔ Devre-kesici: ${Math.round((budget.spent() - _BURN_BASELINE)/1000)}k token yandı (tavan ${WORKFLOW_TOKEN_CEILING/1000}k). Fan-out durduruldu — kısmi sonuç dönüyor. Muhtemel asılma/retry döngüsü: /workflows + plan-report ile incele.`);
      }
      _aborted = true;
      return null;
    }
    phase('Task 9');
    return await agent(`${_PRE("", "/Volumes/LeventT7/Projects/Paketler/api-dock/plan-docs/.progress/2026-10-19-try-it-dogrulama-form-kod-ornekleri-task-9.md")}Task 9: README ve CHANGELOG
Agent/Model/Effort: docs / claude-sonnet-5-5 / medium
Effort talimatı (medium): taban derinlik: task scope'una sadık kal.

── Plan bölümü (Task 9) — TAM metin; plan dosyasını ayrıca aramana gerek yok ──
### Task 9: README ve CHANGELOG
**Agent:** \`docs\` · **Model:** \`sonnet-5-5\` · **Effort:** medium · **Executor:** \`claude\`
**Depends-on:** Task 5, Task 7
**Scope-paths:** \`README.md\`, \`CHANGELOG.md\`

> Agent/Model/Effort gerekçesi: Teslim edilen davranışı anlatan düz dokümantasyon → \`docs\`/\`base\`/medium. Şerit \`claude\`, çünkü Codex executor şeridi kapalı.

#### Amaç
Yeni yetenekleri ve proxy sözleşmesindeki eklemeleri belgelemek.

#### To-Do
- \`CHANGELOG.md\`: add entries under \`## Unreleased\` (create the heading above \`## [0.0.10]\` if absent) — \`Added\`: request/response schema validation, schema form + multipart/file upload, Laravel Http / Guzzle / Fetch samples, Pest draft; \`Changed\`: \`POST /try-it\` accepts optional \`body_type\`, \`form_fields\`, \`form_files\`.
- \`README.md\` Try-it security contract: multipart files travel base64-encoded inside the JSON request, the \`max_request_bytes\` cap applies to the built multipart body, and uploads need a raised cap (show the config key). State that names/filenames with CR/LF/quotes are rejected.
- \`README.md\` feature section: validation (non-blocking, supported keyword list, unsupported keywords pass), Form/JSON toggle, sample tabs, and that the Pest draft strips credentials but must be reviewed before committing.
#### Expected Output
- Updated \`README.md\` and \`CHANGELOG.md\` consistent with the shipped behaviour.
#### Verification
- \`grep -n -A8 "^## Unreleased" CHANGELOG.md\`
#### Risk Notes
- \`[0.0.10]\` başlığına dokunulmaz; sürüm numarası verme kararı Levent'te.

── Plan bölümü sonu ──` + _depBlock(_deps), { agentType: 'bosun:docs-writer', model: 'sonnet', effort: 'medium', label: "Task 9: README ve CHANGELOG · docs sonnet/medium", phase: 'Task 9' })
      .then((report) => ({ task: 9, title: "README ve CHANGELOG", agent: "docs", report }));
  } finally {
    _releaseClaudeLane();
  }
})();

// Tüm unit raporlarını task sırasında topla → orchestrator entegrasyon/doğrulama için görsün.
const _reports = (await Promise.all([done[1], done[2], done[3], done[4], done[5], done[6], done[7], done[8], done[9]])).filter(Boolean);
if (_aborted) return { aborted: true, completed: _reports };
log(`9 task / 9 agent tamamlandı — ${_reports.length} rapor toplandı.`);
return _reports;
