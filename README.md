# API Dock

API Dock turns a Laravel API into documentation that both people and models can read. It builds on
[`dedoc/scramble`](https://github.com/dedoc/scramble) and does not replace it: Scramble keeps deriving the
OpenAPI document from your application code, while API Dock adds the reading surface on top of it.

Install it, visit `/api-dock`, and the API you already have is browsable.

## What you get

- **A documentation browser** — a Vue 3 single-page app served from your own application: endpoint sidebar
  grouped by tag with search, parameter and request-body detail, expandable response and schema trees,
  a light and a dark theme, and an English and Turkish interface.
- **Try it, through your server** — the reader sends the request they are looking at, and the package proxies
  it: host allowlist, DNS-rebinding-safe address pinning, response size cap. Credentials stay server-side,
  encrypted and scoped to the session; the browser only ever holds a masked hint. On by default, and reaching
  your own application's host only until you widen the allowlist. Session scoping (logout deletes stored
  credentials) can be traded for cross-session persistence via `try_it.profile_persistence.enabled` — see
  [Configuration reference](#configuration-reference).
- **Validation, form and code samples** — the request body is checked against its schema before it is sent
  and the response after it arrives. Validation never blocks a send: issues are listed by path. It covers
  `type`, `nullable`, `enum`, `const`, `required`, `properties`, `additionalProperties`, `items`, `oneOf`,
  `anyOf`, string length, `pattern` and a few light `format` checks (`date`, `date-time`, `email`, `uuid`,
  `uri`), numeric bounds and `multipleOf`, and array size and uniqueness. Any other keyword passes. A Form/JSON
  toggle fills the body from a schema form, and multipart operations take file parts in the Form view. Sample
  tabs show the request as cURL, Laravel Http, Guzzle and Fetch. `AiExample` and `Pest` tabs turn the last sent
  request and its response into a controller `#[AiExample(...)]` attribute or a Pest test draft: profile
  credentials become placeholders, header values outside a short allowlist and credential-named body fields are
  stripped, response tokens are masked, and Pest asserts only response keys. Detection is by name/schema, so
  review the draft before committing it.
- **An AI prompt tab** — one copy button hands a model the whole operation as context, plus the MCP tool
  definition and the `llms.txt` section for that endpoint on their own, and every `#[AiExample]` scenario can
  be loaded into the Try-It playground in one click.
- **Live and pasted spec diffs** — when a snapshot exists at `snapshot.path`, the panel automatically compares
  the live specification against it, marks changed operations in the sidebar, opens a contract-wide diff page,
  and filters each operation's **Spec diff** tab to that endpoint (while still accepting pasted
  `php artisan api-dock:diff --json` output).
- **Six PHP attributes** — hints, pitfalls, examples, changelog entries, MCP tool control and feature facts
  (auth, scopes, rate limit, deprecation, stability), authored next to the controller and emitted into the
  OpenAPI document as vendor extensions.
- **Artisan exports, live MCP server, contract audit, Pest/PHPUnit contract assertions, multi-API switcher and spec caching** — `llms.txt`, `mcp-tools.json`, and `api-types.d.ts` exports, a live STDIO MCP server (`api-dock:mcp-serve`) with MCP `resources` and local `--act-as` impersonation, contract and `#[AiExample]` drift auditing (`api-dock:audit`), live `$response->assertMatchesApiDockContract()` test assertions, multi-API (`Scramble::registerApi(...)`) switching, `⌘K` command palette, cURL import, OpenAPI snapshots and diffs for CI, and `optimize`-integrated spec caching (`api-dock:cache`).

## Requirements

- PHP `^8.3`
- Laravel components `^12.0` or `^13.0`
- `dedoc/scramble` `^0.13`
- The cURL PHP extension when the try-it proxy is enabled; the proxy fails closed without it because it cannot pin a checked DNS address otherwise

## Installation

The package is not published on Packagist. Point Composer at the repository, then require the package by name:

```json
{
    "repositories": [
        {
            "type": "vcs",
            "url": "https://github.com/lvntrdev/laravel-api-dock"
        }
    ]
}
```

```bash
composer require lvntr/api-dock:^1.0
```

Composer reads the tags of that repository, so a constraint resolves to a released tag exactly as it would through Packagist. The Composer package name stays `lvntr/api-dock` even though the repository is named `laravel-api-dock`.

Laravel discovers `Lvntr\ApiDock\ApiDockServiceProvider` through the package manifest, and the panel works right away. There is no asset publishing step: the page carries its JavaScript, CSS and fonts inline, read from the installed package.

Publish the config or the view only when you want to change them:

```bash
php artisan vendor:publish --tag=api-dock-config
php artisan vendor:publish --tag=api-dock-views
```

The `api-dock-config` tag writes `config/api-dock.php`. The `api-dock-views` tag writes the overridable view to `resources/views/vendor/api-dock`.

