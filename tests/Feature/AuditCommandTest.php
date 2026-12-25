<?php

declare(strict_types=1);

use Illuminate\Support\Facades\Artisan;
use Lvntr\ApiDock\Support\AuditIssue;
use Lvntr\ApiDock\Support\ContractAuditor;

/**
 * @param  array<string, mixed>  $paths
 * @param  array<string, mixed>  $components
 * @return array<string, mixed>
 */
function auditDocument(array $paths, array $components = []): array
{
    $doc = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'Audit Test API', 'version' => '1.0.0'],
        'paths' => $paths,
    ];

    if ($components !== []) {
        $doc['components'] = $components;
    }

    return $doc;
}

it('passes a fully documented and schema-aligned operation even in strict mode', function (): void {
    $result = (new ContractAuditor)->audit(auditDocument(
        paths: [
            '/orders/{id}' => [
                'get' => [
                    'operationId' => 'orders.show',
                    'summary' => 'Inspect one order.',
                    'x-ai-hint' => 'Cancelled orders still return 200 with status=cancelled.',
                    'x-ai-tool' => ['enabled' => true, 'name' => 'show_order', 'description' => 'Show an order.'],
                    'x-api-dock-changelog' => [
                        ['date' => '2026-12-01', 'summary' => 'Introduced order endpoint.', 'breaking' => false],
                    ],
                    'x-ai-examples' => [
                        [
                            'name' => 'Paid order',
                            'request' => ['id' => '42'],
                            'response' => ['id' => 42, 'status' => 'paid'],
                        ],
                        [
                            'name' => 'Missing order',
                            'request' => ['id' => 999],
                            'response' => ['message' => 'Order not found.'],
                        ],
                    ],
                    'parameters' => [
                        ['name' => 'id', 'in' => 'path', 'required' => true, 'schema' => ['type' => 'integer', 'minimum' => 1]],
                    ],
                    'responses' => [
                        '200' => [
                            'description' => 'Order found',
                            'content' => [
                                'application/json' => [
                                    'schema' => ['$ref' => '#/components/schemas/Order'],
                                ],
                            ],
                        ],
                        '404' => [
                            'description' => 'Not found',
                            'content' => [
                                'application/json' => [
                                    'schema' => [
                                        'type' => 'object',
                                        'required' => ['message'],
                                        'properties' => ['message' => ['type' => 'string']],
                                    ],
                                ],
                            ],
                        ],
                    ],
                ],
            ],
        ],
        components: [
            'schemas' => [
                'Order' => [
                    'type' => 'object',
                    'required' => ['id', 'status'],
                    'additionalProperties' => false,
                    'properties' => [
                        'id' => ['type' => 'integer'],
                        'status' => ['type' => 'string', 'enum' => ['pending', 'paid', 'cancelled']],
                    ],
                ],
            ],
        ],
    ));

    expect($result->operationsAudited)->toBe(1)
        ->and($result->issues)->toBe([])
        ->and($result->passes(false))->toBeTrue()
        ->and($result->passes(true))->toBeTrue();
});

