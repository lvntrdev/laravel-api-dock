<?php

declare(strict_types=1);

use Composer\Autoload\ClassLoader;
use Illuminate\Auth\GenericUser;
use Illuminate\Cache\ApcStore;
use Illuminate\Cache\ApcWrapper;
use Illuminate\Contracts\Auth\Authenticatable;
use Illuminate\Routing\Route;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Gate;
use Illuminate\Support\Facades\Session;
use Illuminate\Support\ServiceProvider;
use Lvntr\ApiDock\ApiDockServiceProvider;
use Lvntr\ApiDock\Http\Middleware\ApiDockAccess;
use Lvntr\ApiDock\Tests\TestCase;

/**
 * Re-run the provider's boot-time gate registration against the config in effect now.
 *
 * The provider already ran it once during boot, when `gate.enabled` was still false.
 * These tests need the branch as it behaves for an application that boots with the gate
 * turned on, and Testbench fixes the environment before the provider boots, so the
 * private hook is invoked directly rather than rebooting the whole package (which would
 * re-register its routes).
 */
function bootGateDefault(): void
{
    $provider = app()->getProvider(ApiDockServiceProvider::class);

    (new ReflectionMethod(ApiDockServiceProvider::class, 'registerDefaultAccessGate'))
        ->invoke($provider);
}

it('boots the package provider and exposes its configuration', function (): void {
    expect(app()->getProvider(ApiDockServiceProvider::class))
        ->toBeInstanceOf(ApiDockServiceProvider::class)
        ->and(config('api-dock.route_prefix'))->toBe('api-dock')
        // On out of the box, but reaching this application's own host only: the
        // empty allowlist is what keeps the shipped default from being an open proxy.
        ->and(config('api-dock.try_it.enabled'))->toBeTrue()
        ->and(config('api-dock.try_it.allowed_hosts'))->toBe([]);

    $publishPaths = ServiceProvider::pathsToPublish(
        ApiDockServiceProvider::class,
        'api-dock-config',
    );

    expect($publishPaths)
        ->not->toBeEmpty()
        ->and(array_values($publishPaths))->toContain(config_path('api-dock.php'));
});

it('resolves classes under both the current and the old namespace spelling', function (): void {
    // class_exists() alone cannot prove the BC prefix: PHP class names are case-insensitive,
    // so a class already loaded under one spelling answers for the other. Ask the Composer
    // loader directly, with a class that has no reason to be loaded yet.
    $loader = array_values(ClassLoader::getRegisteredLoaders())[0];

    expect($loader->findFile('LvntR\ApiDock\Attributes\AiPitfall'))
        ->toBeString()
        ->toBe($loader->findFile('Lvntr\ApiDock\Attributes\AiPitfall'))
        ->and(class_exists('LvntR\ApiDock\ApiDockServiceProvider'))->toBeTrue()
        ->and(class_exists('Lvntr\ApiDock\ApiDockServiceProvider'))->toBeTrue();
});

it('resolves the old namespace spelling under a classmap-authoritative loader', function (): void {
    // A fresh process, so nothing is loaded yet: the loader sees only the classmap, which
    // lists the declared `Lvntr` spelling, exactly as `--classmap-authoritative` builds it.
    $script = sprintf(<<<'PHP'
        require %s;
        foreach (Composer\Autoload\ClassLoader::getRegisteredLoaders() as $loader) {
            $loader->addClassMap(['Lvntr\ApiDock\Attributes\AiPitfall' => %s]);
            $loader->setClassMapAuthoritative(true);
        }
        echo class_exists('LvntR\ApiDock\Attributes\AiPitfall') ? 'resolved' : 'missing';
        PHP,
        var_export(dirname(__DIR__, 2).'/vendor/autoload.php', true),
        var_export(dirname(__DIR__, 2).'/src/Attributes/AiPitfall.php', true),
    );

    expect(shell_exec(escapeshellarg(PHP_BINARY).' -r '.escapeshellarg($script)))->toBe('resolved');
});