API Dock does not register a Scramble API of its own. It documents the API named by `scramble_api` — `default` unless you change it, which is the one a bare `Scramble::configure()` in your application sets up — and appends its operation transformers to it. Your route filter, servers and transformers therefore apply unchanged, and the spec route, snapshots, diffs and exports all use that same generator. If your documented surface lives in a named API (`Scramble::registerApi('v2', ...)`), set `scramble_api` to that name.

With the default `route_prefix`, the package registers these routes:

| Method | Route | Name | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api-dock` | `api-dock.docs` | Documentation SPA |
| `GET` | `/api-dock/spec` | `api-dock.spec` | Generated (or cached) OpenAPI JSON |
| `GET` | `/api-dock/diff` | `api-dock.diff` | Live diff against `snapshot.path` |
| `POST` | `/api-dock/try-it` | `api-dock.try-it` | Proxied outbound request |
| `GET` | `/api-dock/try-it/profiles` | `api-dock.try-it.profiles.index` | List masked session profiles |
| `POST` | `/api-dock/try-it/profiles` | `api-dock.try-it.profiles.store` | Store a session credential |
| `DELETE` | `/api-dock/try-it/profiles/{profile}` | `api-dock.try-it.profiles.destroy` | Remove a session profile |

All paths change with `route_prefix`. Every route receives the configured `middleware` followed by API Dock's own access check: `enabled`, and the `viewApiDock` ability when `gate.enabled` is on. The try-it and profile routes also receive the configured throttle.

## Updating

```bash
composer update lvntr/api-dock
```

That single command is enough, and so is a `composer install` on a server: the panel is always served from the
installed package version.

### If you published the view before 1.0

A view under `resources/views/vendor/api-dock` keeps loading its JavaScript and CSS from `public/vendor/api-dock`,
and nothing refreshes those files automatically any more. Move to the new view. If you never changed it, delete
your copy, or overwrite it:

```bash
php artisan vendor:publish --tag=api-dock-views --force
```

If you did change it, replace its two asset tags by hand:

```blade
{{-- in <head>, instead of <link rel="stylesheet" ...> --}}
{{ \Lvntr\ApiDock\ApiDockServiceProvider::css() }}

{{-- at the end of <body>, instead of <script defer ...> --}}
{{ \Lvntr\ApiDock\ApiDockServiceProvider::js() }}
```

Until you do, republish the files after every update with
`php artisan vendor:publish --tag=api-dock-assets --force`. That tag and `ApiDockServiceProvider::assetUrl()` keep
working throughout 1.x. Once no view uses them, `public/vendor/api-dock` can be deleted.

Composer caches the repository's tag list per project. When a freshly released version stays invisible, run
`composer clear-cache` and update again.

If you published the config file, `composer update` does not touch it. New **top-level** keys fall back to the
package defaults automatically, but a key added inside an existing group — anything under `try_it`, for
example — does not, because the merge is one level deep. After a release that adds configuration, compare your
`config/api-dock.php` with `vendor/lvntr/api-dock/config/api-dock.php` and copy over what is missing. The same
applies to a view you overrode under `resources/views/vendor/api-dock`: it keeps its old markup until you
reconcile it yourself.

From 1.0 on, a breaking change needs a new major version. Read the release notes for the tag you are moving to
before rolling it out.

## Content Security Policy

The panel is one inline `<style>` and one inline `<script>`. If your application sends a CSP header, give both a
nonce from the middleware that builds the header:

```php
use Illuminate\Support\Facades\Vite;
use Lvntr\ApiDock\ApiDockServiceProvider;

