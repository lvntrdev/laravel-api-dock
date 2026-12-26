# Changelog

All notable changes to this project are documented in this file.

## [1.0.0] - 2026-12-26

### Added

- **The panel is served from the installed package.** The page carries its JavaScript, CSS and fonts inline, so `public/vendor/api-dock` is no longer needed and a `composer install` on a server can no longer leave the panel on an old bundle, or without one. `ApiDockServiceProvider::css()` and `ApiDockServiceProvider::js()` return the two elements and throw an error naming the file when it cannot be read.
- **CSP nonce support.** `ApiDockServiceProvider::cspNonce($nonce)` puts a nonce on the panel's `<style>` and `<script>` elements. The policy also needs `font-src data:`, because the fonts are embedded in the CSS.

### Changed

- **An application that published the view should move to the new one.** A view published before 1.0 still loads `public/vendor/api-dock`, and nothing refreshes those files automatically any more. Publish the view again with `--tag=api-dock-views --force`, or replace its two asset tags as described in the README.
- **Fonts ship as woff2 only, embedded in `api-dock.css`.** The eot, ttf, svg and woff files are gone from the build.

### Deprecated

- **`ApiDockServiceProvider::assetUrl()` and the `api-dock-assets` publish tag.** The package itself no longer uses them. Both keep working throughout 1.x.

### Removed

- **The `laravel-assets` publish registration.** Laravel's skeleton runs that tag after `composer update` only, not after `composer install`, so it never kept a server's copy current.

### Fixed

- **The README no longer claims that the panel's assets are republished after every Composer command.**

## [0.0.10] - 2026-12-25

### Security

- **Try-it drafts, stored response history, Pest drafts, and `#[AiExample]` drafts enforce broader credential redaction without over-triggering auto-profile capture.** Derived and structured credential names (`password_confirmation`, `current_password`, `new_password`, `passphrase`, `recovery_codes`, `tokens`, `Authorization`, `otp`, `totp`, `pin`, `cvv`, `*secret*`, `*api_key*`, …) and schema fields or parameters declared `format: password` or `writeOnly` — including behind `$ref` chains or OpenAPI 3.1 sibling keywords — are blanked in drafts and recursively masked (including nested arrays and objects) in stored responses. Stored response URLs and `Location` / `Content-Location` / `Link` / `Refresh` headers strip query strings and redact secret path segments. Automatic bearer-profile capture (`useTokenAsProfile`) is restricted strictly to non-empty authentication submissions so non-auth fields (`device_token`, `token_type`, `page_token`, `csrf_token`) and boolean flags (`has_password: true`, `pin: false`) never silently replace the active profile.
- **Rendered Markdown descriptions strip `class` attributes** alongside inline styles and dangerous tags so description HTML cannot mount fixed-position UI overlays such as `.body-modal`.
- **In-process MCP execution (`api-dock:mcp-serve`) enforces route/method isolation, per-call state cleanup, and protocol-clean `STDOUT`.** Path segments reject empty values, slashes, percent-encoded traversal, static sibling shadowing, and mismatched parameter templates; `_method` and `X-HTTP-Method-Override` verb spoofing are refused; session stores (both `array` and `file` drivers), scoped container bindings, resolved facades, queued cookies, auth guards, and per-request terminating callbacks are reset on every call; input lines are memory-bounded; and `STDOUT`, `php://stdout`, `VarDumper` / `dd()`, `exit`, fatal errors, and out-of-memory shutdowns are isolated so `STDOUT` emits only valid JSON-RPC lines.
- **Browser try-it storage is isolated by tenant `key_namespace` and per-API surface.** The `data-identity` stamp folds in `try_it.profile_persistence.key_namespace` alongside the auth guard and user id, and multi-API installations isolate operation drafts, response history, and active profile / server / base-URL targets per Scramble API surface.
- **Oversized base64 multipart files are rejected before decoding.** `ProxyController` checks the encoded byte length against the remaining `try_it.max_request_bytes` budget before calling `base64_decode()`, avoiding unbounded memory allocation on large payloads.

### Added

