<?php

declare(strict_types=1);

use Lvntr\ApiDock\Support\SchemaValidator;

it('rejects empty JSON array [] when schema expects an object, while accepting stdClass {}', function (): void {
    $validator = new SchemaValidator(['openapi' => '3.1.0', 'paths' => []]);
    $schema = [
        'type' => 'object',
        'required' => ['meta'],
        'properties' => [
            'meta' => [
                'type' => 'object',
                'properties' => [
                    'cursor' => ['type' => 'string'],
                ],
            ],
        ],
    ];

    $decodedArrayMeta = json_decode('{"meta": []}', false, 512, JSON_THROW_ON_ERROR);
    $issuesFromJson = $validator->validate($decodedArrayMeta, $schema, 'response');
    expect($issuesFromJson)->toHaveCount(1)
        ->and($issuesFromJson[0]->path)->toBe('meta')
        ->and($issuesFromJson[0]->code)->toBe('type')
        ->and($issuesFromJson[0]->expected)->toBe('object')
        ->and($issuesFromJson[0]->actual)->toBe('array');

    $issuesFromAssoc = $validator->validate(['meta' => []], $schema, 'response');
    expect($issuesFromAssoc)->toHaveCount(1)
        ->and($issuesFromAssoc[0]->path)->toBe('meta')
        ->and($issuesFromAssoc[0]->code)->toBe('type');

    $decodedObjectMeta = json_decode('{"meta": {}}', false, 512, JSON_THROW_ON_ERROR);
    expect($validator->validate($decodedObjectMeta, $schema, 'response'))->toBe([]);

    // PHP attribute literal mode (`allowEmptyArrayAsObject: true`) remains available for ContractAuditor.
    expect($validator->validate(['meta' => []], $schema, 'response', allowEmptyArrayAsObject: true))->toBe([]);
});

it('enforces constraints from every allOf member including second-member minLength on scalars and overlapping properties', function (): void {
    $document = [
        'openapi' => '3.1.0',
        'paths' => [],
        'components' => [
            'schemas' => [
                'BaseProfile' => [
                    'type' => 'object',
                    'required' => ['username'],
                    'properties' => [
                        'username' => [
                            'type' => 'string',
                            'minLength' => 2,
                            'maxLength' => 12,
                            'pattern' => '^[a-z]+$',
                        ],
                    ],
                ],
            ],
        ],
    ];

    $validator = new SchemaValidator($document);

    // 1. Scalar allOf where the second member carries the stricter minLength and distinct pattern.
    $scalarAllOf = [
        'allOf' => [
            ['type' => 'string', 'minLength' => 2, 'pattern' => '^[a-z]+$'],
            ['type' => 'string', 'minLength' => 5, 'pattern' => '^a'],
        ],
    ];

    $shortIssues = $validator->validate('abc', $scalarAllOf);
    expect($shortIssues)->not->toBeEmpty()
        ->and($shortIssues[0]->code)->toBe('minLength')
        ->and($shortIssues[0]->expected)->toBe('5');

    $patternIssues = $validator->validate('bcdef', $scalarAllOf);
    expect($patternIssues)->toHaveCount(1)
        ->and($patternIssues[0]->code)->toBe('pattern')
        ->and($patternIssues[0]->expected)->toBe('^a');

    expect($validator->validate('abcdef', $scalarAllOf))->toBe([]);

    // 2. Object allOf where the second member refines an existing property's minLength.
    $composedProfile = [
        'allOf' => [
            ['$ref' => '#/components/schemas/BaseProfile'],
            [
                'type' => 'object',
                'properties' => [
                    'username' => ['minLength' => 6],
                ],
            ],
        ],
    ];

    $propIssues = $validator->validate((object) ['username' => 'alice'], $composedProfile);
    expect($propIssues)->toHaveCount(1)
        ->and($propIssues[0]->path)->toBe('username')
        ->and($propIssues[0]->code)->toBe('minLength')
        ->and($propIssues[0]->expected)->toBe('6');

    expect($validator->validate((object) ['username' => 'alicesmith'], $composedProfile))->toBe([]);
});

it('requires oneOf to match exactly one branch while allowing anyOf to match multiple branches', function (): void {
    $validator = new SchemaValidator(['openapi' => '3.1.0', 'paths' => []]);

    $oneOfSchema = [
        'oneOf' => [
            ['type' => 'number', 'minimum' => 0],
            ['type' => 'integer', 'maximum' => 10],
        ],
    ];
    $anyOfSchema = [
        'anyOf' => [
            ['type' => 'number', 'minimum' => 0],
            ['type' => 'integer', 'maximum' => 10],
        ],
    ];

    // `5` matches BOTH branches: invalid for `oneOf`, valid for `anyOf`.
    $doubleMatch = $validator->validate(5, $oneOfSchema);
    expect($doubleMatch)->toHaveCount(1)
        ->and($doubleMatch[0]->code)->toBe('variant');
    expect($validator->validate(5, $anyOfSchema))->toBe([]);

    // `5.5` matches only the first branch; `-3` matches only the second branch.
    expect($validator->validate(5.5, $oneOfSchema))->toBe([])
        ->and($validator->validate(-3, $oneOfSchema))->toBe([]);

    // `-3.5` matches neither branch.
    expect($validator->validate(-3.5, $oneOfSchema))->toHaveCount(1);
});

