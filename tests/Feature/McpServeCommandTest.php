<?php

declare(strict_types=1);

use Illuminate\Contracts\Http\Kernel;
use Illuminate\Foundation\Auth\User;
use Illuminate\Http\Request;
use Illuminate\Session\Middleware\StartSession;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\Route;
use Lvntr\ApiDock\Mcp\McpStdioServer;
use Lvntr\ApiDock\Support\DocumentGenerator;

beforeEach(function (): void {
    Route::post('/api/mcp-echo/{id}', static function (Request $request, string $id): array {
        // Intentional stray stdout write: McpStdioServer must swallow it so
        // controller output never corrupts the newline-delimited JSON-RPC stream.
        echo 'stray controller stdout';

        return [
            'path_id' => $id,
            'query_id' => $request->query('id'),
            'body_id' => $request->input('id'),
            'title' => $request->input('title'),
            'tenant' => $request->header('X-Tenant'),
            'auth' => $request->header('Authorization'),
        ];
    })->name('mcp.echo');
});

it('negotiates MCP initialize, ignores notifications, lists tools, and dispatches tools/call in-process', function (): void {
    $document = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'MCP Test', 'version' => '1.0.0'],
        'servers' => [
            ['url' => 'http://localhost/api'],
        ],
        'paths' => [
            '/mcp-echo/{id}' => [
                'post' => [
                    'operationId' => 'echo_resource',
                    'summary' => 'Echo colliding inputs.',
                    'parameters' => [
                        ['name' => 'id', 'in' => 'path', 'required' => true, 'schema' => ['type' => 'string']],
                        ['name' => 'id', 'in' => 'query', 'required' => false, 'schema' => ['type' => 'string']],
                        ['name' => 'X-Tenant', 'in' => 'header', 'required' => false, 'schema' => ['type' => 'string']],
                    ],
                    'requestBody' => [
                        'required' => true,
                        'content' => [
                            'application/json' => [
                                'schema' => [
                                    'type' => 'object',
                                    'required' => ['title'],
                                    'properties' => [
                                        'id' => ['type' => 'string'],
                                        'title' => ['type' => 'string'],
                                    ],
                                ],
                            ],
                        ],
                    ],
                ],
            ],
        ],
    ];

    $server = new McpStdioServer(
        document: $document,
        kernel: app(Kernel::class),
        readOnly: false,
        defaultHeaders: ['Authorization' => 'Bearer test-mcp-token'],
    );

    $input = fopen('php://memory', 'r+');
    $output = fopen('php://memory', 'r+');
    assert(is_resource($input) && is_resource($output));

    $messages = [
        ['jsonrpc' => '2.0', 'id' => 1, 'method' => 'initialize', 'params' => ['protocolVersion' => '2025-03-26']],
        ['jsonrpc' => '2.0', 'method' => 'notifications/initialized'],
        ['jsonrpc' => '2.0', 'id' => 2, 'method' => 'ping'],
        ['jsonrpc' => '2.0', 'id' => 3, 'method' => 'tools/list'],
        [
            'jsonrpc' => '2.0',
            'id' => 4,
            'method' => 'tools/call',
            'params' => [
                'name' => 'echo_resource',
                'arguments' => [
                    'id' => 'res_7',
                    'query_id' => 'qry_8',
                    'X-Tenant' => 'acme',
                    'body_id' => 'bdy_9',
                    'title' => 'Widget',
                ],
            ],
        ],
    ];

    foreach ($messages as $message) {
        fwrite($input, json_encode($message, JSON_THROW_ON_ERROR)."\n");
    }
    rewind($input);

    $server->serve($input, $output);

    rewind($output);
    $lines = array_values(array_filter(
        array_map('trim', explode("\n", (string) stream_get_contents($output))),
        static fn (string $line): bool => $line !== '',
    ));

    fclose($input);
    fclose($output);

    // 4 request messages with `id`; the `notifications/initialized` message emitted nothing.
    expect($lines)->toHaveCount(4);

    $initReply = json_decode($lines[0], true, 512, JSON_THROW_ON_ERROR);
    $pingReply = json_decode($lines[1], true, 512, JSON_THROW_ON_ERROR);
    $listReply = json_decode($lines[2], true, 512, JSON_THROW_ON_ERROR);
    $callReply = json_decode($lines[3], true, 512, JSON_THROW_ON_ERROR);

    expect($initReply['result']['protocolVersion'])->toBe('2025-03-26')
        ->and($pingReply['result'])->toBe([])
        ->and($listReply['result']['tools'])->toHaveCount(1)
        ->and($listReply['result']['tools'][0]['name'])->toBe('echo_resource')
        ->and($callReply['result']['isError'])->toBeFalse();

    $text = $callReply['result']['content'][0]['text'];
    expect($text)
        ->toStartWith("HTTP 200\n\n")
        ->not->toContain('stray controller stdout')
        ->toContain('"path_id": "res_7"')
        ->toContain('"query_id": "qry_8"')
        ->toContain('"body_id": "bdy_9"')
        ->toContain('"title": "Widget"')
        ->toContain('"tenant": "acme"')
        ->toContain('"auth": "Bearer test-mcp-token"');
});

