<?php

declare(strict_types=1);

use Illuminate\Http\Request;
use Illuminate\Support\Facades\Gate;
use Illuminate\Support\Facades\Route;
use Lvntr\ApiDock\Http\Middleware\ApiDockAccess;
use Lvntr\ApiDock\Support\DocumentGenerator;
use Lvntr\ApiDock\Support\OpenApiSnapshot;
use Lvntr\ApiDock\Support\SpecCache;

beforeEach(function (): void {
    $tempDir = sys_get_temp_dir().'/api-dock-test-'.bin2hex(random_bytes(6));
    mkdir($tempDir, 0777, true);

    $this->cacheFile = $tempDir.'/spec.cache.json';
    $this->snapshotFile = $tempDir.'/openapi.snapshot.json';

    config()->set('api-dock.cache.path', $this->cacheFile);
    config()->set('api-dock.snapshot.path', $this->snapshotFile);
});

afterEach(function (): void {
    foreach ([$this->cacheFile ?? null, $this->snapshotFile ?? null] as $file) {
        if (is_string($file) && is_file($file)) {
            @unlink($file);
            @rmdir(dirname($file));
        }
    }
});

it('caches and clears the OpenAPI document while keeping CLI diff against live code', function (): void {
    $this->artisan('api-dock:cache')->assertExitCode(0);

    expect(SpecCache::fromConfig()->exists())->toBeTrue();

    // Stamp a marker into the cache file to prove `/api-dock/spec` serves it
    // without re-running Scramble, while `api-dock:clear` restores live generation.
    $cached = SpecCache::fromConfig()->read();
    expect($cached)->toBeArray();

    $cached['info']['title'] = 'Served From Cache';
    SpecCache::fromConfig()->write($cached);

    $this->getJson('/api-dock/spec')
        ->assertOk()
        ->assertJsonPath('info.title', 'Served From Cache');

    $this->artisan('api-dock:clear')->assertExitCode(0);

    expect(SpecCache::fromConfig()->exists())->toBeFalse();

    $liveTitle = $this->getJson('/api-dock/spec')->assertOk()->json('info.title');
    expect($liveTitle)->not->toBe('Served From Cache');
});

it('reports has_snapshot=false from /api-dock/diff when no snapshot has been stored yet', function (): void {
    $this->getJson('/api-dock/diff')
        ->assertOk()
        ->assertExactJson([
            'has_snapshot' => false,
            'has_breaking' => false,
            'changes' => [],
        ]);
});

it('returns live contract differences against the stored snapshot from /api-dock/diff', function (): void {
    $baseline = app(DocumentGenerator::class)();
    $baseline['paths']['/legacy-removed'] = [
        'get' => [
            'summary' => 'Old endpoint that was deleted.',
            'responses' => ['200' => ['description' => 'OK']],
        ],
    ];

    OpenApiSnapshot::fromConfig()->write($baseline);

    $response = $this->getJson('/api-dock/diff')->assertOk();

    expect($response->json('has_snapshot'))->toBeTrue()
        ->and($response->json('has_breaking'))->toBeTrue()
        ->and(collect($response->json('changes'))->pluck('type')->all())
        ->toContain('operation_removed');
});

it('fails safely without disclosing filesystem paths when the snapshot file is corrupt', function (): void {
    file_put_contents($this->snapshotFile, '{corrupt-json');

    $response = $this->getJson('/api-dock/diff')->assertStatus(422);

    expect((string) $response->getContent())
        ->not->toContain($this->snapshotFile)
        ->toContain('The stored OpenAPI snapshot could not be read.');
});

it('gates /api-dock/diff behind enabled and viewApiDock like every other package route', function (): void {
    config()->set('api-dock.gate.enabled', true);
    Gate::define(ApiDockAccess::ABILITY, static fn ($user = null): bool => false);

    $this->getJson('/api-dock/diff')->assertNotFound();

    config()->set('api-dock.gate.enabled', false);
    config()->set('api-dock.enabled', false);

    $this->getJson('/api-dock/diff')->assertNotFound();
});

