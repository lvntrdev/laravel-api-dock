<?php

declare(strict_types=1);

use Lvntr\ApiDock\Export\TypeScriptExporter;

/**
 * Type-checks generated `.d.ts` code with the workspace TypeScript compiler
 * (`strict: true, noEmit: true`) and returns any diagnostic messages.
 *
 * @return list<string>
 */
function compileGeneratedDts(string $dtsSource): array
{
    $tempDir = sys_get_temp_dir().'/api-dock-tsc-'.bin2hex(random_bytes(6));
    mkdir($tempDir, 0777, true);
    $dtsFile = $tempDir.'/api-types.d.ts';
    file_put_contents($dtsFile, $dtsSource);

    $script = <<<'JS'
const ts = require('./node_modules/typescript');
const file = process.argv[1];
const program = ts.createProgram([file], {
  strict: true,
  noEmit: true,
  types: [],
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
});
const diagnostics = ts.getPreEmitDiagnostics(program).map((d) =>
  ts.flattenDiagnosticMessageText(d.messageText, '\n')
);
process.stdout.write(JSON.stringify(diagnostics));
JS;

    try {
        $cmd = sprintf(
            'node -e %s %s',
            escapeshellarg($script),
            escapeshellarg($dtsFile),
        );
        $raw = shell_exec($cmd);
        expect($raw)->toBeString();

        /** @var list<string> $decoded */
        $decoded = json_decode((string) $raw, true, 512, JSON_THROW_ON_ERROR);

        return $decoded;
    } finally {
        @unlink($dtsFile);
        @rmdir($tempDir);
    }
}

it('emits valid TypeScript type aliases for object arrays, nullable objects, colliding schema names, and multipart/ref payloads that compile under tsc --strict', function (): void {
    $document = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'TypeScript Suite', 'version' => '1.0.0'],
        'components' => [
            'schemas' => [
                'UserList' => [
                    'type' => 'array',
                    'items' => [
                        'type' => 'object',
                        'required' => ['id'],
                        'properties' => [
                            'id' => ['type' => 'integer'],
                            'name' => ['type' => 'string'],
                        ],
                    ],
                ],
                'MaybeUser' => [
                    'type' => ['object', 'null'],
                    'required' => ['id'],
                    'properties' => [
                        'id' => ['type' => 'integer'],
                    ],
                ],
                'UserResource' => [
                    'type' => 'object',
                    'required' => ['id'],
                    'properties' => [
                        'id' => ['type' => 'integer'],
                    ],
                ],
                'User_Resource' => [
                    'type' => 'object',
                    'required' => ['uuid'],
                    'properties' => [
                        'uuid' => ['type' => 'string'],
                    ],
                ],
                'UpdateUserPayload' => [
                    'type' => 'object',
                    'required' => ['email'],
                    'properties' => [
                        'email' => ['type' => 'string'],
                    ],
                ],
            ],
        ],
        'paths' => [
            '/users/{id}' => [
                'put' => [
                    'operationId' => 'users.update',
                    'requestBody' => [
                        'required' => true,
                        'content' => [
                            'application/json; charset=utf-8' => [
                                'schema' => ['$ref' => '#/components/schemas/UpdateUserPayload'],
                            ],
                        ],
                    ],
                    'responses' => [
                        '200' => [
                            'description' => 'OK',
                            'content' => [
                                'application/vnd.api+json' => [
                                    'schema' => ['$ref' => '#/components/schemas/User_Resource'],
                                ],
                            ],
                        ],
                    ],
                ],
            ],
            '/users/avatar' => [
                'post' => [
                    'operationId' => 'users.uploadAvatar',
                    'requestBody' => [
                        'required' => true,
                        'content' => [
                            'multipart/form-data' => [
                                'schema' => [
                                    'type' => 'object',
                                    'required' => ['avatar'],
                                    'properties' => [
                                        'avatar' => ['type' => 'string', 'format' => 'binary'],
                                        'caption' => ['type' => 'string'],
                                    ],
                                ],
                            ],
                        ],
                    ],
                    'responses' => [
                        '204' => ['description' => 'No Content'],
                    ],
                ],
            ],
        ],
    ];

    $dts = (new TypeScriptExporter)->export($document);

    expect($dts)
        ->toContain("export type UserList = {\n  id: number\n  name?: string\n}[]")
        ->not->toContain('export interface UserList')
        ->toContain("export type MaybeUser = {\n  id: number\n} | null")
        ->not->toContain('export interface MaybeUser')
        ->toContain('export interface UserResource {')
        ->toContain('export interface UserResource_2 {')
        ->toContain('export type UsersUpdateRequest = UpdateUserPayload')
        ->toContain('export type UsersUpdateResponse200 = UserResource_2')
        ->toContain('avatar: Blob | File');

    expect(compileGeneratedDts($dts))->toBe([]);
});