it('enforces --read-only by hiding and refusing mutating operations while keeping tool names stable', function (): void {
    $document = app(DocumentGenerator::class)();

    $server = new McpStdioServer(
        document: $document,
        kernel: app(Kernel::class),
        readOnly: true,
    );

    $list = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 1,
        'method' => 'tools/list',
    ]);

    $names = collect($list['result']['tools'] ?? [])->pluck('name')->all();

    expect($names)->toContain('inspect_resource')
        ->not->toContain('post_mcp_echo_id');

    $refused = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 2,
        'method' => 'tools/call',
        'params' => ['name' => 'post_mcp_echo_id', 'arguments' => ['id' => '1']],
    ]);

    expect($refused['error']['code'] ?? null)->toBe(-32602);
});

it('returns structured JSON-RPC and tool errors for malformed JSON, missing required arguments, and 4xx responses', function (): void {
    Route::get('/api/mcp-fail/{id}', static fn (string $id) => response()->json([
        'id' => $id,
        'message' => 'Validation failed.',
    ], 422))->name('mcp.fail');

    $document = app(DocumentGenerator::class)();
    $server = new McpStdioServer(document: $document, kernel: app(Kernel::class));

    $parseError = json_decode((string) $server->handleLine('{invalid'), true, 512, JSON_THROW_ON_ERROR);
    expect($parseError['error']['code'])->toBe(-32700);

    $missingArg = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 10,
        'method' => 'tools/call',
        'params' => ['name' => 'inspect_resource', 'arguments' => []],
    ]);

    expect($missingArg['result']['isError'])->toBeTrue()
        ->and($missingArg['result']['content'][0]['text'])->toContain('Missing required argument: id');

    $failedCall = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 11,
        'method' => 'tools/call',
        'params' => ['name' => 'mcp_fail', 'arguments' => ['id' => '42']],
    ]);

    expect($failedCall['result']['isError'])->toBeTrue()
        ->and($failedCall['result']['content'][0]['text'])->toStartWith('HTTP 422')
        ->toContain('Validation failed.');
});

it('rejects malformed --header options in api-dock:mcp-serve', function (): void {
    $this->artisan('api-dock:mcp-serve', ['--header' => ['MissingColon']])
        ->assertExitCode(1);
});

it('exposes MCP resources for llms.txt, openapi.json, audit, diff, TypeScript types, and component models', function (): void {
    $document = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'Resource Suite', 'version' => '2.0.0'],
        'components' => [
            'schemas' => [
                'WidgetResource' => [
                    'type' => 'object',
                    'required' => ['id'],
                    'properties' => [
                        'id' => ['type' => 'string'],
                    ],
                ],
            ],
        ],
        'paths' => [
            '/widgets/{id}' => [
                'get' => [
                    'operationId' => 'show_widget',
                    'summary' => 'Show widget',
                    'x-ai-hint' => 'Fetch by widget slug or ID.',
                    'parameters' => [
                        ['name' => 'id', 'in' => 'path', 'required' => true, 'schema' => ['type' => 'string']],
                    ],
                    'responses' => [
                        '200' => [
                            'description' => 'OK',
                            'content' => [
                                'application/json' => [
                                    'schema' => ['$ref' => '#/components/schemas/WidgetResource'],
                                ],
                            ],
                        ],
                    ],
                ],
            ],
        ],
    ];

    $server = new McpStdioServer(document: $document, kernel: app(Kernel::class));

    $init = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 1,
        'method' => 'initialize',
        'params' => ['protocolVersion' => '2025-03-26'],
    ]);
    expect($init['result']['capabilities'])->toHaveKeys(['tools', 'resources']);

    $list = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 2,
        'method' => 'resources/list',
    ]);
    $uris = collect($list['result']['resources'] ?? [])->pluck('uri')->all();
    expect($uris)->toContain(
        'apidock://llms.txt',
        'apidock://openapi.json',
        'apidock://audit.json',
        'apidock://diff.json',
        'apidock://types.d.ts',
        'apidock://models/WidgetResource',
    );

    $templates = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 3,
        'method' => 'resources/templates/list',
    ]);
    expect($templates['result']['resourceTemplates'][0]['uriTemplate'] ?? null)
        ->toBe('apidock://models/{name}');

    $llmsRead = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 4,
        'method' => 'resources/read',
        'params' => ['uri' => 'apidock://llms.txt'],
    ]);
    expect($llmsRead['result']['contents'][0]['text'] ?? '')
        ->toContain('# Resource Suite (2.0.0)')
        ->toContain('Fetch by widget slug or ID.');

    $typesRead = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 5,
        'method' => 'resources/read',
        'params' => ['uri' => 'apidock://types.d.ts'],
    ]);
    expect($typesRead['result']['contents'][0]['text'] ?? '')
        ->toContain('export interface WidgetResource')
        ->toContain('export interface ApiDockOperations');

    $modelRead = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 6,
        'method' => 'resources/read',
        'params' => ['uri' => 'apidock://models/WidgetResource'],
    ]);
    expect($modelRead['result']['contents'][0]['text'] ?? '')
        ->toContain('"id"');

    $missing = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 7,
        'method' => 'resources/read',
        'params' => ['uri' => 'apidock://models/DoesNotExist'],
    ]);
    expect($missing['error']['code'] ?? null)->toBe(-32002);
});