ApiDockServiceProvider::cspNonce(Vite::useCspNonce());
```

Call it on every request, with a fresh nonce each time. The policy needs at least these sources for the panel:

```
script-src 'nonce-...'; style-src 'nonce-...'; font-src data:; connect-src 'self'
```

`font-src data:` is required because the fonts are embedded in the CSS. Without it the icons do not show.

## Before you deploy

- **No authentication ships on the documentation routes by default.** The default middleware stack is `['web']`
  and `gate.enabled` is `false`. The generated document exposes your internal API surface, so before deploying
  anywhere public put the routes behind your own auth middleware (the `middleware` key), turn on `gate.enabled`
  and define the `viewApiDock` ability, or both — see [Configuration reference](#configuration-reference).
- **The try-it proxy is on by default, but only towards this application's own host.** `try_it.allowed_hosts`
  ships empty, which denies every foreign host; widen it deliberately, keep `try_it.allowed_methods` as narrow
  as the job needs, and read [Try-it security contract](#try-it-security-contract) first. The proxy inherits the
  `middleware` stack above, so gating the panel gates it too.
- Credentials are stored server-side, encrypted with the application encrypter, and are not kept in the browser.
  By default they last exactly as long as the reader's login: logging out takes them with it. That guarantee can
  be traded for cross-session persistence via `try_it.profile_persistence.enabled` — see
  [Configuration reference](#configuration-reference) and [Try-it security contract](#try-it-security-contract)
  before turning it on.
- MCP, `llms.txt` and diff artifacts are produced by Artisan, not by HTTP endpoints — nothing extra is exposed
  on the route table.
- A non-text upstream response is not proxied back verbatim. A body that is not valid UTF-8 is replaced with a
  short placeholder and the proxy response carries `binary: true`, because the panel's JSON transport cannot
  carry raw bytes.

## Configuration reference

These are all keys shipped by `config/api-dock.php`.

| Key | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | Enables the API Dock HTTP surface. When false, API Dock routes return 404. |
| `route_prefix` | `'api-dock'` | Prefix applied to every package route. |
| `scramble_api` | `'default'` | Scramble API this package documents by default. `default` is the one a bare `Scramble::configure()` sets up; name a registered API to document that one instead. |
| `apis` | `[]` | Optional map (`['default' => 'API v1', 'v2' => 'API v2']`) or list (`['default', 'v2']`) of Scramble APIs exposed in the sidebar switcher and warmed together by `api-dock:cache`. Empty exposes only `scramble_api` with no switcher. |
| `middleware` | `['web']` | Host middleware applied before API Dock's access check. Use this to restrict the documentation and proxy surface. |
| `gate.enabled` | `false` | When true, every API Dock route — panel, spec, try-it proxy and profile endpoints — also requires the `viewApiDock` Gate ability. A denied request gets 404, not 403. Fails closed: without your own `Gate::define('viewApiDock', ...)` a deny-all default applies and nobody gets in. A guest is denied unless the ability accepts a nullable user; a `Gate::before` returning true still wins. |
| `ui.locale` | `null` | Locale of the documentation UI. Null uses the application locale. |
| `ui.theme` | `'light'` | Theme applied before the reader's stored preference. |
| `ai.export_path` | `storage_path('api-dock')` | Default directory for generated AI and OpenAPI export files. |
| `ai.include_examples` | `true` | Includes `x-ai-examples` sections in `llms.txt`. It does not remove examples from the OpenAPI document. |
| `ai.mcp_opt_in` | `false` | When false, all operations become MCP tools except those with `AiTool(enabled: false)` and those whose `multipart/form-data` body has a file field. When true, only operations with `AiTool(enabled: true)` are exported. |
| `snapshot.path` | `storage_path('api-dock/openapi.json')` | Stored OpenAPI snapshot read by `sync`, `diff`, and `/api-dock/diff`. |
| `cache.path` | `base_path('bootstrap/cache/api-dock.json')` | Cached OpenAPI JSON served by `/api-dock/spec` and `/api-dock/diff` after running `api-dock:cache` or `optimize`. Console commands always inspect live code. |
| `try_it.enabled` | `true` | Enables outbound try-it requests and credential-profile endpoints. On by default, and bounded by `try_it.allowed_hosts`, which ships empty: only this application's own host is reachable until you widen it. |
| `try_it.allowed_hosts` | `[]` | Host allowlist. Empty denies all hosts. A bare entry is exact; a leading-dot entry matches subdomains. |
| `try_it.self_hosts` | `[]` | Additional domains served by this application. Each entry and its subdomains bypass the foreign-host safety gates; the host from `APP_URL` is already included. |
| `try_it.proxy` | `null` | Egress proxy for the outbound try-it request. Null uses none — including one inherited from `HTTP_PROXY`/`HTTPS_PROXY`. Only `socks5://` and `socks4://` are accepted; an HTTP proxy resolves the hostname itself and is refused. |
| `try_it.timeout` | `10` | Maximum outbound request duration in seconds. Non-positive or non-numeric values fall back to 10. |
| `try_it.connect_timeout` | `5` | Maximum connection-establishment duration in seconds. Non-positive or non-numeric values fall back to 5. |
| `try_it.allowed_ports` | `[80, 443]` | Ports the proxy may reach on a foreign host. Empty or malformed falls back to `[80, 443]`. The port of `APP_URL`, and of a `name:port` `self_hosts` entry, is added automatically for that host only. |
| `try_it.max_request_bytes` | `262144` | Maximum request body the panel may send out, 256 KiB by default. A larger body is rejected with 422 before any outbound request. Non-positive or non-numeric values fall back to 262144. |
| `try_it.max_response_bytes` | `262144` | Maximum proxied response body, 256 KiB by default. Excess content is truncated and reported with `truncated: true`. |
| `try_it.throttle` | `'30,1'` | Laravel throttle parameters (`requests,minutes`) applied to the proxy and profile routes. |
| `try_it.allowed_methods` | `['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']` | Methods accepted from the panel. Configuration can narrow this fixed supported set, not expand it. |
| `try_it.max_profiles` | `10` | Credential profiles kept per session; the oldest is dropped past this. Every request unserializes the whole session payload, so an uncapped list would tax every page load. |
| `try_it.profile_persistence.enabled` | `false` | Moves credential profiles from the session into the cache, keyed by the authenticated user id, so they survive logout — and are shared live across every concurrent session of that user (a second browser or device logged in as the same user sees and can use the same profile list, not just a later re-login). Off by default: the session-scoped guarantee (logout deletes credentials, one browser's profiles are its own) holds for every consumer unless this is explicitly turned on. Profiles are still encrypted before they reach the cache, but anyone who can log back in as that user gets them back. A guest request (no authenticated user) always falls back to session storage regardless of this setting. |
| `try_it.profile_persistence.ttl_minutes` | `43200` (30 days) | How long a persisted profile survives in the cache before it expires. Only takes effect when `profile_persistence.enabled` is true. Requires a cache store that is actually shared and persistent (`redis`, `memcached`, `database`); with `array` the profiles die with the process, and with a per-node `file` store they follow whichever node served the write — both undermine the point of turning this on. |
| `try_it.profile_persistence.key_namespace` | `null` | Optional closure adding a namespace segment to the cache key on top of the auth guard. The guard alone is enough to keep two guards or providers from colliding on the same numeric id, but not a tenant-per-database app whose per-tenant `users` table restarts ids at 1 while every tenant shares one cache store — set this to `fn () => tenant('id')` (or similar) in that case. |
| `include_generation_timestamp` | `false` | Stamp the generation time into the document. Off by default: it turns every regeneration into a diff. |

For `allowed_hosts`, a bare entry is an exact host name, and a leading dot covers the site and its subdomains: `.example.com` matches both `example.com` and `api.example.com`. A near miss never matches either form — `evil-example.com` and `example.com.attacker.test` are both denied.

Two rules keep the reached address the same as the checked one. A subdomain of a `self_hosts` entry is treated as this application only while it resolves to the **same addresses** as that entry: `tenant.example.com` answering on the app's own address is the app under another label, while a subdomain that answers anywhere else is checked like a foreign host and reaches no private address. And `try_it.proxy` is `null` by default, which disables every proxy for the outbound request — including one this server inherits from `HTTP_PROXY`/`HTTPS_PROXY` — because the guard pins the address it checked and a proxy would resolve the name a second time on its own. Set it only where outbound traffic must leave through an egress proxy; until you do, try-it reaches no external host in such a setup (this application's own host usually needs no proxy). Only `socks5://` and `socks4://` are accepted: cURL hands a SOCKS proxy the address it resolved itself, so the pinned address survives. An HTTP proxy (`http://`, `https://`) is refused because cURL gives it the hostname and the proxy resolves it again on its own; `socks5h://` and `socks4a://` delegate resolution the same way, and a value with no scheme is refused as well.