it('validates formats, bounds, uniqueItems, readOnly/writeOnly directions, and recursive $ref cycles', function (): void {
    $document = [
        'openapi' => '3.1.0',
        'paths' => [],
        'components' => [
            'schemas' => [
                'Node' => [
                    'type' => 'object',
                    'required' => ['id', 'secret', 'created_at'],
                    'additionalProperties' => false,
                    'properties' => [
                        'id' => ['type' => 'string', 'format' => 'uuid', 'readOnly' => true],
                        'secret' => ['type' => 'string', 'minLength' => 4, 'writeOnly' => true],
                        'created_at' => ['type' => 'string', 'format' => 'date-time', 'readOnly' => true],
                        'tags' => [
                            'type' => 'array',
                            'uniqueItems' => true,
                            'items' => ['type' => 'string'],
                        ],
                        'score' => ['type' => 'number', 'exclusiveMinimum' => 0, 'multipleOf' => 0.1],
                        'next' => ['$ref' => '#/components/schemas/Node'],
                    ],
                ],
            ],
        ],
    ];

    $validator = new SchemaValidator($document);
    $ref = ['$ref' => '#/components/schemas/Node'];

    // Request skips required check on `readOnly` properties (`id`, `created_at`).
    expect($validator->validate((object) [
        'secret' => 's3cr3t',
        'tags' => ['a', 'b'],
        'score' => 0.3,
    ], $ref, 'request'))->toBe([]);

    // Response skips required check on `writeOnly` property (`secret`).
    expect($validator->validate((object) [
        'id' => '550e8400-e29b-41d4-a716-446655440000',
        'created_at' => '2026-10-19T12:00:00Z',
        'tags' => ['a', 'b'],
    ], $ref, 'response'))->toBe([]);

    // Detects duplicate items, bad uuid, bad multipleOf, and undeclared additional property.
    $badIssues = $validator->validate((object) [
        'id' => 'not-a-uuid',
        'created_at' => '2026-02-30T12:00:00Z',
        'tags' => ['dup', 'dup'],
        'score' => 0,
        'extra' => true,
    ], $ref, 'response');

    $codes = array_map(static fn ($issue): string => $issue->code, $badIssues);
    expect($codes)->toContain('format', 'uniqueItems', 'exclusiveMinimum', 'additional');

    // `not` and `prefixItems` validation.
    $notSchema = ['type' => 'string', 'not' => ['const' => 'reserved']];
    expect($validator->validate('reserved', $notSchema))->toHaveCount(1)
        ->and($validator->validate('allowed', $notSchema))->toBe([]);

    $tupleSchema = [
        'type' => 'array',
        'prefixItems' => [
            ['type' => 'integer'],
            ['type' => 'string'],
        ],
        'items' => false,
    ];
    expect($validator->validate([42, 'ok'], $tupleSchema))->toBe([])
        ->and($validator->validate(['wrong', 'ok'], $tupleSchema))->toHaveCount(1)
        ->and($validator->validate([42, 'ok', 'extra'], $tupleSchema))->toHaveCount(1);
});

it('keeps decoded JSON objects distinct from arrays in variants, allOf members, const and uniqueItems', function (): void {
    $validator = new SchemaValidator(['openapi' => '3.1.0', 'paths' => []]);
    $emptyObject = json_decode('{}', false, 512, JSON_THROW_ON_ERROR);
    $numericKeyed = json_decode('{"0":"first"}', false, 512, JSON_THROW_ON_ERROR);
    $objectOrString = ['anyOf' => [['type' => 'object'], ['type' => 'string']]];

    expect($validator->validate($emptyObject, $objectOrString))->toBe([])
        ->and($validator->validate($numericKeyed, $objectOrString))->toBe([])
        ->and($validator->validate($emptyObject, ['allOf' => [['type' => 'object']]]))->toBe([])
        ->and($validator->validate($emptyObject, ['const' => $emptyObject]))->toBe([])
        ->and($validator->validate([$emptyObject, []], ['uniqueItems' => true]))->toBe([]);

    // Genuine JSON arrays stay arrays.
    expect($validator->validate([], $objectOrString))->toHaveCount(1)
        ->and($validator->validate([], ['const' => $emptyObject]))->toHaveCount(1)
        ->and($validator->validate(['first'], ['const' => $numericKeyed]))->toHaveCount(1)
        ->and($validator->validate(['first'], ['const' => ['first']]))->toBe([])
        ->and($validator->validate([[], []], ['uniqueItems' => true]))->toHaveCount(1);

    // A PHP attribute literal cannot spell `{}`, so `[]` still stands for it there.
    expect($validator->validate([], ['const' => $emptyObject], 'request', allowEmptyArrayAsObject: true))->toBe([]);
});

it('applies not to a null the type allows', function (): void {
    $validator = new SchemaValidator(['openapi' => '3.1.0', 'paths' => []]);

    $issues = $validator->validate(null, ['type' => ['string', 'null'], 'not' => ['type' => 'null']]);
    expect($issues)->toHaveCount(1)
        ->and($issues[0]->code)->toBe('variant')
        ->and($validator->validate(null, ['type' => 'string', 'nullable' => true, 'not' => ['const' => 'reserved']]))->toBe([]);
});

it('keeps multipleOf exact for large quotients', function (): void {
    $validator = new SchemaValidator(['openapi' => '3.1.0', 'paths' => []]);

    expect($validator->validate(1000000000.5, ['multipleOf' => 1]))->toHaveCount(1)
        ->and($validator->validate(123456789.012, ['multipleOf' => 0.01]))->toHaveCount(1)
        ->and($validator->validate(0.3, ['multipleOf' => 0.1]))->toBe([])
        ->and($validator->validate(19.99, ['multipleOf' => 0.01]))->toBe([])
        ->and($validator->validate(19999999999.99, ['multipleOf' => 0.01]))->toBe([]);
});