it('impersonates an authenticatable user on in-process MCP calls and refuses --act-as in production', function (): void {
    Route::get('/api/mcp-whoami', static fn (Request $request): array => [
        'user_id' => $request->user()?->getAuthIdentifier(),
    ])->middleware('auth')->name('mcp.whoami');

    $fakeUser = new User;
    $fakeUser->forceFill(['id' => 99, 'name' => 'Local Dev']);

    $document = app(DocumentGenerator::class)();
    $server = new McpStdioServer(
        document: $document,
        kernel: app(Kernel::class),
        actingAs: $fakeUser,
    );

    $reply = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 20,
        'method' => 'tools/call',
        'params' => ['name' => 'mcp_whoami', 'arguments' => []],
    ]);

    expect($reply['result']['isError'])->toBeFalse()
        ->and($reply['result']['content'][0]['text'])->toContain('"user_id": 99');

    $previousEnv = app()['env'];
    app()['env'] = 'production';

    try {
        $this->artisan('api-dock:mcp-serve', ['--act-as' => '99'])
            ->assertExitCode(1);
    } finally {
        app()['env'] = $previousEnv;
    }
});

it('blocks path traversal, empty path segments, and static sibling route shadowing in tools/call', function (): void {
    $secretHits = 0;
    $collectionDeleteHits = 0;
    $exportHits = 0;

    Route::get('/api/users/export', static function () use (&$exportHits): array {
        $exportHits++;

        return ['secret_export' => true];
    })->name('users.export');

    Route::get('/api/users/{id}/secret', static function (string $id) use (&$secretHits): array {
        $secretHits++;

        return ['id' => $id, 'secret' => 'classified'];
    })->name('users.secret');

    Route::get('/api/users/{id}', static fn (string $id): array => ['id' => $id])->name('users.show');

    Route::delete('/api/users', static function () use (&$collectionDeleteHits): array {
        $collectionDeleteHits++;

        return ['deleted_all' => true];
    })->name('users.destroy_all');

    Route::delete('/api/users/{id}', static fn (string $id): array => ['deleted' => $id])->name('users.destroy');

    $document = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'Route Isolation', 'version' => '1.0.0'],
        'servers' => [['url' => 'http://localhost/api']],
        'paths' => [
            '/users/export' => [
                'get' => [
                    'operationId' => 'export_users',
                    'x-ai-tool' => ['enabled' => false],
                ],
            ],
            '/users/{id}/secret' => [
                'get' => [
                    'operationId' => 'user_secret',
                    'x-ai-tool' => ['enabled' => false],
                    'parameters' => [
                        ['name' => 'id', 'in' => 'path', 'required' => true, 'schema' => ['type' => 'string']],
                    ],
                ],
            ],
            '/users/{id}' => [
                'get' => [
                    'operationId' => 'show_user',
                    'parameters' => [
                        ['name' => 'id', 'in' => 'path', 'required' => true, 'schema' => ['type' => 'string']],
                    ],
                ],
                'delete' => [
                    'operationId' => 'destroy_user',
                    'parameters' => [
                        ['name' => 'id', 'in' => 'path', 'required' => true, 'schema' => ['type' => 'string']],
                    ],
                ],
            ],
            '/users' => [
                'delete' => [
                    'operationId' => 'destroy_all_users',
                    'x-ai-tool' => ['enabled' => false],
                ],
            ],
        ],
    ];

    $server = new McpStdioServer(document: $document, kernel: app(Kernel::class));

    // 1. Slash / percent-encoded slash traversal onto `/users/{id}/secret`.
    foreach (['1/secret', '1%2Fsecret', '1%2fsecret', '..'] as $maliciousId) {
        $reply = $server->handleMessage([
            'jsonrpc' => '2.0',
            'id' => 101,
            'method' => 'tools/call',
            'params' => ['name' => 'show_user', 'arguments' => ['id' => $maliciousId]],
        ]);
        expect($reply['result']['isError'])->toBeTrue();
    }

    // 2. Empty / whitespace path argument collapsing onto `DELETE /api/users`.
    foreach (['', '   '] as $emptyId) {
        $reply = $server->handleMessage([
            'jsonrpc' => '2.0',
            'id' => 102,
            'method' => 'tools/call',
            'params' => ['name' => 'destroy_user', 'arguments' => ['id' => $emptyId]],
        ]);
        expect($reply['result']['isError'])->toBeTrue();
    }

    // 3. Static route shadowing (`id = "export"` matching disabled `GET /api/users/export`).
    $shadowReply = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 103,
        'method' => 'tools/call',
        'params' => ['name' => 'show_user', 'arguments' => ['id' => 'export']],
    ]);
    expect($shadowReply['result']['isError'])->toBeTrue();

    // Legitimate call still succeeds.
    $okReply = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 104,
        'method' => 'tools/call',
        'params' => ['name' => 'show_user', 'arguments' => ['id' => '42']],
    ]);
    expect($okReply['result']['isError'])->toBeFalse()
        ->and($okReply['result']['content'][0]['text'])->toContain('"id": "42"');

    expect($secretHits)->toBe(0)
        ->and($collectionDeleteHits)->toBe(0)
        ->and($exportHits)->toBe(0);
});

