<?php

declare(strict_types=1);

use Dedoc\Scramble\Configuration\OperationTransformers;
use Dedoc\Scramble\GeneratorConfig;
use Dedoc\Scramble\Scramble;
use Dedoc\Scramble\Support\Generator\MediaType;
use Dedoc\Scramble\Support\Generator\OpenApi;
use Dedoc\Scramble\Support\Generator\RequestBodyObject;
use Dedoc\Scramble\Support\Generator\Response;
use Dedoc\Scramble\Support\Generator\Schema;
use Dedoc\Scramble\Support\Generator\Types\ObjectType;
use Dedoc\Scramble\Support\Generator\Types\StringType;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response as HttpResponse;
use Illuminate\Routing\Route;
use Illuminate\Support\Facades\Route as RouteFacade;
use Illuminate\Testing\TestResponse;
use Lvntr\ApiDock\ApiDockServiceProvider;
use Lvntr\ApiDock\Attributes\AiHint;
use Lvntr\ApiDock\Extensions\AiMetadataOperationExtension;
use Lvntr\ApiDock\Support\SpecCache;
use Lvntr\ApiDock\Testing\AssertsApiDockContract;
use Lvntr\ApiDock\Testing\ContractAssertion;
use PHPUnit\Framework\AssertionFailedError;

uses(AssertsApiDockContract::class);

final class V2WidgetFixtureController
{
    /** Inspect a v2 widget. */
    #[AiHint('Prefer v2 widgets for multi-region payloads.')]
    public function show(string $id): array
    {
        return ['id' => $id, 'version' => 2];
    }
}

final class DriftingContractFixtureController
{
    /**
     * @return array{id: string, count: int}
     */
    public function valid(string $id): JsonResponse
    {
        return response()->json([
            'id' => $id,
            'count' => 3,
        ]);
    }

    /**
     * @return array{id: string, count: int}
     */
    public function broken(): JsonResponse
    {
        return response()->json([
            'id' => 'item_1',
            'count' => 'not-an-integer',
        ]);
    }

    /**
     * @return array{ok: bool}
     */
    public function undocumentedStatus(): JsonResponse
    {
        return response()->json(['ok' => false], 418);
    }

    /**
     * @return array{saved: string, qty: int}
     */
    public function storeForm(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'title' => ['required', 'string', 'min:3'],
            'qty' => ['required', 'integer', 'min:1'],
        ]);

        return response()->json([
            'saved' => (string) $validated['title'],
            'qty' => (int) $validated['qty'],
        ]);
    }
}

beforeEach(function (): void {
    ContractAssertion::clearCache();

    $tempDir = sys_get_temp_dir().'/api-dock-multi-'.bin2hex(random_bytes(6));
    mkdir($tempDir, 0777, true);

    $this->tempDir = $tempDir;
    config()->set('api-dock.cache.path', $tempDir.'/api-dock.json');
    config()->set('api-dock.snapshot.path', $tempDir.'/openapi.json');
    config()->set('api-dock.ai.export_path', $tempDir.'/exports');
});

afterEach(function (): void {
    ContractAssertion::clearCache();

    if (isset($this->tempDir) && is_string($this->tempDir) && is_dir($this->tempDir)) {
        $iterator = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($this->tempDir, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::CHILD_FIRST,
        );

        foreach ($iterator as $item) {
            /** @var SplFileInfo $item */
            if ($item->isDir()) {
                @rmdir($item->getPathname());
            } else {
                @unlink($item->getPathname());
            }
        }

        @rmdir($this->tempDir);
    }
});