it('detects drifted AiExample requests and responses against parameter and body schemas', function (): void {
    $result = (new ContractAuditor)->audit(auditDocument([
        '/orders/{id}' => [
            'post' => [
                'operationId' => 'orders.update',
                'summary' => 'Update an order.',
                'x-ai-hint' => 'Updates an existing order.',
                'x-ai-examples' => [
                    [
                        'name' => 'Valid combined params and body',
                        'request' => ['id' => '15', 'status' => 'paid'],
                        'response' => ['id' => 15, 'status' => 'paid'],
                    ],
                    [
                        'name' => 'Invalid request enum and response type',
                        'request' => ['id' => '15', 'status' => 'unknown_state'],
                        'response' => ['id' => 'not-an-integer', 'status' => 'paid'],
                    ],
                    [
                        'name' => 'Invalid integer path param',
                        'request' => ['id' => 'not-numeric', 'status' => 'paid'],
                        'response' => ['id' => 15, 'status' => 'paid'],
                    ],
                ],
                'parameters' => [
                    ['name' => 'id', 'in' => 'path', 'required' => true, 'schema' => ['type' => 'integer']],
                ],
                'requestBody' => [
                    'required' => true,
                    'content' => [
                        'application/json' => [
                            'schema' => [
                                'type' => 'object',
                                'required' => ['status'],
                                'additionalProperties' => false,
                                'properties' => [
                                    'status' => ['type' => 'string', 'enum' => ['pending', 'paid']],
                                ],
                            ],
                        ],
                    ],
                ],
                'responses' => [
                    '200' => [
                        'description' => 'Updated',
                        'content' => [
                            'application/json' => [
                                'schema' => [
                                    'type' => 'object',
                                    'required' => ['id', 'status'],
                                    'properties' => [
                                        'id' => ['type' => 'integer'],
                                        'status' => ['type' => 'string'],
                                    ],
                                ],
                            ],
                        ],
                    ],
                ],
            ],
        ],
    ]));

    $codes = array_map(static fn (AuditIssue $issue): string => $issue->code, $result->errors());

    expect($result->passes())->toBeFalse()
        ->and($codes)->toBe([
            'example_request_invalid',
            'example_response_invalid',
            'example_request_invalid',
        ]);
});

it('flags duplicate operationIds, duplicate MCP tool names, broken refs, and malformed changelog dates as errors', function (): void {
    $baseOp = [
        'operationId' => 'shared_id',
        'summary' => 'Test endpoint.',
        'x-ai-hint' => 'Some hint.',
        'x-ai-tool' => ['enabled' => true, 'name' => 'shared_tool'],
        'x-ai-examples' => [['name' => 'Sample', 'request' => [], 'response' => []]],
        'x-api-dock-changelog' => [
            ['date' => '2026-02-30', 'summary' => 'Impossible calendar date.', 'breaking' => false],
        ],
        'responses' => [
            '200' => [
                'description' => 'OK',
                'content' => [
                    'application/json' => [
                        'schema' => ['$ref' => '#/components/schemas/MissingModel'],
                    ],
                ],
            ],
        ],
    ];

    $result = (new ContractAuditor)->audit(auditDocument([
        '/first' => ['get' => $baseOp],
        '/second' => ['get' => $baseOp],
    ]));

    $codes = array_map(static fn (AuditIssue $issue): string => $issue->code, $result->errors());

    expect($codes)->toContain(
        'unresolved_reference',
        'invalid_changelog_date',
        'duplicate_operation_id',
        'duplicate_tool_name',
    );
});

it('treats missing summary, hint, examples and 2xx schema as warnings that fail only under --strict', function (): void {
    $result = (new ContractAuditor)->audit(auditDocument([
        '/bare' => [
            'get' => [
                'responses' => [
                    '200' => ['description' => 'Plain text response without JSON schema'],
                ],
            ],
        ],
    ]));

    $warningCodes = array_map(static fn (AuditIssue $issue): string => $issue->code, $result->warnings());

    expect($result->errors())->toBe([])
        ->and($warningCodes)->toBe([
            'missing_summary',
            'missing_ai_hint',
            'missing_ai_examples',
            'missing_response_schema',
        ])
        ->and($result->passes(false))->toBeTrue()
        ->and($result->passes(true))->toBeFalse();
});

it('runs api-dock:audit --json against the application routes and reports structured diagnostics', function (): void {
    // TestCase registers AiMetadataController which intentionally carries a
    // malformed `not-a-date` changelog entry, plus an unannotated closure route.
    $exitCode = Artisan::call('api-dock:audit', ['--json' => true]);
    $payload = json_decode(trim(Artisan::output()), true, 512, JSON_THROW_ON_ERROR);

    expect($exitCode)->toBe(1)
        ->and($payload)->toBeArray()
        ->and($payload['passed'])->toBeFalse()
        ->and($payload['operations_audited'])->toBeGreaterThanOrEqual(2)
        ->and($payload['error_count'])->toBeGreaterThanOrEqual(1)
        ->and($payload['warning_count'])->toBeGreaterThanOrEqual(1)
        ->and(collect($payload['issues'])->pluck('code')->all())
        ->toContain('invalid_changelog_date', 'missing_ai_hint');
});