it('returns the generated OpenAPI document for a fixture route', function (): void {
    $response = $this->getJson('/api-dock/spec');

    $response
        ->assertOk()
        ->assertHeader('content-type', 'application/json')
        ->assertJsonStructure([
            'openapi',
            'info' => ['title', 'version'],
            'paths',
        ]);

    $paths = $response->json('paths');

    expect($response->json('openapi'))
        ->toBeString()
        ->toStartWith('3.')
        ->and($paths['/fixture/{id}']['get'] ?? null)
        ->toBeArray();
});

it('hides the spec route when API Dock is disabled', function (): void {
    config()->set('api-dock.enabled', false);

    $this->getJson('/api-dock/spec')->assertNotFound();
});

it('ships the access gate off, leaving the routes reachable and the host Gate untouched', function (): void {
    expect(config('api-dock.gate.enabled'))->toBeFalse()
        // While the feature is off the package must not put an ability into the host's
        // Gate at all: an application doing its own `Gate::has()` feature detection
        // should see exactly what it saw before this key existed.
        ->and(Gate::has(ApiDockAccess::ABILITY))->toBeFalse();

    $this->get('/api-dock')->assertOk();
    $this->getJson('/api-dock/spec')->assertOk();
    // Off means every route, including the try-it proxy, not merely the docs page. The
    // proxy's own validation (host allowlist, etc.) still applies past the gate, so a
    // non-404 status is what proves the gate itself let the request through.
    $tryItResponse = $this->postJson('/api-dock/try-it', ['method' => 'GET', 'url' => 'https://api.example.com/']);
    expect($tryItResponse->status())->not->toBe(404);
});

it('denies every route when the gate is on and nobody defined the ability', function (): void {
    config()->set('api-dock.gate.enabled', true);

    // Deliberately no ability registered: this is the operator who turned the gate on
    // and misspelled the name. It must deny, never wave the request through.
    expect(Gate::has(ApiDockAccess::ABILITY))->toBeFalse();

    $this->get('/api-dock')->assertNotFound();
    $this->getJson('/api-dock/spec')->assertNotFound();
    $this->postJson('/api-dock/try-it', ['method' => 'GET', 'url' => 'https://api.example.com/'])
        ->assertNotFound();
});

it('gates the try-it proxy and the credential endpoints, not only the panel', function (): void {
    config()->set('api-dock.gate.enabled', true);
    config()->set('api-dock.try_it.enabled', true);

    // The proxy is the outbound-request surface and the profile endpoints hold
    // credentials, so a gate that only covered the HTML panel would be decorative.
    $this->postJson('/api-dock/try-it', ['method' => 'GET', 'url' => 'https://api.example.com/'])
        ->assertNotFound();
    $this->getJson('/api-dock/try-it/profiles')->assertNotFound();
});

it('answers 404 rather than 403 when the ability denies', function (): void {
    config()->set('api-dock.gate.enabled', true);
    Gate::define(ApiDockAccess::ABILITY, static fn (?Authenticatable $user): bool => false);

    // 403 would confirm that API Dock is served here. 404 is what the package already
    // returns when it is disabled, so a refusal reveals nothing.
    $this->actingAs(new GenericUser(['id' => 1]))
        ->get('/api-dock')
        ->assertNotFound();

    // The denial covers the try-it proxy too, not only the docs page.
    $this->actingAs(new GenericUser(['id' => 1]))
        ->postJson('/api-dock/try-it', ['method' => 'GET', 'url' => 'https://api.example.com/'])
        ->assertNotFound();
});

it('lets an authorized user through when the ability passes', function (): void {
    config()->set('api-dock.gate.enabled', true);
    Gate::define(ApiDockAccess::ABILITY, static fn ($user): bool => $user->is_admin === true);

    $this->actingAs(new GenericUser(['id' => 1, 'is_admin' => true]))
        ->get('/api-dock')
        ->assertOk();

    $tryItResponse = $this->actingAs(new GenericUser(['id' => 1, 'is_admin' => true]))
        ->postJson('/api-dock/try-it', ['method' => 'GET', 'url' => 'https://api.example.com/']);
    expect($tryItResponse->status())->not->toBe(404);

    $this->actingAs(new GenericUser(['id' => 2, 'is_admin' => false]))
        ->getJson('/api-dock/spec')
        ->assertNotFound();
});