it('serves, caches, and exports multiple Scramble APIs while rejecting unconfigured API names', function (): void {
    RouteFacade::get('/api/v2/widgets/{id}', [V2WidgetFixtureController::class, 'show'])
        ->name('v2.widgets.show');

    Scramble::registerApi('v2', ['api_path' => 'api/v2'])
        ->routes(static fn (Route $route): bool => str_starts_with($route->uri(), 'api/v2/'));

    config()->set('api-dock.apis', [
        'default' => 'Public v1',
        'v2' => 'Public v2',
    ]);

    $html = $this->get('/api-dock')->assertOk()->getContent();
    expect((string) $html)
        ->toContain('data-default-api="default"')
        ->toContain('Public v2');

    $v2Spec = $this->getJson('/api-dock/spec?api=v2')->assertOk();
    expect($v2Spec->json('paths./widgets/{id}.get.x-ai-hint'))
        ->toBe('Prefer v2 widgets for multi-region payloads.');

    $this->getJson('/api-dock/spec?api=unlisted')->assertStatus(422);
    $this->getJson('/api-dock/diff?api=unlisted')->assertStatus(422);

    // Caching warms every configured API into its own isolated cache file.
    $this->artisan('api-dock:cache')->assertExitCode(0);
    expect(SpecCache::fromConfig('default')->exists())->toBeTrue()
        ->and(SpecCache::fromConfig('v2')->exists())->toBeTrue();

    $this->artisan('api-dock:clear')->assertExitCode(0);
    expect(SpecCache::fromConfig('default')->exists())->toBeFalse()
        ->and(SpecCache::fromConfig('v2')->exists())->toBeFalse();

    // Exporting TypeScript for a secondary API isolates files under `<export_path>/v2/`.
    $this->artisan('api-dock:export', [
        '--typescript' => true,
        '--api' => 'v2',
    ])->assertExitCode(0);

    $dtsPath = $this->tempDir.'/exports/v2/api-types.d.ts';
    expect(is_file($dtsPath))->toBeTrue();

    $dts = (string) file_get_contents($dtsPath);
    expect($dts)
        ->toContain('export interface ApiDockOperations')
        ->toContain('"GET /widgets/{id}"');
});

it('verifies live feature-test responses against the documented OpenAPI contract', function (): void {
    RouteFacade::get('/api/valid-contract/{id}', [DriftingContractFixtureController::class, 'valid']);
    RouteFacade::get('/api/drifting', [DriftingContractFixtureController::class, 'broken']);
    RouteFacade::get('/api/teapot', [DriftingContractFixtureController::class, 'undocumentedStatus']);

    // Passing contract assertion via both TestResponse macro and trait helper.
    $okResponse = $this->getJson('/api/valid-contract/res_42')
        ->assertOk()
        ->assertMatchesApiDockContract();

    $this->assertMatchesApiDockContract($okResponse);

    // Response schema drift (`count` documented as int, controller returned string).
    $drifted = $this->getJson('/api/drifting')->assertOk();
    expect(fn () => $drifted->assertMatchesApiDockContract())
        ->toThrow(AssertionFailedError::class, 'count');

    // Undocumented HTTP status code (418).
    $teapot = $this->getJson('/api/teapot')->assertStatus(418);
    expect(fn () => $teapot->assertMatchesApiDockContract())
        ->toThrow(AssertionFailedError::class, 'HTTP status 418 is not documented');
});