it('handles recursive $ref schemas with sibling keywords in bounded memory without exponential expansion', function (): void {
    $document = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'Recursive Siblings', 'version' => '1.0.0'],
        'components' => [
            'schemas' => [
                'TreeNode' => [
                    'type' => 'object',
                    'required' => ['id'],
                    'properties' => [
                        'id' => ['type' => 'string'],
                        'left' => [
                            '$ref' => '#/components/schemas/TreeNode',
                            'description' => 'Left subtree',
                            'nullable' => true,
                        ],
                        'right' => [
                            '$ref' => '#/components/schemas/TreeNode',
                            'description' => 'Right subtree',
                            'properties' => [
                                'weight' => ['type' => 'number'],
                            ],
                        ],
                    ],
                ],
            ],
        ],
        'paths' => [],
    ];

    $beforeMem = memory_get_usage(false);
    $dts = (new TypeScriptExporter)->export($document);
    $deltaMb = (memory_get_usage(false) - $beforeMem) / 1048576;

    expect($deltaMb)->toBeLessThan(8.0)
        ->and($dts)->toContain('left?: TreeNode | null')
        ->and(compileGeneratedDts($dts))->toBe([]);
});

it('compiles numeric property names, sibling properties alongside oneOf, prefixItems tuples, and Record/Array component names without crashing or colliding', function (): void {
    $document = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'Numeric & Union Edge Cases', 'version' => '1.0.0'],
        'components' => [
            'schemas' => [
                'Record' => [
                    'type' => 'object',
                    'required' => ['id'],
                    'properties' => [
                        'id' => ['type' => 'string'],
                    ],
                ],
                'Array' => [
                    'type' => 'object',
                    'properties' => [
                        'items_count' => ['type' => 'integer'],
                    ],
                ],
                'StatusBuckets' => [
                    'type' => 'object',
                    'required' => ['200', '0'],
                    'properties' => [
                        '0' => ['type' => 'string'],
                        '200' => ['type' => 'integer'],
                        'label' => ['type' => 'string'],
                    ],
                ],
                'TaggedEvent' => [
                    'type' => 'object',
                    'required' => ['event_id'],
                    'properties' => [
                        'event_id' => ['type' => 'string'],
                    ],
                    'oneOf' => [
                        [
                            'type' => 'object',
                            'required' => ['kind'],
                            'properties' => [
                                'kind' => ['const' => 'created'],
                            ],
                        ],
                        [
                            'type' => 'object',
                            'required' => ['kind'],
                            'properties' => [
                                'kind' => ['const' => 'deleted'],
                            ],
                        ],
                    ],
                ],
                'CoordinatePair' => [
                    'type' => 'array',
                    'prefixItems' => [
                        ['type' => 'number'],
                        ['type' => 'number'],
                    ],
                    'items' => false,
                ],
            ],
        ],
        'paths' => [],
    ];

    $dts = (new TypeScriptExporter)->export($document);

    expect($dts)
        ->toContain('export interface Record_2 {')
        ->toContain('export interface Array_2 {')
        ->toContain('"0": string')
        ->toContain('"200": number')
        ->toContain('event_id: string')
        ->toContain('kind: "created"')
        ->toContain('export type CoordinatePair = [number, number]')
        ->and(compileGeneratedDts($dts))->toBe([]);
});

it('groups an intersection used as an array item or tuple rest element', function (): void {
    $tagged = [
        'type' => 'object',
        'required' => ['id'],
        'properties' => ['id' => ['type' => 'string']],
        'oneOf' => [['$ref' => '#/components/schemas/Extra']],
    ];
    $document = [
        'openapi' => '3.1.0',
        'info' => ['title' => 'Intersections', 'version' => '1.0.0'],
        'components' => [
            'schemas' => [
                'Extra' => ['type' => 'object', 'properties' => ['note' => ['type' => 'string']]],
                'TaggedList' => ['type' => 'array', 'items' => $tagged],
                'TaggedTuple' => ['type' => 'array', 'prefixItems' => [['type' => 'number']], 'items' => $tagged],
            ],
        ],
        'paths' => [],
    ];

    $dts = (new TypeScriptExporter)->export($document);

    expect($dts)
        ->toContain("export type TaggedList = Array<{\n  id: string\n} & Extra>")
        ->toContain("export type TaggedTuple = [number, ...Array<{\n  id: string\n} & Extra>]")
        ->and(compileGeneratedDts($dts))->toBe([]);
});