it('denies a guest unless the ability opts into one', function (): void {
    config()->set('api-dock.gate.enabled', true);
    // First parameter admits no null, which is how Laravel spells "authenticated only".
    Gate::define(ApiDockAccess::ABILITY, static fn ($user): bool => true);

    $this->get('/api-dock')->assertNotFound();

    // Opting in is the nullable parameter, and nothing else changes.
    Gate::define(ApiDockAccess::ABILITY, static fn (?Authenticatable $user): bool => true);

    $this->get('/api-dock')->assertOk();
});

it('registers a deny-all viewApiDock default when the application defined none', function (): void {
    config()->set('api-dock.gate.enabled', true);

    bootGateDefault();

    expect(Gate::has(ApiDockAccess::ABILITY))->toBeTrue()
        // Denies the guest it was resolved for, and an authenticated user alike.
        ->and(Gate::allows(ApiDockAccess::ABILITY))->toBeFalse()
        ->and(Gate::forUser(new GenericUser(['id' => 1]))->allows(ApiDockAccess::ABILITY))->toBeFalse();

    $this->actingAs(new GenericUser(['id' => 1]))->get('/api-dock')->assertNotFound();
});

it('never overwrites a viewApiDock ability the application already defined', function (): void {
    config()->set('api-dock.gate.enabled', true);

    // The reversed boot order: this provider listed after the host's own provider in
    // bootstrap/providers.php. Clobbering the definition here would lock out the very
    // admins it was written for.
    Gate::define(ApiDockAccess::ABILITY, static fn ($user): bool => true);

    bootGateDefault();

    $this->actingAs(new GenericUser(['id' => 1]))->get('/api-dock')->assertOk();
});

it('registers no ability at all while the gate is off', function (): void {
    bootGateDefault();

    expect(Gate::has(ApiDockAccess::ABILITY))->toBeFalse();

    $this->get('/api-dock')->assertOk();
});

it('renders the installed package version on the docs page', function (): void {
    $version = ApiDockServiceProvider::version();

    expect($version)->toBeString()->not->toBe('');

    // The panel reads the version off its own mount element; without the
    // attribute the footer silently falls back to `dev` on every install.
    $this->get('/api-dock')
        ->assertOk()
        ->assertSee('data-version="'.e($version).'"', false);
});

it('stamps the docs mount with a per-account identity that is not the user id', function (): void {
    // The browser stores try-it state per account, so it needs to tell one account
    // from another — and nothing more. A raw id would be a gratuitous disclosure,
    // and a shared stamp would let the next account read the previous one's history.
    $identityOf = function (?int $userId): string {
        $request = $userId === null
            ? $this->get('/api-dock')
            : $this->actingAs(new GenericUser(['id' => $userId]))->get('/api-dock');

        $matched = preg_match('/data-identity="([^"]*)"/', $request->assertOk()->getContent() ?: '', $matches);

        expect($matched)->toBe(1);

        return $matches[1];
    };

    expect($identityOf(null))->toBe('');
    expect($identityOf(1))->toMatch('/^[0-9a-f]{16}$/')
        ->not->toBe($identityOf(2));
});

/**
 * Every route the package registered, keyed by name.
 *
 * @return array<string, Route>
 */
function apiDockRoutes(): array
{
    $routes = [];

    foreach (app('router')->getRoutes()->getRoutes() as $route) {
        $name = (string) $route->getName();

        if (str_starts_with($name, 'api-dock.')) {
            $routes[$name] = $route;
        }
    }

    return $routes;
}