it('handles numeric Scramble API identifiers cleanly, rejects invalid scramble_api config, and leaves unconfigured Scramble APIs untouched', function (): void {
    RouteFacade::get('/api/1/widgets/{id}', [V2WidgetFixtureController::class, 'show']);
    RouteFacade::get('/api/partner/widgets/{id}', [V2WidgetFixtureController::class, 'show']);

    Scramble::registerApi('1', ['api_path' => 'api/1'])
        ->routes(static fn (Route $route): bool => str_starts_with($route->uri(), 'api/1/'));
    Scramble::registerApi('partner', ['api_path' => 'api/partner'])
        ->routes(static fn (Route $route): bool => str_starts_with($route->uri(), 'api/partner/'));

    config()->set('api-dock.apis', [
        '1' => 'Numeric API v1',
    ]);

    expect(ApiDockServiceProvider::configuredApiNames())->toBe(['1'])
        ->and(ApiDockServiceProvider::defaultHttpApi())->toBe('1');

    $this->artisan('api-dock:cache')->assertExitCode(0);
    expect(SpecCache::fromConfig('1')->exists())->toBeTrue();

    $this->getJson('/api-dock/spec?api=1')->assertOk();
    $this->artisan('api-dock:clear')->assertExitCode(0);
    expect(SpecCache::fromConfig('1')->exists())->toBeFalse();

    // Simulate an unrelated Scramble API ('partner') registered in AppServiceProvider::boot()
    // before API Dock's booted callback runs: API Dock must only attach extensions to its configured APIs.
    $partnerConfig = new GeneratorConfig;
    (fn () => $this->operationsTransformers = new OperationTransformers)->call($partnerConfig);
    (fn () => $this->apis['fresh_partner'] = $partnerConfig)->call(Scramble::getConfigurationsInstance());

    $provider = app()->getProvider(ApiDockServiceProvider::class);
    (new ReflectionMethod(ApiDockServiceProvider::class, 'registerScrambleExtensions'))->invoke($provider);

    expect(Scramble::getGeneratorConfig('1')->operationTransformers->all())
        ->toContain(AiMetadataOperationExtension::class)
        ->and(Scramble::getGeneratorConfig('fresh_partner')->operationTransformers->all())
        ->not->toContain(AiMetadataOperationExtension::class);

    // Invalid `api-dock.scramble_api` throws when API Dock resolves it, without crashing unrelated host boot callbacks.
    config()->set('api-dock.scramble_api', '../invalid');
    expect(fn () => ApiDockServiceProvider::scrambleApi())
        ->toThrow(InvalidArgumentException::class);

    RouteFacade::get('/unrelated-host-health', static fn (): array => ['healthy' => true]);
    $this->getJson('/unrelated-host-health')->assertOk()->assertExactJson(['healthy' => true]);
});

it('validates form-encoded feature test posts, rejects undocumented bodies on schemaless responses, and never falls through from schemaless 200 to default error schema', function (): void {
    RouteFacade::post('/api/form-items', [DriftingContractFixtureController::class, 'storeForm']);
    RouteFacade::post('/api/ack-empty', static fn () => response('', 200));
    RouteFacade::post('/api/ack-unexpected-json', static fn () => response()->json(['leaked' => true], 200));

    // 1. `$this->post('/api/form-items', [...])` sends form fields (empty raw `$request->getContent()`) and passes contract check.
    $this->post('/api/form-items', ['title' => 'Notebook', 'qty' => 4])
        ->assertOk()
        ->assertMatchesApiDockContract();

    // Truly empty form submission still fails when requestBody is required.
    $emptyPost = $this->post('/api/form-items', []);
    // Force a 200 test response with the empty request attached to verify request-side assertion directly.
    $synthetic200 = TestResponse::fromBaseResponse(
        new JsonResponse(['saved' => 'x', 'qty' => 1], 200),
        Request::create('/api/form-items', 'POST'),
    );
    expect(fn () => $synthetic200->assertMatchesApiDockContract())
        ->toThrow(AssertionFailedError::class, 'an empty body was sent');

    // 2 & 3. Inject a synthetic cached document in ContractAssertion via custom Scramble API to test:
    //   - schemaless `200` with `default` error schema does NOT fall through to `default` when empty body is returned
    //   - schemaless `200` (no `content`) REJECTS an arbitrary non-empty JSON body.
    Scramble::registerApi('schemaless_test', ['api_path' => 'api'])
        ->routes(static fn (Route $route): bool => in_array($route->uri(), ['api/ack-empty', 'api/ack-unexpected-json'], true))
        ->afterOpenApiGenerated(static function (OpenApi $openApi): void {
            foreach ($openApi->paths as $path) {
                foreach ($path->operations as $op) {
                    $op->responses = [
                        Response::make(200)->description('Empty acknowledgement'),
                        Response::make('default')
                            ->description('Error payload')
                            ->setContent(
                                'application/json',
                                Schema::fromType(
                                    (new ObjectType)
                                        ->addProperty('error_code', new StringType)
                                        ->setRequired(['error_code']),
                                ),
                            ),
                    ];
                }
            }
        });

    ContractAssertion::clearCache();

    // Empty 200 passes instead of falling through to `default` (which would demand `error_code`)!
    $this->post('/api/ack-empty')
        ->assertOk()
        ->assertMatchesApiDockContract('schemaless_test');

    // Non-empty JSON body on a `200` documented without `content` fails instead of accepting anything!
    $unexpectedBody = $this->post('/api/ack-unexpected-json')->assertOk();
    expect(fn () => $unexpectedBody->assertMatchesApiDockContract('schemaless_test'))
        ->toThrow(AssertionFailedError::class, 'documented without a content body');
});