## Authoring AI metadata as one operation contract

This section is the mechanics. The editorial contract — which fact belongs in which
attribute, what a finished operation looks like, and how to verify one — is
[`docs/ai-metadata-authoring.md`](docs/ai-metadata-authoring.md), written to be handed
to a coding assistant verbatim when you ask it to document an endpoint.

All six attributes target controller classes and controller methods. Put shared guidance on the class and operation-specific guidance on the method.

`AiExample`, `AiPitfall`, and `AiChangelog` are repeatable. `AiHint`, `AiTool`, and `ApiFeature` are not repeatable on the same target. Their exact constructors are:

```php
new AiHint(string $hint)

new AiPitfall(string $text, int $order = 0)

new AiChangelog(string $date, string $summary, bool $breaking = false)

new AiExample(string $name, array $request = [], array $response = [])

new AiTool(
    bool $enabled = true,
    ?string $name = null,
    ?string $description = null,
)

new ApiFeature(
    ?string $auth = null,
    ?array $scopes = null,
    ?int $rateLimit = null,
    ?string $rateLimitPer = null,
    ?bool $deprecated = null,
    ?string $stability = null,
)
```

Class metadata is read before method metadata. Examples are emitted class first and then method. Pitfalls are collected in that order and then stably sorted by `order`. Changelog entries are collected in that order and then sorted newest first when `date` is a valid `Y-m-d`; malformed dates remain visible at the end. For `AiHint` and `AiTool`, a method instance replaces the class instance. `ApiFeature` begins with facts derived from route middleware, applies the class instance field by field, and then applies the method instance field by field; a `null` field leaves the earlier value unchanged.

Here is one endpoint using the attributes as a single integration contract:

```php
<?php

declare(strict_types=1);

namespace App\Http\Controllers;

use Lvntr\ApiDock\Attributes\AiChangelog;
use Lvntr\ApiDock\Attributes\AiExample;
use Lvntr\ApiDock\Attributes\AiHint;
use Lvntr\ApiDock\Attributes\AiPitfall;
use Lvntr\ApiDock\Attributes\AiTool;
use Lvntr\ApiDock\Attributes\ApiFeature;

#[AiPitfall('Resource IDs are case-sensitive.', order: 10)]
#[AiTool(name: 'inspect_resource', description: 'Inspect one API resource.')]
#[ApiFeature(
    auth: 'sanctum',
    scopes: ['resources:read'],
    rateLimit: 60,
    rateLimitPer: 'minute',
    stability: 'stable',
)]
final class ResourceController
{
    /** Inspect a resource. */
    #[AiHint('Use the returned ETag for the next conditional request.')]
    #[AiPitfall('A missing resource returns 404, not an empty object.', order: 20)]
    #[AiExample(
        name: 'Ready resource',
        request: ['id' => 'res_42'],
        response: ['id' => 'res_42', 'status' => 'ready'],
    )]
    #[AiChangelog('2026-08-20', 'Added the status field to the response.')]
    #[ApiFeature(deprecated: false)]
    public function show(string $id): array
    {
        return ['id' => $id, 'status' => 'ready'];
    }
}
```