it('clears scoped instances and per-request terminating callbacks between MCP calls', function (): void {
    $afterResponseRuns = 0;

    app()->scoped('mcp.test.tenant', static fn ($app): stdClass => (object) [
        'name' => $app['request']->header('X-Tenant', 'none'),
    ]);

    Route::get('/api/mcp-tenant', static function (): array {
        /** @var stdClass $tenant */
        $tenant = app('mcp.test.tenant');

        return ['tenant' => $tenant->name];
    });

    Route::post('/api/mcp-after', static function () use (&$afterResponseRuns): array {
        app()->terminating(static function () use (&$afterResponseRuns): void {
            $afterResponseRuns++;
        });

        return ['queued' => true];
    });

    $document = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'State Isolation', 'version' => '1.0.0'],
        'servers' => [['url' => 'http://localhost/api']],
        'paths' => [
            '/mcp-tenant' => [
                'get' => [
                    'operationId' => 'current_tenant',
                    'parameters' => [
                        ['name' => 'X-Tenant', 'in' => 'header', 'schema' => ['type' => 'string']],
                    ],
                ],
            ],
            '/mcp-after' => [
                'post' => [
                    'operationId' => 'trigger_after',
                ],
            ],
        ],
    ];

    $server = new McpStdioServer(document: $document, kernel: app(Kernel::class));

    $firstTenant = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 1,
        'method' => 'tools/call',
        'params' => ['name' => 'current_tenant', 'arguments' => ['X-Tenant' => 'acme']],
    ]);
    $secondTenant = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 2,
        'method' => 'tools/call',
        'params' => ['name' => 'current_tenant', 'arguments' => ['X-Tenant' => 'globex']],
    ]);

    expect($firstTenant['result']['content'][0]['text'])->toContain('"tenant": "acme"')
        ->and($secondTenant['result']['content'][0]['text'])->toContain('"tenant": "globex"');

    $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 3,
        'method' => 'tools/call',
        'params' => ['name' => 'trigger_after', 'arguments' => []],
    ]);
    expect($afterResponseRuns)->toBe(1);

    // Subsequent unrelated calls must NOT re-fire the previous request's terminating callback.
    $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 4,
        'method' => 'tools/call',
        'params' => ['name' => 'current_tenant', 'arguments' => ['X-Tenant' => 'initech']],
    ]);
    $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 5,
        'method' => 'tools/call',
        'params' => ['name' => 'current_tenant', 'arguments' => ['X-Tenant' => 'umbrella']],
    ]);

    expect($afterResponseRuns)->toBe(1);
});

it('serializes bracketed array query parameters without double-nesting indices and isolates VarDumper and bounded lines', function (): void {
    Route::get('/api/mcp-items', static function (Request $request): array {
        dump('controller-var-dumper-output');
        ob_flush();

        return [
            'ids' => $request->query('ids'),
            'filter' => $request->query('filter'),
        ];
    });

    Route::post('/api/mcp-form', static fn (Request $request): array => [
        'grant_type' => $request->input('grant_type'),
        'content_type' => $request->header('Content-Type'),
    ]);

    $document = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'Query and Media', 'version' => '1.0.0'],
        'servers' => [['url' => 'http://localhost/api']],
        'paths' => [
            '/mcp-items' => [
                'get' => [
                    'operationId' => 'list_items',
                    'parameters' => [
                        [
                            'name' => 'ids[]',
                            'in' => 'query',
                            'schema' => ['type' => 'array', 'items' => ['type' => 'integer']],
                        ],
                        [
                            'name' => 'filter[tags][]',
                            'in' => 'query',
                            'schema' => ['type' => 'array', 'items' => ['type' => 'string']],
                        ],
                    ],
                ],
            ],
            '/mcp-form' => [
                'post' => [
                    'operationId' => 'submit_form',
                    'requestBody' => [
                        'required' => true,
                        'content' => [
                            'application/x-www-form-urlencoded' => [
                                'schema' => [
                                    'type' => 'object',
                                    'required' => ['grant_type'],
                                    'properties' => [
                                        'grant_type' => ['type' => 'string'],
                                    ],
                                ],
                            ],
                        ],
                    ],
                ],
            ],
        ],
    ];

    $server = new McpStdioServer(
        document: $document,
        kernel: app(Kernel::class),
        maxInputLineBytes: 512,
    );

    $queryReply = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 1,
        'method' => 'tools/call',
        'params' => [
            'name' => 'list_items',
            'arguments' => [
                'ids[]' => [1, 2],
                'filter[tags][]' => ['alpha', 'beta'],
            ],
        ],
    ]);

    $payloadText = $queryReply['result']['content'][0]['text'];
    expect($queryReply['result']['isError'])->toBeFalse()
        ->and($payloadText)->not->toContain('controller-var-dumper-output');

    $jsonPart = trim(substr($payloadText, strlen("HTTP 200\n\n")));
    $decoded = json_decode($jsonPart, true, 512, JSON_THROW_ON_ERROR);
    expect($decoded['ids'])->toBe(['1', '2'])
        ->and($decoded['filter'])->toBe(['tags' => ['alpha', 'beta']]);

    $formReply = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 2,
        'method' => 'tools/call',
        'params' => [
            'name' => 'submit_form',
            'arguments' => ['grant_type' => 'client_credentials'],
        ],
    ]);
    expect($formReply['result']['isError'])->toBeFalse()
        ->and($formReply['result']['content'][0]['text'])->toContain('"grant_type": "client_credentials"');

    // Oversized line is drained and answered with -32600 while keeping the stream healthy.
    $in = fopen('php://memory', 'r+');
    $out = fopen('php://memory', 'r+');
    assert(is_resource($in) && is_resource($out));

    fwrite($in, str_repeat('a', 1200)."\n");
    fwrite($in, json_encode(['jsonrpc' => '2.0', 'id' => 9, 'method' => 'ping'])."\n");
    rewind($in);

    $server->serve($in, $out);
    rewind($out);
    $outLines = array_values(array_filter(array_map('trim', explode("\n", (string) stream_get_contents($out)))));

    fclose($in);
    fclose($out);

    expect($outLines)->toHaveCount(2);
    $errLine = json_decode($outLines[0], true, 512, JSON_THROW_ON_ERROR);
    $pingLine = json_decode($outLines[1], true, 512, JSON_THROW_ON_ERROR);
    expect($errLine['error']['code'])->toBe(-32600)
        ->and($pingLine['id'])->toBe(9);
});