it('supports streamJson responses, data-less postJson calls, and rejects undocumented request Content-Type media in ContractAssertion', function (): void {
    RouteFacade::get('/api/contract-stream', static fn () => response()->streamJson([
        'status' => 'ready',
    ]));

    RouteFacade::post('/api/contract-optional-body', static function (Request $request): JsonResponse {
        $validated = $request->validate([
            'note' => ['nullable', 'string'],
        ]);

        return response()->json([
            'note' => (string) ($validated['note'] ?? ''),
        ]);
    });

    Scramble::registerApi('stream_contract', ['api_path' => 'api'])
        ->routes(static fn (Route $route): bool => $route->uri() === 'api/contract-stream')
        ->afterOpenApiGenerated(static function (OpenApi $openApi): void {
            foreach ($openApi->paths as $path) {
                foreach ($path->operations as $op) {
                    $op->responses = [
                        Response::make(200)
                            ->description('Streamed status')
                            ->setContent(
                                'application/json',
                                Schema::fromType(
                                    (new ObjectType)
                                        ->addProperty('status', new StringType)
                                        ->setRequired(['status']),
                                ),
                            ),
                    ];
                }
            }
        });

    ContractAssertion::clearCache();

    // 1. `response()->streamJson(...)` is captured via streamedContent() and validated against the 200 schema.
    $this->getJson('/api/contract-stream')
        ->assertOk()
        ->assertMatchesApiDockContract('stream_contract');

    // 2. Data-less `$this->postJson('/x')` (which Laravel encodes as `'[]'`) passes on an object endpoint without required fields.
    $this->postJson('/api/contract-optional-body')
        ->assertOk()
        ->assertMatchesApiDockContract();

    // 3. Sending an undocumented request Content-Type (`text/plain`) to a JSON-only endpoint fails instead of passing silently.
    $wrongMedia = $this->call(
        'POST',
        '/api/contract-optional-body',
        [],
        [],
        [],
        ['CONTENT_TYPE' => 'text/plain'],
        'plain text payload',
    )->assertOk();

    expect(fn () => $wrongMedia->assertMatchesApiDockContract())
        ->toThrow(AssertionFailedError::class, 'request Content-Type "text/plain" is not documented');
});

it('validates request and response bodies against the media entry named by the actual Content-Type', function (): void {
    RouteFacade::post('/api/contract-media', static fn (): array => []);

    $requiring = static fn (string $field): Schema => Schema::fromType(
        (new ObjectType)->addProperty($field, new StringType)->setRequired([$field]),
    );

    Scramble::registerApi('media_contract', ['api_path' => 'api'])
        ->routes(static fn (Route $route): bool => $route->uri() === 'api/contract-media')
        ->afterOpenApiGenerated(static function (OpenApi $openApi) use ($requiring): void {
            foreach ($openApi->paths as $path) {
                foreach ($path->operations as $op) {
                    $op->addRequestBodyObject(
                        RequestBodyObject::make()
                            ->setContent('application/json', $requiring('name'))
                            ->setContent('application/merge-patch+json', $requiring('patch')),
                    );
                    $op->responses = [
                        Response::make(200)
                            ->description('OK')
                            ->setContent('application/json', $requiring('id'))
                            ->setContent('application/problem+json', $requiring('title')),
                    ];
                }
            }
        });

    ContractAssertion::clearCache();

    $check = static fn (string $responseType, string $responseBody, string $requestType = 'application/json', string $requestBody = '{"name":"x"}'): TestResponse => TestResponse::fromBaseResponse(
        new HttpResponse($responseBody, 200, ['Content-Type' => $responseType]),
        Request::create('/api/contract-media', 'POST', server: ['CONTENT_TYPE' => $requestType], content: $requestBody),
    )->assertMatchesApiDockContract('media_contract');

    $check('application/json; charset=utf-8', '{"id":"1"}');
    $check('application/problem+json', '{"title":"Gone"}');
    $check('application/json', '{"id":"1"}', 'application/merge-patch+json', '{"patch":"x"}');

    expect(fn () => $check('application/problem+json', '{"id":"1"}'))
        ->toThrow(AssertionFailedError::class, 'title');
    expect(fn () => $check('application/vnd.other+json', '{"id":"1"}'))
        ->toThrow(AssertionFailedError::class, 'response Content-Type "application/vnd.other+json" is not documented');
    expect(fn () => $check('text/html', '{"id":"1"}'))
        ->toThrow(AssertionFailedError::class, 'response Content-Type "text/html" is not documented');
    expect(fn () => $check('application/json', '{"id":"1"}', 'application/merge-patch+json', '{"name":"x"}'))
        ->toThrow(AssertionFailedError::class, 'patch');
    expect(fn () => $check('application/json', '{"id":"1"}', 'application/vnd.other+json', '{"name":"x"}'))
        ->toThrow(AssertionFailedError::class, 'request Content-Type "application/vnd.other+json" is not documented');
});