it('session-blocks every API Dock route for longer than an outbound try-it can run', function (): void {
    // Session-mode profiles are written back with the whole session: without the
    // lock, a try-it that started before a delete would restore the profile. The
    // lock must outlive that try-it, or the delete slips in while it still runs.
    $routes = apiDockRoutes();

    expect(array_keys($routes))->toContain(
        'api-dock.spec',
        'api-dock.try-it',
        'api-dock.try-it.profiles.index',
        'api-dock.try-it.profiles.store',
        'api-dock.try-it.profiles.destroy',
        'api-dock.docs',
    );

    $outbound = (int) config('api-dock.try_it.timeout') + (int) config('api-dock.try_it.connect_timeout');

    foreach ($routes as $name => $route) {
        expect($route->locksFor())->toBeInt()->toBeGreaterThan($outbound, $name)
            ->and($route->waitsFor())->toBeInt()->toBeGreaterThanOrEqual($route->locksFor(), $name);
    }
});

it('leaves the routes unblocked, and working, when the session lock store cannot lock', function (): void {
    // apc implements no lock(): a blocked route would make StartSession throw on
    // every request, so the package must not opt in on such a store.
    Cache::extend('no-locks', fn () => Cache::repository(new ApcStore(new ApcWrapper)));
    config()->set('cache.stores.no-locks', ['driver' => 'no-locks']);
    config()->set('session.block_store', 'no-locks');

    require dirname(__DIR__, 2).'/routes/api-dock.php';

    expect(apiDockRoutes())->not->toBeEmpty();

    foreach (apiDockRoutes() as $name => $route) {
        expect($route->locksFor())->toBeNull($name)
            ->and($route->waitsFor())->toBeNull($name);
    }

    $this->getJson('/api-dock/spec')->assertOk();
});

/** An obvious dummy: it must come back from no response body. */
const API_DOCK_SETUP_CREDENTIAL = 'dummy-setup-token-5678';

/**
 * One fixed session across requests, so the profile endpoints see one store.
 * Without the cookie every request starts a session of its own.
 */
function apiDockSetupProfileSession(TestCase $test): void
{
    config()->set('app.key', 'base64:'.base64_encode(str_repeat('a', 32)));
    app()->forgetInstance('encrypter');

    $test->withCredentials()->withUnencryptedCookie(Session::getName(), str_repeat('c', 40));
}

it('refuses a profile source it cannot store with a 422', function (mixed $source): void {
    apiDockSetupProfileSession($this);

    $response = $this->postJson('/api-dock/try-it/profiles', [
        'credential' => API_DOCK_SETUP_CREDENTIAL,
        'source' => $source,
    ]);

    $response->assertStatus(422)->assertJsonValidationErrors('source');

    expect((string) $response->getContent())->not->toContain(API_DOCK_SETUP_CREDENTIAL);

    $this->getJson('/api-dock/try-it/profiles')->assertOk()->assertJsonPath('profiles', []);
})->with([
    'longer than 255 characters' => [str_repeat('s', 256)],
    'not a string' => [['GET /users']],
]);

it('answers a source-scoped save with the ids it replaced, and lists every profile source', function (): void {
    apiDockSetupProfileSession($this);

    $auto = [
        'label' => 'Auto',
        'base_url' => 'https://api.example.com',
        'server_variables' => ['region' => 'eu'],
        'source' => str_repeat('s', 255),
    ];

    $first = $this->postJson('/api-dock/try-it/profiles', [...$auto, 'credential' => API_DOCK_SETUP_CREDENTIAL]);

    $first->assertCreated()
        ->assertJsonPath('profile.source', $auto['source'])
        ->assertJsonPath('replaced', []);

    // Same label and target, no source: a manual profile the flow must never take.
    $manual = $this->postJson('/api-dock/try-it/profiles', [
        ...$auto,
        'source' => null,
        'credential' => API_DOCK_SETUP_CREDENTIAL,
    ]);

    $manual->assertCreated()
        ->assertJsonPath('profile.source', '')
        ->assertJsonPath('replaced', []);

    $second = $this->postJson('/api-dock/try-it/profiles', [...$auto, 'credential' => API_DOCK_SETUP_CREDENTIAL.'-2']);

    $second->assertCreated()->assertJsonPath('replaced', [$first->json('profile.id')]);

    $index = $this->getJson('/api-dock/try-it/profiles');

    $index->assertOk()
        ->assertJsonPath('profiles.0.id', $manual->json('profile.id'))
        ->assertJsonPath('profiles.0.source', '')
        ->assertJsonPath('profiles.1.id', $second->json('profile.id'))
        ->assertJsonPath('profiles.1.source', $auto['source'])
        ->assertJsonCount(2, 'profiles');

    // A JSON list even when empty, never an object.
    expect((string) $first->getContent())->toContain('"replaced":[]');

    foreach ([$first, $manual, $second, $index] as $response) {
        expect((string) $response->getContent())->not->toContain(API_DOCK_SETUP_CREDENTIAL);
    }
});