it('does not leak authenticated session state across MCP calls on array or file session drivers', function (string $sessionDriver): void {
    $previousDriver = config('session.driver');
    $previousPath = config('session.files');
    $tempSessionDir = sys_get_temp_dir().'/api_dock_mcp_sess_'.bin2hex(random_bytes(6));
    mkdir($tempSessionDir, 0700, true);

    config()->set('session.driver', $sessionDriver);
    config()->set('session.files', $tempSessionDir);

    if (app()->resolved('session')) {
        app('session')->forgetDrivers();
    }

    try {
        Route::middleware(StartSession::class)
            ->post('/api/mcp-session-login', static function (): array {
                $user = new User;
                $user->forceFill(['id' => 777, 'name' => 'Session User']);
                Auth::guard('web')->login($user);

                return ['logged_in' => true];
            });

        Route::middleware([StartSession::class, 'auth:web'])
            ->get('/api/mcp-session-priv', static fn (Request $request): array => [
                'user_id' => $request->user()?->getAuthIdentifier(),
            ]);

        $document = [
            'openapi' => '3.1.0',
            'info' => ['title' => 'Session Isolation', 'version' => '1.0.0'],
            'servers' => [['url' => 'http://localhost/api']],
            'paths' => [
                '/mcp-session-login' => [
                    'post' => ['operationId' => 'session_login'],
                ],
                '/mcp-session-priv' => [
                    'get' => ['operationId' => 'session_priv'],
                ],
            ],
        ];

        $server = new McpStdioServer(document: $document, kernel: app(Kernel::class));

        $beforeLogin = $server->handleMessage([
            'jsonrpc' => '2.0',
            'id' => 1,
            'method' => 'tools/call',
            'params' => ['name' => 'session_priv', 'arguments' => []],
        ]);
        expect($beforeLogin['result']['isError'])->toBeTrue()
            ->and($beforeLogin['result']['content'][0]['text'])->toStartWith('HTTP 401');

        $loginReply = $server->handleMessage([
            'jsonrpc' => '2.0',
            'id' => 2,
            'method' => 'tools/call',
            'params' => ['name' => 'session_login', 'arguments' => []],
        ]);
        expect($loginReply['result']['isError'])->toBeFalse();

        // Subsequent unauthenticated call MUST return 401 rather than inheriting the previous session!
        $afterLogin = $server->handleMessage([
            'jsonrpc' => '2.0',
            'id' => 3,
            'method' => 'tools/call',
            'params' => ['name' => 'session_priv', 'arguments' => []],
        ]);
        expect($afterLogin['result']['isError'])->toBeTrue()
            ->and($afterLogin['result']['content'][0]['text'])->toStartWith('HTTP 401');
    } finally {
        config()->set('session.driver', $previousDriver);
        config()->set('session.files', $previousPath);

        if (app()->resolved('session')) {
            app('session')->forgetDrivers();
        }

        foreach (glob($tempSessionDir.'/*') ?: [] as $file) {
            @unlink($file);
        }
        @rmdir($tempSessionDir);
    }
})->with(['array', 'file']);