it('prefers a subtype wildcard over a catch-all media entry regardless of declaration order', function (): void {
    RouteFacade::post('/api/contract-ranges', static fn (): array => []);

    $requiring = static fn (string $field): Schema => Schema::fromType(
        (new ObjectType)->addProperty($field, new StringType)->setRequired([$field]),
    );

    Scramble::registerApi('range_contract', ['api_path' => 'api'])
        ->routes(static fn (Route $route): bool => $route->uri() === 'api/contract-ranges')
        ->afterOpenApiGenerated(static function (OpenApi $openApi) use ($requiring): void {
            foreach ($openApi->paths as $path) {
                foreach ($path->operations as $op) {
                    $op->addRequestBodyObject(
                        RequestBodyObject::make()
                            ->setContent('*/*', $requiring('any'))
                            ->setContent('application/*', $requiring('name')),
                    );
                    $op->responses = [
                        Response::make(200)
                            ->description('OK')
                            ->setContent('*/*', $requiring('any'))
                            ->setContent('application/*', $requiring('id')),
                    ];
                }
            }
        });

    ContractAssertion::clearCache();

    $check = static fn (string $responseBody, string $requestBody): TestResponse => TestResponse::fromBaseResponse(
        new HttpResponse($responseBody, 200, ['Content-Type' => 'application/json']),
        Request::create('/api/contract-ranges', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: $requestBody),
    )->assertMatchesApiDockContract('range_contract');

    $check('{"id":"1"}', '{"name":"x"}');

    expect(fn () => $check('{"any":"1"}', '{"name":"x"}'))
        ->toThrow(AssertionFailedError::class, 'response body drifted');
    expect(fn () => $check('{"id":"1"}', '{"any":"x"}'))
        ->toThrow(AssertionFailedError::class, 'request body drifted');
});

it('rejects malformed JSON sent to a documented request media entry that has no schema', function (): void {
    RouteFacade::post('/api/contract-schemaless', static fn (): array => []);

    Scramble::registerApi('schemaless_request', ['api_path' => 'api'])
        ->routes(static fn (Route $route): bool => $route->uri() === 'api/contract-schemaless')
        ->afterOpenApiGenerated(static function (OpenApi $openApi): void {
            foreach ($openApi->paths as $path) {
                foreach ($path->operations as $op) {
                    $op->addRequestBodyObject(
                        RequestBodyObject::make()
                            ->addContent('application/json', new MediaType)
                            ->setContent('application/vnd.item+json', Schema::fromType(
                                (new ObjectType)->addProperty('name', new StringType)->setRequired(['name']),
                            )),
                    );
                    $op->responses = [Response::make(200)->description('OK')];
                }
            }
        });

    ContractAssertion::clearCache();

    $check = static fn (string $requestBody): TestResponse => TestResponse::fromBaseResponse(
        new HttpResponse('', 200),
        Request::create('/api/contract-schemaless', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: $requestBody),
    )->assertMatchesApiDockContract('schemaless_request');

    // Any well-formed JSON passes: the entry declares no schema, and the vendor entry's schema is not its own.
    $check('{"anything":1}');

    expect(fn () => $check('{"broken":'))
        ->toThrow(AssertionFailedError::class, 'request payload is not valid JSON');
});