- **Request and response schema validation in the try-it panel.** The request body is checked against its schema before sending and the response after it arrives; issues are listed by path and never block the send.
- **A schema form and multipart/file upload.** The request body can be filled as a Form or as JSON (including Scramble's OpenAPI 3.1 nullable `$ref` `anyOf` enums and objects, and `+json` vendor media types), and a `multipart/form-data` operation accepts file parts.
- **Laravel Http, Guzzle and Fetch code samples** next to cURL.
- **A Pest test draft** built from the last sent request and its response, with credentials, non-allowlisted header values and credential-named or schema-marked parameters and body fields replaced by placeholders.
- **Schema / Sample JSON / TypeScript switcher, Models catalogue with reverse `$ref` usage, in-browser Contract Audit, Command Palette (`⌘K`), deep-link URLs, HTTP method filter and 1-click Postman/OpenAPI/`llms.txt`/`.d.ts` downloads.** Every request and response schema card toggles between its expandable schema tree, generated sample JSON and TypeScript `interface` definitions (with clickable `$ref` badges jumping straight to the **Models** catalogue, where each model lists the operations and peer models referencing it); `⌘K` opens a keyboard-driven command palette across operations, models, views and exports; URL hashes deep-link every view, model, operation tab and Scramble API surface; and the top bar exports `openapi.json`, a Postman v2.1 collection, `llms.txt` (in full parity with the PHP exporter) or `.d.ts` TypeScript declarations directly from the browser.
- **Two-way `#[AiExample]` ↔ Try-It integration and cURL import.** Every `#[AiExample]` scenario on the AI panel can be loaded into the Try-It playground in one click, pasting a `curl` command fills method, path/query parameters, safe declared headers and JSON/raw body without persisting credentials, and a new **`AiExample`** code-sample tab turns a sent request and its live response into a redacted PHP 8.3 `#[AiExample(...)]` attribute draft.
- **Live contract assertions for Pest and PHPUnit (`AssertsApiDockContract` & `$response->assertMatchesApiDockContract()`).** Feature tests can verify live HTTP responses (and `2xx` JSON request payloads) directly against the generated OpenAPI specification, failing immediately on undocumented status codes or response schema drift.
- **Multi-API support (`apis` config & `--api=` CLI option).** Applications registering multiple Scramble APIs (`Scramble::registerApi('v2', ...)`) can expose an API switcher in the sidebar, isolate per-API caches/snapshots/exports, and target any API surface from Artisan commands.
- **`php artisan api-dock:audit` (`--strict`, `--json`, `--api=*`)** audits every operation for dangling `$ref` pointers, duplicate `operationId` or MCP tool names, invalid `AiChangelog` dates, `#[AiExample]` request/response schema drift, and missing summaries, hints, examples, or `2xx` schemas (mirrored live in the browser's **Audit** panel).
- **`php artisan api-dock:mcp-serve` (`--read-only`, `--header=*`, `--act-as=*`, `--guard=*`, `--api=*`)** runs a live STDIO JSON-RPC 2.0 MCP server executing `tools/call` directly against the application's HTTP kernel, exposing MCP `resources` (`apidock://llms.txt`, `apidock://openapi.json`, `apidock://audit.json`, `apidock://diff.json`, `apidock://types.d.ts`, `apidock://models/{name}`), optional bearer auth via `API_DOCK_MCP_TOKEN`, local/testing user impersonation via `--act-as`, and a 1-click `.mcp.json` snippet in **Settings**.
- **`php artisan api-dock:export --typescript`** writes self-contained TypeScript declarations (`api-types.d.ts`) alongside `--mcp`, `--llms`, and `--openapi`.
- **Live snapshot diff (`GET /api-dock/diff`)** compares the current specification against `snapshot.path` automatically, marks changed operations in the sidebar, adds a contract-wide diff page, and filters each operation's **Spec diff** tab to that endpoint while preserving pasted diff JSON support.
- **`php artisan api-dock:cache` and `api-dock:clear`** cache the HTTP OpenAPI document at `cache.path` (`bootstrap/cache/api-dock.json`) and hook into Laravel's `optimize` / `optimize:clear` lifecycle while keeping CLI commands against live code.
- **`npm run typecheck`** runs `vue-tsc` over the frontend, and `release.sh` now enforces both `phpstan` and `npm run typecheck`.

### Changed

- **`api-dock:diff` and `sync --check` classify schema changes more strictly and fail closed when the baseline snapshot is missing or empty.** `api-dock:sync --check` now exits `1` when `snapshot.path` does not exist or contains an empty `{}` object. Directional keywords (`minProperties`, `maxProperties`, `minContains`, `maxContains`, `uniqueItems`, `nullable`, `const`, `format`, `multipleOf`, `prefixItems`, boolean-to-numeric `exclusiveMinimum`/`exclusiveMaximum`) are read as a narrowing or a widening; boolean schemas (`true` / `{}` vs `false`), closed-object (`additionalProperties: false`) request property removals, `const: []` vs `const: {}`, `allOf` `required` additions, and request `oneOf` branch removals are classified accurately; OpenAPI 3.0 `{type: "string", nullable: true}` and OpenAPI 3.1 `{type: ["string", "null"]}` (as well as whole-number float bounds `1.0` vs `1` and empty `{}` schemas) compare without false breaking diffs; annotations (`title`, `description`, `default`, `deprecated`, `readOnly`, `writeOnly`, `examples`, `example`, `externalDocs`, `xml`, `$comment`, `x-*`) stay `cosmetic`; any other keyword, known or unknown, fails closed as a breaking `schema_constraint_narrowed`.
- **Operations that upload files are not exported as MCP tools.** A `multipart/form-data` request body with a file field (`format: binary`, or `contentMediaType` without `contentEncoding`) cannot be carried by a JSON tool argument, so `api-dock:export --mcp` and `api-dock:mcp-serve` skip those operations instead of offering a tool the endpoint always rejects.
- **A try-it profile carries a `source` field, and saving one returns `replaced`.** Both are additive: `source` is a non-secret string naming the panel flow that created the profile, and the `POST /api-dock/try-it/profiles` response gains `replaced`, the ids of the profiles that save removed.
- **Auto-profile replacement is scoped to the same operation and the same target.** A login no longer removes another operation's profile, or the same operation's profile on another base URL or server variables. Auto-profiles written by 0.0.9 have no `source` and are left alone; delete them manually.
- **`api_token` is treated as a credential**: it is emptied in the stored try-it draft, masked in stored responses and replaced in the Pest draft. Multipart part names and filenames containing a backslash are now rejected with 422, like CR, LF, quotes and NUL.
- **`POST /api-dock/try-it` accepts the optional `body_type` (`json` or `multipart`), `form_fields` and `form_files`.** Requests without them behave as before. Multipart files travel base64-encoded inside the JSON request.

### Fixed

- **A failed profile refresh no longer loses the old profile.** The previous profile is removed in the same write that stores its replacement, so a write that fails leaves it in place.
- **An optional request body is optional in the MCP tool as well.** The exported tool no longer marks a body that OpenAPI does not require as a required argument, and the AI panel sanitises MCP tool names (`^[A-Za-z0-9_-]{1,64}$`), folds `allOf` request bodies and prints the authentication guard in `llms.txt` to match the PHP exporters.
- **A referenced parameter overridden at the operation level no longer appears twice.** Path-item and operation parameters are merged by their resolved `(in, name)` identity.
- **Bodyless `DELETE`/`POST` calls and non-JSON (`raw`) request bodies are no longer blocked by the JSON parser** in the try-it panel, and the Laravel `Http` multipart sample preserves attached files on `DELETE` and `OPTIONS` requests without text fields.

## [0.0.9] - 2026-10-18

### Security

- **An integer tenant namespace no longer collapses tenants onto one credential key.** With `try_it.profile_persistence.enabled` on, a `key_namespace` resolver that returned an int (`101`) was silently ignored, so two tenants sharing a guard and a user id read and used each other's stored profile. An int is now accepted as a namespace; a resolver that is configured but returns anything unusable (null, an empty string, a non-callable value) makes that request fall back to session storage instead of the shared key. Profiles stored under the old shared key are no longer visible and expire with their TTL.
- **Switching profiles from Settings no longer sends the new credential to the previous profile's server.** The rule that releases the previous profile's base URL and server variables lived only in the try-it panel, which is unmounted while Settings is open. Every switch — the try-it picker, the Settings list, creating or deleting a profile, a refreshed list losing the selected one — now goes through one shared function.
- **A deleted credential profile can no longer be resurrected by an in-flight request.** Laravel runs requests of one session in parallel, so a try-it request that started before a delete wrote the old session back when it finished. API Dock routes now use Laravel's session blocking, with a lock longer than the outbound timeout, when the session cache store supports atomic locks. Host-application routes sharing the session are not serialized by this.

### Added

- **Copy buttons on the changelog page.** Each entry copies `METHOD /path — summary`; each release date copies the date followed by all of its entries, one per line.

### Changed

- **A login's token becomes the active profile on its own.** When a try-it request sent a credential (`password`, `refresh_token`, …) and the response returns a token, it is saved as a bearer profile and selected without a click; the profile the previous login of the same endpoint created is replaced, so repeated logins do not push other profiles out past `max_profiles`. A token in any other response is still only offered through the key button.
- **A try-it body that names a credential is remembered without it.** A login body used to be dropped from the draft entirely, so a reload brought back an empty form. The draft now keeps every field and restores credential fields (`password`, `token`, `client_secret`, …) empty, so only the password has to be retyped. The credential itself still never reaches web storage.

### Fixed

- **Try-it sends the request body exactly as written.** The panel parsed the editor JSON and the proxy re-encoded it, turning `{}` into `[]`, `{"metadata":{}}` into `{"metadata":[]}` and a bare `"hello"` into an unquoted string. The validated editor text is now forwarded verbatim.
- **`api-dock:diff` and `sync --check` report parameter serialization changes.** A changed effective `style`, or a changed `explode` on an array or object parameter, is reported as a breaking `parameter_serialization_changed`; an omitted default and the same value written explicitly are not a change.
- **Try-it honours a server declared on the path item.** Server resolution now follows OpenAPI's operation → path → document order instead of skipping the path level.
- **The MCP tool copied from the AI panel is self-contained and keeps every parameter.** Nested `$ref`s (for example `items.$ref`) are inlined with cycle protection, matching the PHP exporter, and colliding argument names get `_2`, `_3` suffixes instead of overwriting an existing one.

## [0.0.8] - 2026-10-01

### Security

- **Try-it drafts no longer outlive the tab.** What a reader types into the parameter and body fields is now kept in `sessionStorage` under `api-dock:try-it-draft`, next to the response history, so it is dropped when the tab closes instead of sitting in `localStorage` where the next person on the same browser profile would find it. `localStorage` keeps only the UI preferences — the selected profile id, the selected server, its variables and the plain base URL — and drafts an earlier version left there are removed on the next page load.

### Changed

- **The root namespace is now `Lvntr\ApiDock`** (was `LvntR\ApiDock`), matching the vendor casing of `lvntr/laravel-starter-kit`. Two spellings of one vendor made Laravel Wayfinder generate both `resources/js/actions/LvntR/` and `resources/js/actions/Lvntr/` in a consuming app, which fold into one folder on a case-insensitive filesystem and fail `vue-tsc` with TS1149 on Linux. The old `LvntR\ApiDock` spelling keeps working through a second PSR-4 prefix in `composer.json` plus a small autoloader that also covers `composer install --classmap-authoritative`, so existing imports still autoload; consumers should update their imports to `Lvntr\ApiDock`, since the shim will be removed in a later minor. After upgrading, regenerate Wayfinder output and delete a leftover `LvntR` folder.

## [0.0.7] - 2026-09-10

### Security

- **Stored try-it state is bound to the signed-in identity.** The panel view now carries an opaque identity stamp (an HMAC of the guard and user id, never the id itself); the form inputs in `localStorage` and the response history in `sessionStorage` are stored under that stamp and are dropped when the next visitor is someone else. State still survives a reload for the same user — the point is that a logout does not leave the previous account's request history in the browser for the next one.
- **Credentials are classified and redacted before they reach web storage.** A parameter recognised as a secret (authorization, token, key, secret, cookie, session, credential names, plus the spec's own API-key parameters) is kept in memory only, and the stored copy of a response has its secret headers and JSON token fields replaced with `***`. A body that was truncated, or that looks like JSON but does not parse, is stored empty rather than half-redacted.
- **The self-host subdomain exemption no longer covers private-network addresses it was not meant to.** A host matching a `self_hosts` entry as a descendant (`tenant.app.test` under `app.test`) keeps the private-address exemption only when every address it resolves to is also an address of the configured entry itself; otherwise it is checked like any other target. An exact match is unchanged, so a zero-config tenant subdomain that points at the same host still works.
- **The try-it proxy accepts only `socks5://` and `socks4://` URLs.** An HTTP proxy — and the remotely resolving `socks5h`/`socks4a` forms — resolves the hostname on its own side, which silently discards the `CURLOPT_RESOLVE` pin that binds the request to the address the guard validated. Configuring anything else is now refused with an explanatory error instead of quietly weakening the check.

### Added

- **API changelog page.** The panel's sidebar gains a Changelog entry that aggregates every operation's `#[AiChangelog]` entries into one date-ordered page, newest first, with a breaking-change count. It appears only when the spec actually carries history, and needs no new source file: project AIs keep writing the attribute on the operation, and the page is the read side of it.
- **A token in a try-it response can be saved as a credential profile in one click.** After a login-style request returns a token, the response panel offers to store it as a Bearer profile and select it for the following requests, instead of copying it into the header by hand.

### Changed

- **Request and response headers open in a modal dialog** rather than crowding the response sidebar, and tooltips are positioned by a `v-tooltip` directive against the viewport, so a tooltip near a panel edge is no longer clipped by an `overflow: hidden` ancestor.
- **`release.sh` refuses a tag whose version has no CHANGELOG entry.** The release gate now also checks that `## [X.Y.Z]` exists for the version being tagged and that nothing is left under `## Unreleased`, so a tag can no longer ship changes that were never written down. `--no-verify` skips it with the rest of the quality gate.

### Fixed

- **Every try-it request failed with `InvalidArgumentException` when the panel was used from a consuming app.** The proxy was pinned on two layers at once, and Guzzle 8 refuses `CURLOPT_PROXY` inside the `curl` request option as a conflict with its own handling. Only the `proxy` option is passed now; an empty value there is Guzzle's final "no proxy" (the environment is not consulted and Guzzle writes the empty `CURLOPT_PROXY` itself), so the address pin is unchanged.
- **The example and credential dialogs keep the keyboard inside them.** Opening one moves focus into the dialog, Tab and Shift+Tab cycle within it instead of walking the page behind, and closing returns focus to the control that opened it.

## [0.0.6] - 2026-09-06

### Fixed

- **`api-dock:diff` / `api-dock:sync --check` now detect change classes that were previously silent or misclassified.** A consuming CI that was green may fail on the next run — this is the gate catching a real change it used to miss, not a regression. Specifically:
  - A response, request body, or parameter losing one side of a `content`/`headers`/media-type block is now reported (`schema_block_removed`/`schema_block_added`) instead of producing no change at all.
  - Every component section (`parameters`, `requestBodies`, `responses`, `headers`, `securitySchemes`) is compared, not only `schemas`; a removed or changed shared component now reports `component_removed`/`component_added`/`auth_requirement_changed` instead of a blanket `cosmetic_change`.
  - Removing a path parameter is now correctly `breaking` (`parameter_removed`) rather than `additive`.
  - A `$ref` swapped to point at a different component is now `schema_reference_changed` and breaking, instead of `cosmetic`.
  - The declared `servers` list is compared; dropping a server URL is now `server_changed` and breaking.
  - `items`, `contains`, and `additionalProperties` present on only one side are now classified as `schema_constraint_narrowed`/`schema_constraint_widened` instead of being ignored.
  - `type: 'string'` and `type: ['string']` are recognised as equivalent and no longer reported as a spurious `type_narrowed`.
  - `example`/`examples` values are reported as `cosmetic_change` rather than walked as if they were schemas.
- **`llms.txt` and MCP tool export share one `$ref` resolver.** `llms.txt` no longer prints a raw `{"$ref": "..."}` block or reports "No parameters." for a referenced parameter; a parameter typed by a component now shows the resolved type instead of the component name.
- **MCP `inputSchema` spreads `allOf` request bodies.** A request body composed with `allOf` now has every branch's properties spread into the tool's top-level `properties` instead of collapsing into a single opaque `body` property.
- **MCP tool names are sanitised and de-duplicated.** A name not matching `^[A-Za-z0-9_-]{1,64}$` (for example a raw `Controller@method` action id used as `operationId`) is rewritten instead of exported as-is; a name already taken by an earlier tool in the same export gets a deterministic `_2`, `_3`, … suffix.
- **Try-it self-host port handling.** The application's own port (from `APP_URL` or a `try_it.self_hosts` entry) is accepted automatically for that host; `try_it.allowed_ports` continues to bound foreign hosts only.
- **The panel states the credential lifetime it actually has.** With `try_it.profile_persistence.enabled` on, the settings panel no longer claims credentials are tied to the session — it says they outlive logout, names the window, and warns that other sessions of the same user can reach them. **If you publish the package views and use persistent profiles, republish `docs.blade.php`:** an older published copy omits the attribute carrying the mode, and the panel then shows the session wording, which is the wrong promise in that mode.

### Added

- **Optional `viewApiDock` access gate.** `gate.enabled` (config key, off by default) adds an authorization check on top of the `middleware` stack, evaluated against the `viewApiDock` Gate ability on every package route. Fails closed: enabling it without defining the ability denies everyone. See [Restricting who can open the panel](README.md#restricting-who-can-open-the-panel).