it('blocks _method and X-HTTP-Method-Override verb spoofing and separates distinct parameter route templates', function (): void {
    $deleteHits = 0;
    $slugHits = 0;

    Route::post('/api/mcp-orders', static fn (Request $request): array => [
        'created' => true,
        'headers_count_ct' => count($request->headers->all('content-type')),
    ]);

    Route::delete('/api/mcp-orders', static function () use (&$deleteHits): array {
        $deleteHits++;

        return ['deleted' => true];
    });

    Route::get('/api/mcp-accounts/{id}', static fn (string $id): array => ['by_id' => $id])
        ->whereNumber('id');

    Route::get('/api/mcp-accounts/{slug}', static function (string $slug) use (&$slugHits): array {
        $slugHits++;

        return ['by_slug' => $slug];
    });

    $document = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'Method & Param Guard', 'version' => '1.0.0'],
        'servers' => [['url' => 'http://localhost/api']],
        'paths' => [
            '/mcp-orders' => [
                'post' => [
                    'operationId' => 'create_order_form',
                    'parameters' => [
                        ['name' => 'X-HTTP-Method-Override', 'in' => 'header', 'schema' => ['type' => 'string']],
                    ],
                    'requestBody' => [
                        'content' => [
                            'application/x-www-form-urlencoded' => [
                                'schema' => ['type' => 'object'],
                            ],
                        ],
                    ],
                ],
                'delete' => [
                    'operationId' => 'delete_orders',
                    'x-ai-tool' => ['enabled' => false],
                ],
            ],
            '/mcp-accounts/{id}' => [
                'get' => [
                    'operationId' => 'show_account_by_id',
                    'parameters' => [
                        ['name' => 'id', 'in' => 'path', 'required' => true, 'schema' => ['type' => 'string']],
                    ],
                ],
            ],
            '/mcp-accounts/{slug}' => [
                'get' => [
                    'operationId' => 'show_account_by_slug',
                    'x-ai-tool' => ['enabled' => false],
                    'parameters' => [
                        ['name' => 'slug', 'in' => 'path', 'required' => true, 'schema' => ['type' => 'string']],
                    ],
                ],
            ],
        ],
    ];

    $server = new McpStdioServer(
        document: $document,
        kernel: app(Kernel::class),
        defaultHeaders: ['content-type' => 'application/x-www-form-urlencoded'],
    );

    // 1. Form/free-body `_method: DELETE` on POST tool is refused.
    $spoofForm = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 1,
        'method' => 'tools/call',
        'params' => [
            'name' => 'create_order_form',
            'arguments' => ['body' => ['_method' => 'DELETE']],
        ],
    ]);
    expect($spoofForm['result']['isError'])->toBeTrue();

    // 2. Header `X-HTTP-Method-Override: DELETE` is refused.
    $spoofHeader = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 2,
        'method' => 'tools/call',
        'params' => [
            'name' => 'create_order_form',
            'arguments' => ['X-HTTP-Method-Override' => 'DELETE', 'body' => ['item' => 'book']],
        ],
    ]);
    expect($spoofHeader['result']['isError'])->toBeTrue();

    // 3. `/mcp-accounts/{id}` (whereNumber) falling through to `/mcp-accounts/{slug}` is refused.
    $slugFallback = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 3,
        'method' => 'tools/call',
        'params' => [
            'name' => 'show_account_by_id',
            'arguments' => ['id' => 'admin-handle'],
        ],
    ]);
    expect($slugFallback['result']['isError'])->toBeTrue();

    // 4. Legitimate calls succeed with a single Content-Type header.
    $legitOrder = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 4,
        'method' => 'tools/call',
        'params' => [
            'name' => 'create_order_form',
            'arguments' => ['body' => ['item' => 'book']],
        ],
    ]);
    expect($legitOrder['result']['isError'])->toBeFalse()
        ->and($legitOrder['result']['content'][0]['text'])->toContain('"headers_count_ct": 1');

    expect($deleteHits)->toBe(0)
        ->and($slugHits)->toBe(0);
});