// Guards B3 (replacement keyed by source and real target, not by the visible label): the
// report's scenario. A login against staging must not take the production profile that
// carries the same "Token from /login" label.
it('keeps a production profile when the same login runs against staging', function (): void {
    apiDockSetupProfileSession($this);

    $label = 'Token from /login';

    $production = $this->postJson('/api-dock/try-it/profiles', [
        'label' => $label,
        'base_url' => 'https://prod.example.com/api',
        'source' => 'post:/login',
        'credential' => API_DOCK_SETUP_CREDENTIAL,
    ]);
    $production->assertCreated();

    $staging = $this->postJson('/api-dock/try-it/profiles', [
        'label' => $label,
        'base_url' => 'https://staging.example.com/api',
        'source' => 'post:/login',
        'credential' => API_DOCK_SETUP_CREDENTIAL.'-2',
    ]);

    $staging->assertCreated()->assertJsonPath('replaced', []);

    $ids = collect($this->getJson('/api-dock/try-it/profiles')->assertOk()->json('profiles'))->pluck('id')->all();

    expect($ids)->toBe([$production->json('profile.id'), $staging->json('profile.id')]);
});

// Guards B3 (an automatic save never takes a profile without a source): a hand-made
// profile with the same label and target survives the automatic save that follows it.
it('leaves a manually created profile with the same label untouched', function (): void {
    apiDockSetupProfileSession($this);

    $shared = ['label' => 'Token from /login', 'base_url' => 'https://prod.example.com/api'];

    $manual = $this->postJson('/api-dock/try-it/profiles', [...$shared, 'credential' => API_DOCK_SETUP_CREDENTIAL]);
    $manual->assertCreated();

    $this->postJson('/api-dock/try-it/profiles', [...$shared, 'source' => 'post:/login', 'credential' => API_DOCK_SETUP_CREDENTIAL.'-2'])
        ->assertCreated()
        ->assertJsonPath('replaced', []);

    $this->postJson('/api-dock/try-it/profiles', [...$shared, 'source' => 'post:/login', 'credential' => API_DOCK_SETUP_CREDENTIAL.'-3'])
        ->assertCreated()
        ->assertJsonCount(1, 'replaced');

    $ids = collect($this->getJson('/api-dock/try-it/profiles')->assertOk()->json('profiles'))->pluck('id')->all();

    expect($ids)->toContain($manual->json('profile.id'))->toHaveCount(2);
});

it('namespaces the browser data-identity stamp by key_namespace across tenants sharing a user id', function (): void {
    $tenant = 'tenant-alpha';
    config()->set('api-dock.try_it.profile_persistence.key_namespace', static function () use (&$tenant): string {
        return $tenant;
    });

    $user = new GenericUser(['id' => 1]);

    $alphaHtml = $this->actingAs($user)->get('/api-dock')->assertOk()->getContent();
    preg_match('/data-identity="([^"]*)"/', (string) $alphaHtml, $alphaMatch);

    $tenant = 'tenant-beta';
    $betaHtml = $this->actingAs($user)->get('/api-dock')->assertOk()->getContent();
    preg_match('/data-identity="([^"]*)"/', (string) $betaHtml, $betaMatch);

    expect($alphaMatch[1] ?? '')->not->toBe('')
        ->and($betaMatch[1] ?? '')->not->toBe('')
        ->and($alphaMatch[1])->not->toBe($betaMatch[1]);
});