Assuming the route is `GET /api/resources/{id}`, Scramble supplies the ordinary OpenAPI operation and API Dock adds this vendor-extension block:

```json
{
    "x-ai-hint": "Use the returned ETag for the next conditional request.",
    "x-ai-pitfalls": [
        {"order": 10, "text": "Resource IDs are case-sensitive."},
        {"order": 20, "text": "A missing resource returns 404, not an empty object."}
    ],
    "x-ai-examples": [
        {
            "name": "Ready resource",
            "request": {"id": "res_42"},
            "response": {"id": "res_42", "status": "ready"}
        }
    ],
    "x-ai-tool": {
        "enabled": true,
        "name": "inspect_resource",
        "description": "Inspect one API resource."
    },
    "x-api-dock-changelog": [
        {
            "date": "2026-08-20",
            "summary": "Added the status field to the response.",
            "breaking": false
        }
    ],
    "x-api-dock-features": {
        "auth": "sanctum",
        "scopes": ["resources:read"],
        "rate_limit": {"limit": 60, "per": "minute"},
        "deprecated": false,
        "stability": "stable"
    }
}
```

For an OpenAPI path parameter named `id` with schema `{ "type": "string" }`, the MCP exporter produces this tool definition. An explicit `AiTool` description takes precedence over the operation summary and hint; pitfalls are appended to it.

```json
{
    "name": "inspect_resource",
    "description": "Inspect one API resource.\n\nPitfalls:\n1. Resource IDs are case-sensitive.\n2. A missing resource returns 404, not an empty object.",
    "inputSchema": {
        "type": "object",
        "properties": {
            "id": {"type": "string"}
        },
        "required": ["id"]
    }
}
```

The corresponding `llms.txt` operation contains the Scramble summary, AI hint, ordered pitfalls, authentication line, parameters, request body, responses, examples when enabled, and human changelog. A shortened excerpt is:

```text
### GET /api/resources/{id}

Inspect a resource.

**AI hint:** Use the returned ETag for the next conditional request.

#### Pitfalls

1. Resource IDs are case-sensitive.
2. A missing resource returns 404, not an empty object.

**Authentication:** Required (sanctum)

#### Examples

##### Ready resource
...

#### Changelog

- 2026-08-20 — Added the status field to the response.
```

`x-api-dock-features.auth` carries the authentication driver name (`sanctum`) rather than a boolean; the exporter renders any non-null value as required and names the driver in parentheses. An operation with no guard renders `**Authentication:** Not required`.

These values are also the ingredients of an operation's agent prompt block: current summary and schema, `AiHint`, ordered `AiPitfall` entries, examples, feature requirements, and the human changelog. The Vue `AiPanel` composes exactly that block and offers it for copying; `api-dock:export` produces the same content as MCP tool definitions and `llms.txt` for consumption outside the browser.

The snapshot diff and `AiChangelog` deliberately serve different readers. The snapshot diff is the machine-generated delta between OpenAPI versions. `AiChangelog` is a hand-maintained record for the human integrating against the API. Keep both; one does not replace the other.

## Console commands

### Teach this project's coding agents the authoring rules

```text
api-dock:agent-guide
    --file=   Instruction file to write, relative to the project root (repeatable)
    --print   Write the block to output instead of to a file
```

Run this once after installing. It writes a short, marker-delimited block into the
instruction files coding agents already read on their own — `AGENTS.md`, and
`CLAUDE.md` or `GEMINI.md` when the project keeps them — pointing at
[`docs/ai-metadata-authoring.md`](docs/ai-metadata-authoring.md) inside `vendor/`.
From then on "document this endpoint" carries the rules with it and nobody has to
restate them per session. Without `--file`, every one of those files that already exists is updated; when
none exists, `AGENTS.md` is created. Re-running replaces the block in place rather
than adding a second copy, so it is safe after every upgrade. Nothing outside the
markers is touched.

### Store or check a snapshot

```text
api-dock:sync
    --check  Exit with code 1 when the snapshot is missing/empty or breaking changes exist, without writing
    --api=   Scramble API name to inspect (defaults to api-dock.scramble_api)
```

Without `--check`, the command compares the generated document with `snapshot.path`, prints changes grouped as breaking, additive, and cosmetic, writes the new snapshot, and exits 0. With `--check`, it never writes the snapshot: it exits 1 when `snapshot.path` is missing or empty (`{}`), or when at least one breaking change exists, and 0 otherwise.

Use it as a CI gate:

```yaml
- name: Reject breaking API changes
  run: php artisan api-dock:sync --check
```

The committed baseline at `snapshot.path` must already be available in the CI checkout for this comparison to be meaningful.

### Inspect a diff

```text
api-dock:diff
    --json  Emit the structured diff as JSON
```

The command compares the generated document with the stored snapshot and never writes it. Human output is grouped by severity. `--json` emits one object with this shape:

```json
{
    "has_breaking": true,
    "changes": [
        {
            "severity": "breaking",
            "path": "/api/resources/{id}",
            "operation": "get",
            "type": "response_property_removed",
            "description": "..."
        }
    ]
}
```

`operation` can be `null` for a document- or component-level change. The command exits 0 even when the result contains breaking changes; use `sync --check` for gating.

### Audit contract integrity and AI metadata

```text
api-dock:audit
    --strict  Exit with code 1 when warnings are present as well as errors
    --json    Emit the audit report as JSON
```

Audits every documented operation for contract errors (dangling `#/components/...` references, duplicate `operationId` or explicit `AiTool` names, malformed `AiChangelog` dates, and `#[AiExample]` request or response payloads that have drifted from the operation's schemas) and editorial warnings (missing summary, `#[AiHint]`, `#[AiExample]`, or `2xx` JSON response schema). Exits 1 on any error, or on warnings when `--strict` is passed.

### Serve live MCP tools over STDIO

```text
api-dock:mcp-serve
    --read-only  Expose and execute only safe read operations (GET and HEAD)
    --header=    Default HTTP header ("Name: Value") sent with every tool call (repeatable)
    --act-as=    Authenticatable user ID to impersonate on in-process calls (local/testing only)
    --guard=     Auth guard used with --act-as (defaults to auth.defaults.guard)
    --api=       Scramble API name to serve (defaults to api-dock.scramble_api)
```

Runs a JSON-RPC 2.0 Model Context Protocol server over `STDIN`/`STDOUT`. Tool schemas come straight from `McpToolExporter`, MCP `resources` expose `apidock://llms.txt`, `apidock://openapi.json`, `apidock://audit.json`, `apidock://diff.json`, `apidock://types.d.ts`, and `apidock://models/{name}`, and `tools/call` dispatches in-process against Laravel's HTTP kernel while discarding stray output buffering so `STDOUT` stays clean JSON-RPC. Pass a bearer credential through the `API_DOCK_MCP_TOKEN` environment variable rather than CLI flags so it never appears in the process list, or use `--act-as` during local development (refused outside `local` and `testing`).

### Cache or clear the HTTP specification

```text
api-dock:cache
    --api=  Scramble API name to cache (defaults to all configured APIs)
api-dock:clear
    --api=  Scramble API name whose cache file should be cleared (defaults to all configured APIs)
```

Writes or removes the compiled OpenAPI document at `cache.path` (`bootstrap/cache/api-dock.json` by default) and hooks into Laravel's `php artisan optimize` and `php artisan optimize:clear` lifecycle. Cached documents automatically adapt `APP_URL`-derived server origins (including subdirectory base paths) to the active HTTP request host and invalidate automatically when the registered route fingerprint changes (compatible with `php artisan route:cache`). Only `/api-dock/spec` and `/api-dock/diff` read this cache; Artisan commands (`sync`, `diff`, `audit`, `export`, `mcp-serve`) always inspect live code.

### Export artifacts

```text
api-dock:export
    --mcp         Write MCP tool definitions
    --llms        Write the llms.txt bundle
    --openapi     Write the generated OpenAPI document
    --typescript  Write TypeScript declarations (api-types.d.ts)
    --api=        Scramble API name to export (defaults to api-dock.scramble_api)
    --output=     Override the export directory
```

Select one or more format flags in the same invocation. Files are named `mcp-tools.json`, `llms.txt`, `openapi.json`, and `api-types.d.ts`. Without `--output=`, they are written under `ai.export_path` (or `<ai.export_path>/<api>` for a non-default `--api`). The command exits 0 on success and 1 when no format is selected or an export fails.

```bash
php artisan api-dock:export --mcp --llms --openapi --typescript
php artisan api-dock:export --mcp --output=storage/app/agent-contracts
```

### Verify live feature tests against the OpenAPI contract

Every `Illuminate\Testing\TestResponse` receives an `assertMatchesApiDockContract()` macro (and `Lvntr\ApiDock\Testing\AssertsApiDockContract` provides `$this->assertMatchesApiDockContract($response)` for explicit trait usage):

```php
$this->getJson('/api/resources/res_42')
    ->assertOk()
    ->assertMatchesApiDockContract();
```

The assertion resolves the request's `(method, path)` against the generated OpenAPI document, verifies that the returned HTTP status code and request/response media types are documented, and validates the response body (including `streamJson` and schemaless responses) plus `2xx` JSON, form-encoded, and multipart request payloads against the declared schema.

## Try-it security contract

The try-it proxy is enabled by default so the panel works out of the box, and its reach is bounded by the empty `try_it.allowed_hosts`: this application's own host and nothing else. Widening that list, and leaving `middleware` open enough for anonymous visitors to reach the panel, are both deliberate operator decisions — set `api-dock.try_it.enabled` to `false` to close the proxy outright.

**This application's own host needs no allowlist entry.** The self host comes from the host in `APP_URL` (`config('app.url')`), and any subdomain of it is covered automatically. If this application answers on any other domain, list that bare hostname in `try_it.self_hosts`. A subdomain of a `self_hosts` entry also counts as self, but its parent domain does not. Entries are lowercased and trimmed, with a trailing dot removed; empty entries, malformed hostnames, leading-dot forms such as `.example.com`, and address literals in any spelling (`127.0.0.1`, `127.1`, `2130706433`, `0x7f000001`) are ignored.

A self host bypasses `try_it.allowed_hosts`, the internal-service host list, and the private-address check after DNS resolution. Use `self_hosts` only for domains of this application — never for a foreign host or an internal service name. Use `allowed_hosts` for foreign hosts.

**Upgrade note:** the proxy no longer trusts the incoming `Host` header when deciding what is self. After upgrading, a deployment whose `APP_URL` does not match the domain it is served on receives a 422 when trying its own API until `APP_URL` is corrected or that served domain is added to `try_it.self_hosts`.

The host allowlist governs **foreign** hosts only, and is deny-by-default: an empty `allowed_hosts` denies every one of them. Bare entries are exact host names. A leading dot, such as `.example.com`, accepts that site and its subdomains — both `example.com` and `api.example.com` — the way a cookie domain does. It never accepts a near miss: `evil-example.com` and `example.com.attacker.test` are denied by both forms.

Only HTTP and HTTPS URLs are accepted. URLs carrying authority credentials, malformed hosts, conventionally internal host names, and internal DNS suffixes are rejected. After DNS resolution, every address is checked against private, loopback, link-local, shared, unspecified, documentation, benchmark, multicast, reserved, and cloud-metadata-relevant IPv4 and IPv6 ranges. Every resolved address must pass. The checked addresses are pinned with cURL for the actual connection, closing the DNS-rebinding window between validation and connection. Redirects are not followed.

By default, credentials are scoped to the current Laravel session, and they are stored in it: the profile list lives in the session payload under `api-dock.try-it.profiles`, encrypted with the application's encrypter. There is no separate expiry to configure and none to get wrong — a profile lasts exactly as long as the session that created it, and logging out, which invalidates the session, takes every stored credential with it.

Turning on `try_it.profile_persistence.enabled` replaces that with a second mode: the profile list moves to the cache, keyed by the authenticated user id (namespaced by the resolved auth guard, so two different guards or providers can never collide on the same numeric id — see `key_namespace` above for a tenant-per-database app that needs a further namespace) and still encrypted the same way. A cache write that fails outright (a `null` store, a driver error) raises instead of reporting success, since a saved-but-not-really-saved credential is a worse outcome than a visible error. In this mode a profile does **not** die with the session — logging out does not delete it, only an explicit `forget()`/delete or the configured `ttl_minutes` does — and it is shared live across every concurrent session of that user, not just a later re-login. This is a deliberate, opt-in trade-off; see [Configuration reference](#configuration-reference) for the two config keys and their defaults (`false` / 30 days) before turning it on. A profile also carries `server_variables`, the values substituted into a server template; that map is ordinary non-secret data and is returned in the clear like `base_url`, so a credential must never be put in it. Profile list and lookup responses omit the ciphertext and plaintext; they return only profile metadata and `credential_hint`, which is `****` for credentials of eight characters or fewer and `****` plus the last four characters otherwise. The outbound request path is the only code path that decrypts a credential. Reads never return a usable credential to the browser, so the panel does not regain one after profile creation. The browser keeps two stores, both bound to the current account so a different user on the same browser starts empty. The selected profile id, selected server, server variable values and plain base URL — all non-secret — live under `api-dock:try-it` in `localStorage`. The form values the reader typed per operation live under `api-dock:try-it-draft` in `sessionStorage`, so they survive a reload but are gone when the tab closes. Before a draft is stored, every header parameter is dropped, and so is any parameter detected as sensitive (a `password` format, `writeOnly`, a declared API-key name, or a credential-like name such as `password` or `client_secret`); a request body keeps its other fields and stores every such field empty, so a restored login form has only the password left to retype. A response that returns a token (`access_token`, `token`, `plainTextToken`, …) to a request whose body sent such a field — a login, a register, a refresh — is saved as a bearer profile and selected automatically, replacing the profile the previous save of the same operation created for the same target (base URL and server variables), which the store reports in the `replaced` list of the `POST /api-dock/try-it/profiles` response — a profile saved by 0.0.9 carries no `source` and is never replaced, so delete it manually; a token in any other response is only offered through the key button in the response header. Neither store ever holds a credential, a credential header value, or a `credential_hint`. Detection is name-based, so a secret in an unrecognised field can still reach the tab-scoped draft — avoid typing a live secret into the form on a shared browser. One consequence is worth stating plainly: with the `cookie` session driver the whole session payload lives in the reader's browser, so the encrypted profile travels with it. Use a server-side session driver — `database`, `redis`, `file` — if you enable the try-it proxy.

**Multipart uploads.** For a `multipart/form-data` body the panel sends `body_type: multipart` with `form_fields` and `form_files` in the JSON request; each file travels base64-encoded in `data`, and the server builds the multipart body. `try_it.max_request_bytes` applies to the built multipart body, base64 overhead excluded, so uploads need a raised cap, for example `'try_it' => ['max_request_bytes' => 5 * 1024 * 1024]` in `config/api-dock.php`. A field `name`, file `name` or `filename` containing CR, LF, a double quote, a backslash or NUL is rejected with 422, as is a `content_type` that is not a plain `type/subtype`.

Response bodies are capped at `try_it.max_response_bytes`. Content beyond the cap is discarded, the returned body is truncated to the cap, and the response carries `truncated: true`; the proxy does not buffer an unbounded body. Hop-by-hop headers, cookies, forwarding headers, CSRF headers, proxy-prefixed headers, and browser `Sec-*` headers are stripped in both directions.

Enabling this feature means your Laravel server will make outbound HTTP requests to allowlisted hosts on behalf of anyone who can reach the documentation route. Leave it disabled in production unless that behavior is required. When it is required, restrict the documentation surface itself with `middleware`, for example with the application's authentication and authorization middleware, and keep the host and method lists as narrow as possible.

## Try-it server variables

OpenAPI `servers[].variables` are intended to reach the panel as one control per variable: an enum can be presented as a select and other variables as text inputs, with the declared default prefilled. The client sends the untouched server template, supplied values, and variable `enum`/`default` specifications to the backend. Substitution happens server-side. The client makes no allow or deny decision.

The server rejects a variable value containing any of `/`, `\`, `@`, `:`, `?`, `#`, `[`, `]`, whitespace, or ASCII control characters. It repeats percent-decoding before checking, so encoded separators such as `%2F` and nested forms such as `%252F` are also rejected. Values encoded too deeply to validate within five passes are rejected. It also rejects a value outside a non-empty declared `enum`, a variable with neither a supplied non-empty value nor a `default`, and a template that still contains an unsubstituted `{placeholder}`. Accepted values are inserted with `rawurlencode`; the final URL still passes the full scheme, host, allowlist, DNS, and address-range checks.


## AI integration

Generate artifacts with `php artisan api-dock:export --mcp --llms`. Give `llms.txt` to a model as API context when it needs a readable operation catalogue; it groups operations by their first tag and includes parameters, JSON request and response schemas, hints, pitfalls, optional examples, and changelog entries. Give `mcp-tools.json` to an MCP host that accepts tool definitions with `name`, `description`, and JSON Schema `inputSchema` fields.

The MCP `inputSchema` merges path, query, and header parameters, followed by top-level properties from an `application/json`, `+json`, `application/x-www-form-urlencoded`, or `multipart/form-data` request body. An operation whose `multipart/form-data` body contains a file field (`format: binary`, or `contentMediaType` without `contentEncoding`) is not exported: a JSON tool argument cannot carry a file part. Local `#/components/...` parameter and schema references are resolved. Path parameters are always required; other parameter and body requirements follow OpenAPI. When names collide, the first property keeps its name and the later property receives a deterministic source prefix: `query_id`, `header_id`, or `body_id`. A further collision appends `_2`, then `_3`, and so on. The renamed property's description records its source.

Tool names use the first available value: `AiTool::$name`, OpenAPI `operationId`, or a lower-case `method_path` fallback. `AiTool(enabled: false)` always excludes an operation. With `ai.mcp_opt_in` enabled, an operation must explicitly carry `AiTool(enabled: true)`.

| Extension | Location and shape | Meaning |
| --- | --- | --- |
| `x-ai-hint` | Operation: `string` | Current model-facing guidance. A method hint replaces a class hint. |
| `x-ai-pitfalls` | Operation: list of `{order: int, text: string}` | Ordered integration hazards. MCP appends their text to the tool description; `llms.txt` renders a numbered section. |
| `x-ai-examples` | Operation: list of `{name: string, request: object/array, response: object/array}` | Named request/response pairs. `ai.include_examples` controls their inclusion in `llms.txt`. |
| `x-ai-tool` | Operation: `{enabled: bool, name: string|null, description: string|null}` | MCP inclusion, tool-name override, and description override. |
| `x-api-dock-features` | Operation: `{auth: string|null, scopes: string[], rate_limit: {limit: int, per: string}|null, deprecated: bool, stability: string|null}` | Authentication, authorization scopes, rate limit, deprecation, and stability derived from middleware and overridden by `ApiFeature`. |
| `x-api-dock-changelog` | Operation: list of `{date: string, summary: string, breaking: bool}` | Human-maintained integration history, newest valid date first. |
| `x-api-dock` | Document: `{version: string}` | API Dock package metadata. The current package fallback version is `dev`. |

The exporters consume the generated OpenAPI document; they do not inspect controller attributes directly. This keeps OpenAPI as the shared contract among the documentation UI, snapshots, MCP tools, and `llms.txt`.

## Attribution and license

API Dock is built on [`dedoc/scramble`](https://github.com/dedoc/scramble), which is distributed under the MIT License. API Dock is also distributed under the MIT License; see [LICENSE](LICENSE).

Scramble Pro is not a dependency.

API Dock is written and maintained by Levent Acar — [lvntr.dev](https://lvntr.dev).