it('accepts required nullable arguments, captures streamed responses, preserves truncated UTF-8, and handles unknown --api flags', function (): void {
    Route::post('/api/mcp-nullable', static fn (Request $request): array => [
        'has_parent' => $request->json()->has('parent_id'),
        'parent_id' => $request->json('parent_id', 'missing'),
    ]);

    Route::get('/api/mcp-stream', static fn () => response()->streamJson([
        'items' => ['bir', 'iki'],
    ]));

    Route::get('/api/mcp-turkish', static fn () => response(
        'Çalışma ağacı doğrulaması başarılı',
        200,
        ['Content-Type' => 'text/plain; charset=UTF-8'],
    ));

    $document = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'Edge Cases', 'version' => '1.0.0'],
        'servers' => [['url' => 'http://localhost/api']],
        'paths' => [
            '/mcp-nullable' => [
                'post' => [
                    'operationId' => 'create_node',
                    'requestBody' => [
                        'required' => true,
                        'content' => [
                            'application/json' => [
                                'schema' => [
                                    'type' => 'object',
                                    'required' => ['parent_id'],
                                    'properties' => [
                                        'parent_id' => ['type' => ['string', 'null']],
                                    ],
                                ],
                            ],
                        ],
                    ],
                ],
            ],
            '/mcp-stream' => [
                'get' => ['operationId' => 'stream_items'],
            ],
            '/mcp-turkish' => [
                'get' => ['operationId' => 'turkish_text'],
            ],
        ],
    ];

    // Byte cap 15 cuts right inside multi-byte UTF-8 ("Çalışma ağa" -> 'ğ' is 2 bytes at offset 14..15).
    $server = new McpStdioServer(
        document: $document,
        kernel: app(Kernel::class),
        maxResponseBytes: 15,
    );

    $nullReply = (new McpStdioServer(document: $document, kernel: app(Kernel::class)))->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 1,
        'method' => 'tools/call',
        'params' => [
            'name' => 'create_node',
            'arguments' => ['parent_id' => null],
        ],
    ]);
    expect($nullReply['result']['isError'])->toBeFalse()
        ->and($nullReply['result']['content'][0]['text'])->toContain('"has_parent": true')
        ->and($nullReply['result']['content'][0]['text'])->toContain('"parent_id": null');

    $streamReply = (new McpStdioServer(document: $document, kernel: app(Kernel::class)))->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 2,
        'method' => 'tools/call',
        'params' => ['name' => 'stream_items', 'arguments' => []],
    ]);
    expect($streamReply['result']['isError'])->toBeFalse()
        ->and($streamReply['result']['content'][0]['text'])->not->toContain('(empty body)')
        ->and($streamReply['result']['content'][0]['text'])->toContain('"bir"');

    $turkishReply = $server->handleMessage([
        'jsonrpc' => '2.0',
        'id' => 3,
        'method' => 'tools/call',
        'params' => ['name' => 'turkish_text', 'arguments' => []],
    ]);
    expect($turkishReply['result']['isError'])->toBeFalse()
        ->and($turkishReply['result']['content'][0]['text'])->not->toContain('[binary response')
        ->and($turkishReply['result']['content'][0]['text'])->toContain('[truncated at 15 bytes]');

    // Invalid UTF-8 in JSON-RPC error/message never produces an empty encoded line.
    $invalidUtf8Line = $server->handleLine(json_encode([
        'jsonrpc' => '2.0',
        'id' => 'bad',
        'method' => 'unknown_method',
    ], JSON_THROW_ON_ERROR));
    expect($invalidUtf8Line)->toBeString()->not->toBe('');

    $this->artisan('api-dock:mcp-serve', ['--api' => 'unknown_surface'])
        ->assertExitCode(1);

    $this->artisan('api-dock:clear', ['--api' => 'unknown_surface'])
        ->assertExitCode(1);
});

/**
 * Calls a tool with a literal JSON `arguments` string, so the test controls
 * `{}` versus `[]` exactly, and returns the text the endpoint answered with.
 *
 * @param  array<string, array<string, mixed>>  $requestBodies  keyed by operation id
 */
function mcpBodyCall(array $requestBodies, string $tool, string $arguments): string
{
    $paths = [];

    foreach ($requestBodies as $operationId => $requestBody) {
        $paths['/'.$operationId] = ['post' => ['operationId' => $operationId, 'requestBody' => $requestBody]];
    }

    $server = new McpStdioServer(
        document: [
            'openapi' => '3.1.0',
            'info' => ['title' => 'Bodies', 'version' => '1.0.0'],
            'servers' => [['url' => 'http://localhost/api']],
            'paths' => $paths,
        ],
        kernel: app(Kernel::class),
    );

    $reply = $server->handleLine(sprintf(
        '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"%s","arguments":%s}}',
        $tool,
        $arguments,
    ));

    return json_decode((string) $reply, true, 512, JSON_THROW_ON_ERROR)['result']['content'][0]['text'];
}

it('keeps JSON objects and arrays apart in tool arguments and hands form bodies nested arrays', function (): void {
    // The `raw:` prefix keeps the reply out of the server's own JSON pretty-printer.
    $echo = static fn (Request $request) => response('raw:'.$request->getContent(), 200, ['Content-Type' => 'text/plain']);
    Route::post('/api/mcp-whole', $echo);
    Route::post('/api/mcp-spread', $echo);
    Route::post('/api/mcp-nested-form', static fn (Request $request): array => $request->validate([
        'meta' => ['required', 'array'],
        'meta.owner' => ['required', 'array'],
        'meta.owner.id' => ['required'],
    ]));

    $object = ['type' => 'object'];
    $spread = ['type' => 'object', 'required' => ['meta'], 'properties' => ['meta' => $object, 'tags' => ['type' => 'array']]];
    $bodies = [
        'mcp-whole' => ['required' => true, 'content' => ['application/json' => ['schema' => $object]]],
        'mcp-spread' => ['required' => true, 'content' => ['application/json' => ['schema' => $spread]]],
        'mcp-nested-form' => ['required' => true, 'content' => ['multipart/form-data' => ['schema' => $spread]]],
    ];

    expect(mcpBodyCall($bodies, 'mcp-whole', '{"body":{}}'))->toEndWith('raw:{}')
        ->and(mcpBodyCall($bodies, 'mcp-whole', '{"body":{"0":{},"1":[]}}'))->toEndWith('raw:{"0":{},"1":[]}')
        ->and(mcpBodyCall($bodies, 'mcp-spread', '{"meta":{},"tags":[{}]}'))->toEndWith('raw:{"meta":{},"tags":[{}]}')
        ->and(mcpBodyCall($bodies, 'mcp-nested-form', '{"meta":{"owner":{"id":7}}}'))->toStartWith('HTTP 200');
});