it('preserves empty {} schemas, adapts CLI APP_URL to the active tenant host, and invalidates when routes change', function (): void {
    config()->set('app.url', 'http://central.test');

    $doc = app(DocumentGenerator::class)();
    $doc['components']['schemas']['AnyPayload'] = new stdClass;
    $doc['servers'] = [['url' => 'http://central.test/api']];
    SpecCache::fromConfig()->write($doc);

    // 1. Empty `{}` schema must remain `{}` over HTTP (never `[]`) and server origin adapts to tenant request host.
    $tenantResponse = $this->getJson('https://tenant.test/api-dock/spec')->assertOk();
    expect((string) $tenantResponse->getContent())->toContain('"AnyPayload":{}')
        ->and($tenantResponse->json('servers.0.url'))->toBe('https://tenant.test/api');

    // 2. Adding a new route invalidates the cached spec automatically via route fingerprint.
    Route::get('/api/cache-bust-probe', static fn (): array => ['ok' => true]);

    $regenerated = $this->getJson('https://tenant.test/api-dock/spec')->assertOk();
    expect($regenerated->json('paths'))->toHaveKey('/cache-bust-probe');
});

it('does not report false breaking server_changed when /api-dock/diff is opened from another host', function (): void {
    config()->set('app.url', 'http://localhost');

    $baseline = app(DocumentGenerator::class)();
    $baseline['servers'] = [['url' => 'http://localhost/api']];
    OpenApiSnapshot::fromConfig()->write($baseline);

    $diffFromOtherHost = $this->getJson('https://panel.staging.test/api-dock/diff')->assertOk();
    expect($diffFromOtherHost->json('has_snapshot'))->toBeTrue()
        ->and($diffFromOtherHost->json('has_breaking'))->toBeFalse()
        ->and($diffFromOtherHost->json('changes'))->toBe([]);
});

it('keeps cached spec valid across route:cache generated:: names and avoids /sub/sub duplication under subdirectory APP_URL', function (): void {
    // 1. Unnamed route compiled by `route:cache` gets a `generated::...` name: cache must still hit!
    $unnamedRoute = Route::get('/api/unnamed-cache-probe', static fn (): array => ['ok' => true]);
    $doc = app(DocumentGenerator::class)();
    $doc['info']['title'] = 'Cached Across Route Compile';
    config()->set('app.url', 'http://central.test/sub');
    $doc['servers'] = [['url' => 'http://central.test/sub/api']];
    SpecCache::fromConfig()->write($doc);

    $unnamedRoute->name('generated::AbCdEf1234567890');
    app('router')->getRoutes()->refreshNameLookups();

    expect(SpecCache::fromConfig()->read())->not->toBeNull()
        ->and(SpecCache::fromConfig()->read()['info']['title'] ?? null)->toBe('Cached Across Route Compile');

    // 2. Request mounted under `/sub` (`SCRIPT_NAME = /sub/index.php`) rewrites server to `https://tenant.test/sub/api` (never `/sub/sub/api`).
    $subRequest = Request::create(
        'https://tenant.test/sub/api-dock/spec',
        'GET',
        [],
        [],
        [],
        [
            'SCRIPT_NAME' => '/sub/index.php',
            'SCRIPT_FILENAME' => '/var/www/html/sub/index.php',
        ],
    );
    $adapted = SpecCache::fromConfig()->readOrGenerateForRequest(app(DocumentGenerator::class), $subRequest);

    expect($adapted['servers'][0]['url'] ?? null)->toBe('https://tenant.test/sub/api');
});

it('serves a cached numeric-keyed object as an object and still diffs it to zero against its own snapshot', function (): void {
    $doc = app(DocumentGenerator::class)();
    $doc['components']['schemas']['Buckets'] = [
        'type' => 'object',
        'example' => (object) ['0' => 'first'],
        'x-list' => ['first'],
    ];
    SpecCache::fromConfig()->write($doc);
    OpenApiSnapshot::fromConfig()->write($doc);

    $served = (string) $this->getJson('/api-dock/spec')->assertOk()->getContent();
    expect($served)->toContain('"example":{"0":"first"}')
        ->toContain('"x-list":["first"]');

    $this->getJson('/api-dock/diff')
        ->assertOk()
        ->assertJsonPath('has_snapshot', true)
        ->assertJsonPath('changes', []);
});