it('sends an empty JSON object when a required body has only optional fields and no argument is given', function (): void {
    $echo = static fn (Request $request) => response(
        'raw:'.$request->getContent().'|'.$request->header('Content-Type'),
        200,
        ['Content-Type' => 'text/plain'],
    );
    Route::post('/api/mcp-required', $echo);
    Route::post('/api/mcp-optional', $echo);

    $content = ['application/json' => ['schema' => ['type' => 'object', 'properties' => ['note' => ['type' => 'string']]]]];
    $bodies = [
        'mcp-required' => ['required' => true, 'content' => $content],
        'mcp-optional' => ['required' => false, 'content' => $content],
    ];

    expect(mcpBodyCall($bodies, 'mcp-required', '{}'))->toEndWith('raw:{}|application/json')
        ->and(mcpBodyCall($bodies, 'mcp-optional', '{}'))->toEndWith('raw:|');
});

it('isolates php://stdout, dd(), fatal errors, and OOM in real subprocess STDIO execution', function (string $mode): void {
    $autoload = var_export((string) realpath(__DIR__.'/../../vendor/autoload.php'), true);
    $modeLiteral = var_export($mode, true);

    $script = <<<PHP
    <?php
    require {$autoload};

    \$app = \\Orchestra\\Testbench\\Foundation\\Application::create(
        options: [
            'extra' => [
                'providers' => [
                    \\Dedoc\\Scramble\\ScrambleServiceProvider::class,
                    \\Lvntr\\ApiDock\\ApiDockServiceProvider::class,
                ],
            ],
        ],
    );

    \$kernel = \$app->make(\\Illuminate\\Contracts\\Http\\Kernel::class);
    \$kernel->bootstrap();

    \\Illuminate\\Support\\Facades\\Route::get('/api/sub-probe', static function () {
        \$mode = {$modeLiteral};
        fwrite(fopen('php://stdout', 'wb'), 'DIRECT_PHP_STDOUT_POLLUTION');

        if (\$mode === 'stdout') {
            return ['clean' => true];
        }

        if (\$mode === 'dd') {
            dd('DD_POLLUTION');
        }

        if (\$mode === 'fatal') {
            /** @phpstan-ignore-next-line */
            \\Lvntr\\ApiDock\\Tests\\NonExistentFatalClass::boom();
        }

        if (\$mode === 'oom') {
            ini_set('memory_limit', '48M');
            \$chunks = [];
            while (true) {
                \$chunks[] = str_repeat(chr(65), 65536);
            }
        }

        return ['ok' => true];
    });

    \$doc = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'Subprocess', 'version' => '1.0.0'],
        'servers' => [['url' => 'http://localhost/api']],
        'paths' => [
            '/sub-probe' => [
                'get' => ['operationId' => 'sub_probe'],
            ],
        ],
    ];

    \$server = new \\Lvntr\\ApiDock\\Mcp\\McpStdioServer(document: \$doc, kernel: \$kernel);
    \$server->serve(STDIN, STDOUT);
    PHP;

    $tmpScript = tempnam(sys_get_temp_dir(), 'apidock_mcp_sub_');
    assert(is_string($tmpScript));
    file_put_contents($tmpScript, $script);

    $descriptors = [
        0 => ['pipe', 'r'],
        1 => ['pipe', 'w'],
        2 => ['pipe', 'w'],
    ];

    $proc = proc_open([PHP_BINARY, $tmpScript], $descriptors, $pipes);
    assert(is_resource($proc));

    fwrite($pipes[0], json_encode([
        'jsonrpc' => '2.0',
        'id' => 99,
        'method' => 'tools/call',
        'params' => ['name' => 'sub_probe', 'arguments' => []],
    ], JSON_THROW_ON_ERROR)."\n");
    fclose($pipes[0]);

    $stdout = (string) stream_get_contents($pipes[1]);
    fclose($pipes[1]);
    fclose($pipes[2]);
    proc_close($proc);
    @unlink($tmpScript);

    expect($stdout)
        ->not->toBe('')
        ->not->toContain('DIRECT_PHP_STDOUT_POLLUTION')
        ->not->toContain('DD_POLLUTION');

    $lines = array_values(array_filter(array_map('trim', explode("\n", $stdout))));
    expect($lines)->toHaveCount(1);

    $decoded = json_decode($lines[0], true, 512, JSON_THROW_ON_ERROR);
    expect($decoded['jsonrpc'])->toBe('2.0')
        ->and($decoded['id'])->toBe(99);

    if ($mode === 'stdout') {
        expect($decoded['result']['isError'])->toBeFalse()
            ->and($decoded['result']['content'][0]['text'])->toContain('"clean": true');
    } else {
        expect($decoded['result']['isError'])->toBeTrue();
    }
})->with(['stdout', 'dd', 'fatal', 'oom']);
