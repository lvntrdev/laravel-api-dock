<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Support;

use DateTimeImmutable;
use Lvntr\ApiDock\Export\SpecReader;
use stdClass;

/**
 * Validates PHP/JSON values against OpenAPI 3.0 & 3.1 schemas.
 *
 * Mirrors the panel's `schemaValidation.ts` rules so CI contract checks and
 * browser checks agree on types, nullability, bounds, enums, and compositions,
 * while accommodating PHP's unified `[]` representation for empty arrays and
 * empty associative maps.
 */
final class SchemaValidator
{
    public const MAX_ISSUES = 50;

    private const MAX_DEPTH = 64;

    private const IDENTIFIER_PATTERN = '/^[A-Za-z_$][\w$]*$/';

    /** @var array<string, array<array-key, mixed>> */
    private array $resolvedRefMemo = [];

    /** @param array<string, mixed> $document */
    public function __construct(private readonly array $document) {}

    /**
     * @param  array<array-key, mixed>|stdClass|null  $schema
     * @param  'request'|'response'  $direction
     * @param  bool  $allowEmptyArrayAsObject  Enable ONLY when validating PHP attribute literals (`#[AiExample]`) where PHP cannot distinguish empty `{}` from `[]`.
     * @return list<SchemaIssue>
     */
    public function validate(
        mixed $value,
        array|stdClass|null $schema,
        string $direction = 'request',
        bool $allowEmptyArrayAsObject = false,
    ): array {
        if ($schema instanceof stdClass) {
            $schema = get_object_vars($schema);
        }

        if ($schema === null) {
            return [];
        }

        $issues = [];
        $this->walk($value, $schema, '', 0, $direction, self::MAX_ISSUES, $issues, $allowEmptyArrayAsObject);

        return $issues;
    }

    /**
     * Extracts the first JSON (or `+json`) request body schema for an operation.
     *
     * @param  array<array-key, mixed>  $operation
     * @return array{schema: array<array-key, mixed>, required: bool}|null
     */
    public function requestBodySchema(array $operation): ?array
    {
        $rawBody = $operation['requestBody'] ?? null;

        if (! is_array($rawBody)) {
            return null;
        }

        $body = $this->dereferenceTarget($rawBody);

        if ($body === null) {
            return null;
        }

        $schema = $this->firstJsonMediaSchema(SpecReader::objectMap($body['content'] ?? null));

        if ($schema === null) {
            return null;
        }

        return [
            'schema' => $schema,
            'required' => ($body['required'] ?? false) === true,
        ];
    }

    /**
     * Extracts all declared JSON (or `+json`) response schemas keyed by status code.
     *
     * @param  array<array-key, mixed>  $operation
     * @return array<int|string, array<array-key, mixed>>
     */
    public function responseSchemas(array $operation): array
    {
        $schemas = [];

        foreach (SpecReader::objectMap($operation['responses'] ?? null) as $status => $candidate) {
            if (! is_array($candidate)) {
                continue;
            }

            $response = $this->dereferenceTarget($candidate);

            if ($response === null) {
                continue;
            }

            $schema = $this->firstJsonMediaSchema(SpecReader::objectMap($response['content'] ?? null));

            if ($schema !== null) {
                $schemas[(string) $status] = $schema;
            }
        }

        return $schemas;
    }

    /**
     * @param  array<array-key, mixed>|stdClass  $rawSchema
     * @param  'request'|'response'  $direction
     * @param  list<SchemaIssue>  $issues
     */
    private function walk(
        mixed $value,
        array|stdClass $rawSchema,
        string $path,
        int $depth,
        string $direction,
        int $limit,
        array &$issues,
        bool $allowEmptyArrayAsObject = false,
    ): void {
        if ($depth > self::MAX_DEPTH || count($issues) >= $limit) {
            return;
        }

        if ($rawSchema instanceof stdClass) {
            $rawSchema = get_object_vars($rawSchema);
        }

        $schema = $this->resolveSchema($rawSchema);

        if ($schema === null) {
            return;
        }

        if ($value instanceof stdClass) {
            // Inside a decoded JSON tree (`json_decode(..., false)`), objects are
            // `stdClass` and `[]` is unambiguously a JSON array.
            $allowEmptyArrayAsObject = false;
        }

        if ($value === null && $this->schemaAllowsNull($schema)) {
            $outerAllowsNull = (($schema['nullable'] ?? null) === true)
                || in_array('null', $this->declaredTypes($schema), true);
            $this->checkEnumAndConst($schema, null, $path, $limit, $issues);
            $this->checkNot($schema, null, $path, $depth, $direction, $limit, $issues, $allowEmptyArrayAsObject);
            $this->checkVariants($schema, null, $path, $depth, $direction, $limit, $issues, $outerAllowsNull, $allowEmptyArrayAsObject);
            $this->checkConjuncts($rawSchema, null, $path, $depth, $direction, $limit, $issues, true, $allowEmptyArrayAsObject);

            return;
        }

        $actual = $this->inferActualType($value, $schema, $allowEmptyArrayAsObject);

        if (! $this->checkType($schema, $actual, $path, $limit, $issues)) {
            return;
        }

        $this->checkEnumAndConst($schema, $value, $path, $limit, $issues, $allowEmptyArrayAsObject);

        if (is_int($value) || is_float($value)) {
            $this->checkNumber($schema, $value, $path, $limit, $issues);
        } elseif (is_string($value)) {
            $this->checkString($schema, $value, $path, $limit, $issues);
        } elseif (is_array($value) && $actual === 'array') {
            $this->checkArray($schema, array_values($value), $path, $depth, $direction, $limit, $issues, $allowEmptyArrayAsObject);
        } elseif ($actual === 'object') {
            $this->checkObject($schema, SpecReader::objectMap($value), $path, $depth, $direction, $limit, $issues, $allowEmptyArrayAsObject);
        }

        $this->checkNot($schema, $value, $path, $depth, $direction, $limit, $issues, $allowEmptyArrayAsObject);
        $this->checkVariants($schema, $value, $path, $depth, $direction, $limit, $issues, false, $allowEmptyArrayAsObject);
        $this->checkConjuncts($rawSchema, $value, $path, $depth, $direction, $limit, $issues, false, $allowEmptyArrayAsObject);
    }

    /**
     * Infers the JSON Schema type of a PHP value. Empty PHP `[]` is always an
     * `'array'` unless `$allowEmptyArrayAsObject` is explicitly enabled for PHP
     * attribute literals (`#[AiExample]`).
     *
     * @param  array<array-key, mixed>  $schema
     */
    private function inferActualType(mixed $value, array $schema, bool $allowEmptyArrayAsObject = false): string
    {
        if ($value === null) {
            return 'null';
        }

        if (is_bool($value)) {
            return 'boolean';
        }

        if (is_int($value)) {
            return 'integer';
        }

        if (is_float($value)) {
            return (is_finite($value) && floor($value) === $value) ? 'integer' : 'number';
        }

        if (is_string($value)) {
            return 'string';
        }

        if ($value instanceof stdClass) {
            return 'object';
        }

        if (is_array($value)) {
            if ($value === []) {
                if (! $allowEmptyArrayAsObject) {
                    return 'array';
                }

                $types = $this->declaredTypes($schema);

                if (in_array('object', $types, true) && ! in_array('array', $types, true)) {
                    return 'object';
                }

                if ($types === [] && (
                    isset($schema['properties'])
                    || isset($schema['required'])
                    || array_key_exists('additionalProperties', $schema)
                )) {
                    return 'object';
                }

                return 'array';
            }

            return array_is_list($value) ? 'array' : 'object';
        }

        return get_debug_type($value);
    }

    /**
     * @param  array<array-key, mixed>  $schema
     * @param  list<SchemaIssue>  $issues
     */
    private function checkType(array $schema, string $actual, string $path, int $limit, array &$issues): bool
    {
        $types = $this->declaredTypes($schema);

        if ($types === []) {
            return true;
        }

        foreach ($types as $type) {
            if ($type === $actual || ($type === 'number' && $actual === 'integer')) {
                return true;
            }
        }

        $expected = $types;

        if (($schema['nullable'] ?? null) === true && ! in_array('null', $expected, true)) {
            $expected[] = 'null';
        }

        $this->push($issues, $limit, new SchemaIssue(
            path: $path,
            code: 'type',
            expected: implode(' | ', $expected),
            actual: $actual,
        ));

        return false;
    }

    /**
     * @param  array<array-key, mixed>  $schema
     * @param  list<SchemaIssue>  $issues
     */
    private function checkEnumAndConst(
        array $schema,
        mixed $value,
        string $path,
        int $limit,
        array &$issues,
        bool $allowEmptyArrayAsObject = false,
    ): void {
        $enum = $schema['enum'] ?? null;

        if (is_array($enum) && array_is_list($enum) && $enum !== []) {
            $encoded = $this->canonical($value, $allowEmptyArrayAsObject);
            $matched = false;

            foreach ($enum as $candidate) {
                if ($this->canonical($candidate, $allowEmptyArrayAsObject) === $encoded) {
                    $matched = true;

                    break;
                }
            }

            if (! $matched) {
                $this->push($issues, $limit, new SchemaIssue(
                    path: $path,
                    code: 'enum',
                    expected: implode(' | ', array_map(fn (mixed $candidate): string => $this->canonical($candidate, $allowEmptyArrayAsObject), $enum)),
                    actual: $encoded,
                ));
            }
        }

        if (array_key_exists('const', $schema)) {
            $expected = $this->canonical($schema['const'], $allowEmptyArrayAsObject);
            $actual = $this->canonical($value, $allowEmptyArrayAsObject);

            if ($expected !== $actual) {
                $this->push($issues, $limit, new SchemaIssue(
                    path: $path,
                    code: 'const',
                    expected: $expected,
                    actual: $actual,
                ));
            }
        }
    }

    /**
     * @param  array<array-key, mixed>  $schema
     * @param  list<SchemaIssue>  $issues
     */
    private function checkNumber(array $schema, int|float $value, string $path, int $limit, array &$issues): void
    {
        $minimum = $schema['minimum'] ?? null;
        $exclusiveMinimum = $schema['exclusiveMinimum'] ?? null;

        if (is_int($minimum) || is_float($minimum)) {
            $failed = $exclusiveMinimum === true ? $value <= $minimum : $value < $minimum;

            if ($failed) {
                $this->push($issues, $limit, new SchemaIssue(
                    path: $path,
                    code: $exclusiveMinimum === true ? 'exclusiveMinimum' : 'minimum',
                    expected: (string) $minimum,
                    actual: (string) $value,
                ));
            }
        }

        if ((is_int($exclusiveMinimum) || is_float($exclusiveMinimum)) && $value <= $exclusiveMinimum) {
            $this->push($issues, $limit, new SchemaIssue(
                path: $path,
                code: 'exclusiveMinimum',
                expected: (string) $exclusiveMinimum,
                actual: (string) $value,
            ));
        }

        $maximum = $schema['maximum'] ?? null;
        $exclusiveMaximum = $schema['exclusiveMaximum'] ?? null;

        if (is_int($maximum) || is_float($maximum)) {
            $failed = $exclusiveMaximum === true ? $value >= $maximum : $value > $maximum;

            if ($failed) {
                $this->push($issues, $limit, new SchemaIssue(
                    path: $path,
                    code: $exclusiveMaximum === true ? 'exclusiveMaximum' : 'maximum',
                    expected: (string) $maximum,
                    actual: (string) $value,
                ));
            }
        }

        if ((is_int($exclusiveMaximum) || is_float($exclusiveMaximum)) && $value >= $exclusiveMaximum) {
            $this->push($issues, $limit, new SchemaIssue(
                path: $path,
                code: 'exclusiveMaximum',
                expected: (string) $exclusiveMaximum,
                actual: (string) $value,
            ));
        }

        $multipleOf = $schema['multipleOf'] ?? null;

        if ((is_int($multipleOf) || is_float($multipleOf)) && $multipleOf > 0 && ! $this->isMultipleOf($value, $multipleOf)) {
            $this->push($issues, $limit, new SchemaIssue(
                path: $path,
                code: 'multipleOf',
                expected: (string) $multipleOf,
                actual: (string) $value,
            ));
        }
    }

    /**
     * @param  array<array-key, mixed>  $schema
     * @param  list<SchemaIssue>  $issues
     */
    private function checkString(array $schema, string $value, string $path, int $limit, array &$issues): void
    {
        $length = mb_strlen($value, 'UTF-8');
        $minLength = $schema['minLength'] ?? null;
        $maxLength = $schema['maxLength'] ?? null;

        if (is_int($minLength) && $length < $minLength) {
            $this->push($issues, $limit, new SchemaIssue(
                path: $path,
                code: 'minLength',
                expected: (string) $minLength,
                actual: (string) $length,
            ));
        }

        if (is_int($maxLength) && $length > $maxLength) {
            $this->push($issues, $limit, new SchemaIssue(
                path: $path,
                code: 'maxLength',
                expected: (string) $maxLength,
                actual: (string) $length,
            ));
        }

        $pattern = $schema['pattern'] ?? null;

        if (is_string($pattern) && $pattern !== '') {
            $delimiter = '~';
            $escaped = str_replace($delimiter, '\\'.$delimiter, $pattern);
            $matched = @preg_match($delimiter.$escaped.$delimiter.'u', $value);

            if ($matched === false) {
                $matched = @preg_match($delimiter.$escaped.$delimiter, $value);
            }

            if ($matched === 0) {
                $this->push($issues, $limit, new SchemaIssue(
                    path: $path,
                    code: 'pattern',
                    expected: $pattern,
                    actual: $value,
                ));
            }
        }

        $format = $schema['format'] ?? null;

        if (is_string($format) && ! $this->matchesFormat($format, $value)) {
            $this->push($issues, $limit, new SchemaIssue(
                path: $path,
                code: 'format',
                expected: $format,
                actual: $value,
            ));
        }
    }

    /**
     * @param  array<array-key, mixed>  $schema
     * @param  list<mixed>  $value
     * @param  'request'|'response'  $direction
     * @param  list<SchemaIssue>  $issues
     */
    private function checkArray(
        array $schema,
        array $value,
        string $path,
        int $depth,
        string $direction,
        int $limit,
        array &$issues,
        bool $allowEmptyArrayAsObject = false,
    ): void {
        $count = count($value);
        $minItems = $schema['minItems'] ?? null;
        $maxItems = $schema['maxItems'] ?? null;

        if (is_int($minItems) && $count < $minItems) {
            $this->push($issues, $limit, new SchemaIssue(
                path: $path,
                code: 'minItems',
                expected: (string) $minItems,
                actual: (string) $count,
            ));
        }

        if (is_int($maxItems) && $count > $maxItems) {
            $this->push($issues, $limit, new SchemaIssue(
                path: $path,
                code: 'maxItems',
                expected: (string) $maxItems,
                actual: (string) $count,
            ));
        }

        if (($schema['uniqueItems'] ?? null) === true) {
            $seen = [];

            foreach ($value as $index => $item) {
                $encoded = $this->canonical($item, $allowEmptyArrayAsObject);

                if (isset($seen[$encoded])) {
                    $this->push($issues, $limit, new SchemaIssue(
                        path: sprintf('%s[%d]', $path, $index),
                        code: 'uniqueItems',
                        actual: $encoded,
                    ));

                    break;
                }

                $seen[$encoded] = true;
            }
        }

        $prefixItems = SpecReader::listValue($schema['prefixItems'] ?? null);
        $rawItems = $schema['items'] ?? null;

        if ($prefixItems !== []) {
            $prefixCount = count($prefixItems);

            foreach ($value as $index => $item) {
                if (count($issues) >= $limit) {
                    return;
                }

                if ($index < $prefixCount) {
                    $tupleSchema = $prefixItems[$index];

                    if ($tupleSchema instanceof stdClass) {
                        $tupleSchema = get_object_vars($tupleSchema);
                    }

                    if (is_array($tupleSchema)) {
                        $this->walk($item, $tupleSchema, sprintf('%s[%d]', $path, $index), $depth + 1, $direction, $limit, $issues, $allowEmptyArrayAsObject);
                    }
                } elseif ($rawItems instanceof stdClass || is_array($rawItems)) {
                    $tailSchema = $rawItems instanceof stdClass ? get_object_vars($rawItems) : $rawItems;
                    $this->walk($item, $tailSchema, sprintf('%s[%d]', $path, $index), $depth + 1, $direction, $limit, $issues, $allowEmptyArrayAsObject);
                }
            }

            if ($rawItems === false && $count > $prefixCount) {
                $this->push($issues, $limit, new SchemaIssue(
                    path: $path,
                    code: 'maxItems',
                    expected: (string) $prefixCount,
                    actual: (string) $count,
                ));
            }

            return;
        }

        $items = $rawItems;

        if ($items instanceof stdClass) {
            $items = get_object_vars($items);
        }

        if (is_array($items)) {
            foreach ($value as $index => $item) {
                if (count($issues) >= $limit) {
                    return;
                }

                $this->walk($item, $items, sprintf('%s[%d]', $path, $index), $depth + 1, $direction, $limit, $issues, $allowEmptyArrayAsObject);
            }
        }
    }

    /**
     * @param  array<array-key, mixed>  $schema
     * @param  array<array-key, mixed>  $value
     * @param  'request'|'response'  $direction
     * @param  list<SchemaIssue>  $issues
     */
    private function checkObject(
        array $schema,
        array $value,
        string $path,
        int $depth,
        string $direction,
        int $limit,
        array &$issues,
        bool $allowEmptyArrayAsObject = false,
    ): void {
        $properties = SpecReader::objectMap($schema['properties'] ?? null);

        foreach (SpecReader::stringList($schema['required'] ?? null) as $requiredName) {
            if (array_key_exists($requiredName, $value)) {
                continue;
            }

            $rawProp = $properties[$requiredName] ?? null;
            if ($rawProp instanceof stdClass) {
                $rawProp = get_object_vars($rawProp);
            }
            $propertySchema = is_array($rawProp) ? $rawProp : null;

            if ($propertySchema !== null && $this->isSkippedForDirection($propertySchema, $direction)) {
                continue;
            }

            $this->push($issues, $limit, new SchemaIssue(
                path: $this->childPath($path, $requiredName),
                code: 'required',
            ));
        }

        foreach ($value as $name => $item) {
            if (count($issues) >= $limit) {
                return;
            }

            $key = (string) $name;

            if (array_key_exists($key, $properties)) {
                $propTarget = $properties[$key];
                if ($propTarget instanceof stdClass || is_array($propTarget)) {
                    $this->walk($item, $propTarget, $this->childPath($path, $key), $depth + 1, $direction, $limit, $issues, $allowEmptyArrayAsObject);
                }

                continue;
            }

            $additional = $schema['additionalProperties'] ?? null;

            if ($additional === false) {
                $this->push($issues, $limit, new SchemaIssue(
                    path: $this->childPath($path, $key),
                    code: 'additional',
                ));
            } elseif ($additional instanceof stdClass || is_array($additional)) {
                $this->walk($item, $additional, $this->childPath($path, $key), $depth + 1, $direction, $limit, $issues, $allowEmptyArrayAsObject);
            }
        }
    }

    /**
     * @param  array<array-key, mixed>  $schema
     * @param  'request'|'response'  $direction
     * @param  list<SchemaIssue>  $issues
     */
    private function checkNot(
        array $schema,
        mixed $value,
        string $path,
        int $depth,
        string $direction,
        int $limit,
        array &$issues,
        bool $allowEmptyArrayAsObject = false,
    ): void {
        if (! array_key_exists('not', $schema) || count($issues) >= $limit) {
            return;
        }

        $notSchema = $schema['not'];

        if ($notSchema === true) {
            $this->push($issues, $limit, new SchemaIssue(
                path: $path,
                code: 'variant',
                actual: $this->inferActualType($value, $schema, $allowEmptyArrayAsObject),
            ));

            return;
        }

        if ($notSchema instanceof stdClass) {
            $notSchema = get_object_vars($notSchema);
        }

        if (! is_array($notSchema)) {
            return;
        }

        $probe = [];
        $this->walk($value, $notSchema, $path, $depth + 1, $direction, 1, $probe, $allowEmptyArrayAsObject);

        if ($probe === []) {
            $this->push($issues, $limit, new SchemaIssue(
                path: $path,
                code: 'variant',
                actual: $this->inferActualType($value, $schema, $allowEmptyArrayAsObject),
            ));
        }
    }

    /**
     * @param  array<array-key, mixed>  $schema
     * @param  'request'|'response'  $direction
     * @param  list<SchemaIssue>  $issues
     */
    private function checkVariants(
        array $schema,
        mixed $value,
        string $path,
        int $depth,
        string $direction,
        int $limit,
        array &$issues,
        bool $widenNull = false,
        bool $allowEmptyArrayAsObject = false,
    ): void {
        foreach (['oneOf', 'anyOf'] as $keyword) {
            $branches = SpecReader::listValue($schema[$keyword] ?? null);

            if ($branches === [] || count($issues) >= $limit) {
                continue;
            }

            $matchCount = 0;
            $requireExactSingleMatch = $keyword === 'oneOf' && ! $widenNull;

            foreach ($branches as $branch) {
                if ($branch instanceof stdClass) {
                    $branch = get_object_vars($branch);
                }

                if (! is_array($branch)) {
                    continue;
                }

                $candidate = $widenNull ? $this->withNullable($branch) : $branch;
                $probe = [];
                $this->walk($value, $candidate, $path, $depth + 1, $direction, 1, $probe, $allowEmptyArrayAsObject);

                if ($probe === []) {
                    $matchCount++;

                    if (! $requireExactSingleMatch || $matchCount > 1) {
                        break;
                    }
                }
            }

            $valid = $requireExactSingleMatch ? $matchCount === 1 : $matchCount >= 1;

            if (! $valid) {
                $this->push($issues, $limit, new SchemaIssue(
                    path: $path,
                    code: 'variant',
                    actual: $this->inferActualType($value, $schema, $allowEmptyArrayAsObject),
                ));
            }
        }
    }

    /**
     * @param  array<array-key, mixed>  $rawSchema
     * @param  'request'|'response'  $direction
     * @param  list<SchemaIssue>  $issues
     */
    private function checkConjuncts(
        array $rawSchema,
        mixed $value,
        string $path,
        int $depth,
        string $direction,
        int $limit,
        array &$issues,
        bool $widenNull = false,
        bool $allowEmptyArrayAsObject = false,
    ): void {
        foreach ($this->conjunctsOf($rawSchema) as $conjunct) {
            if (count($issues) >= $limit) {
                return;
            }

            $own = $conjunct;
            unset(
                $own['required'],
                $own['additionalProperties'],
                $own['properties'],
                $own['items'],
                $own['prefixItems'],
                $own['not'],
                $own['oneOf'],
                $own['anyOf'],
                $own['allOf'],
            );

            if ($widenNull) {
                $own['nullable'] = true;
            }

            $probe = [];
            $this->walk($value, $own, $path, $depth + 1, $direction, $limit, $probe, $allowEmptyArrayAsObject);

            foreach ($probe as $issue) {
                $alreadyKnown = false;

                foreach ($issues as $existing) {
                    if ($existing->path === $issue->path && $existing->code === $issue->code) {
                        $alreadyKnown = true;

                        break;
                    }
                }

                if (! $alreadyKnown) {
                    $this->push($issues, $limit, $issue);
                }
            }
        }
    }

    /**
     * Resolves `$ref` chains and flattens `allOf` keywords while preserving the
     * tightest bounds and composing overlapping `properties`/`items` subschemas.
     *
     * @param  array<array-key, mixed>|stdClass  $rawSchema
     * @param  array<string, true>  $visited
     * @return array<array-key, mixed>|null
     */
    public function resolveSchema(array|stdClass $rawSchema, array $visited = []): ?array
    {
        if ($rawSchema instanceof stdClass) {
            $rawSchema = get_object_vars($rawSchema);
        }

        $isPureTopRef = $visited === []
            && count($rawSchema) === 1
            && isset($rawSchema['$ref'])
            && is_string($rawSchema['$ref']);
        $pureRefKey = $isPureTopRef ? $rawSchema['$ref'] : null;

        if ($pureRefKey !== null && isset($this->resolvedRefMemo[$pureRefKey])) {
            return $this->resolvedRefMemo[$pureRefKey];
        }

        $current = $rawSchema;
        $siblings = [];

        while (isset($current['$ref']) && is_string($current['$ref'])) {
            $ref = $current['$ref'];

            if (isset($visited[$ref])) {
                return null;
            }

            $visited[$ref] = true;
            $own = $current;
            unset($own['$ref']);
            $siblings = [...$own, ...$siblings];

            $target = $this->pointer($ref);

            if ($target instanceof stdClass) {
                $target = get_object_vars($target);
            }

            if (! is_array($target)) {
                return null;
            }

            $current = $target;
        }

        $merged = $siblings !== [] ? [...$current, ...$siblings] : $current;
        $allOf = SpecReader::listValue($merged['allOf'] ?? null);

        if ($allOf === []) {
            if ($pureRefKey !== null) {
                $this->resolvedRefMemo[$pureRefKey] = $merged;
            }

            return $merged;
        }

        $flattened = $merged;
        unset($flattened['allOf']);
        $properties = SpecReader::objectMap($flattened['properties'] ?? null);
        $required = SpecReader::stringList($flattened['required'] ?? null);

        foreach ($allOf as $member) {
            if ($member instanceof stdClass) {
                $member = get_object_vars($member);
            }

            if (! is_array($member)) {
                continue;
            }

            $resolvedMember = $this->resolveSchema($member, $visited);

            if ($resolvedMember === null) {
                continue;
            }

            $this->mergeAllOfConstraints($flattened, $resolvedMember);

            foreach (SpecReader::objectMap($resolvedMember['properties'] ?? null) as $propName => $propSchema) {
                if (! array_key_exists($propName, $properties)) {
                    $properties[$propName] = $propSchema;
                } else {
                    $properties[$propName] = $this->composeSubschemas($properties[$propName], $propSchema);
                }
            }

            foreach (SpecReader::stringList($resolvedMember['required'] ?? null) as $reqName) {
                if (! in_array($reqName, $required, true)) {
                    $required[] = $reqName;
                }
            }
        }

        if ($properties !== []) {
            $flattened['properties'] = $properties;
        }

        if ($required !== []) {
            $flattened['required'] = $required;
        }

        if ($pureRefKey !== null) {
            $this->resolvedRefMemo[$pureRefKey] = $flattened;
        }

        return $flattened;
    }

    /**
     * Merges non-property keywords from an `allOf` member into `$flattened`,
     * tightening numeric/length/item bounds rather than discarding the second
     * member's constraint.
     *
     * @param  array<array-key, mixed>  $flattened
     * @param  array<array-key, mixed>  $member
     */
    private function mergeAllOfConstraints(array &$flattened, array $member): void
    {
        $maxBounds = ['minLength', 'minItems', 'minProperties', 'minimum'];
        $minBounds = ['maxLength', 'maxItems', 'maxProperties', 'maximum'];

        foreach ($member as $key => $val) {
            if (in_array($key, ['properties', 'required'], true)) {
                continue;
            }

            if (! array_key_exists($key, $flattened)) {
                $flattened[$key] = $val;

                continue;
            }

            $existing = $flattened[$key];

            if (in_array($key, $maxBounds, true) && (is_int($existing) || is_float($existing)) && (is_int($val) || is_float($val))) {
                if ($val > $existing) {
                    $flattened[$key] = $val;
                }
            } elseif (in_array($key, $minBounds, true) && (is_int($existing) || is_float($existing)) && (is_int($val) || is_float($val))) {
                if ($val < $existing) {
                    $flattened[$key] = $val;
                }
            } elseif ($key === 'exclusiveMinimum') {
                if ((is_int($existing) || is_float($existing)) && (is_int($val) || is_float($val))) {
                    if ($val > $existing) {
                        $flattened[$key] = $val;
                    }
                } elseif ($val === true || is_int($val) || is_float($val)) {
                    $flattened[$key] = $val;
                }
            } elseif ($key === 'exclusiveMaximum') {
                if ((is_int($existing) || is_float($existing)) && (is_int($val) || is_float($val))) {
                    if ($val < $existing) {
                        $flattened[$key] = $val;
                    }
                } elseif ($val === true || is_int($val) || is_float($val)) {
                    $flattened[$key] = $val;
                }
            } elseif ($key === 'uniqueItems') {
                $flattened[$key] = ($existing === true) || ($val === true);
            } elseif ($key === 'additionalProperties') {
                if ($existing === false || $val === false) {
                    $flattened[$key] = false;
                } elseif (($existing instanceof stdClass || is_array($existing)) && ($val instanceof stdClass || is_array($val))) {
                    $flattened[$key] = $this->composeSubschemas($existing, $val);
                } elseif ($val instanceof stdClass || is_array($val)) {
                    $flattened[$key] = $val;
                }
            } elseif ($key === 'items') {
                if (($existing instanceof stdClass || is_array($existing)) && ($val instanceof stdClass || is_array($val))) {
                    $flattened[$key] = $this->composeSubschemas($existing, $val);
                }
            }
        }
    }

    /**
     * @return array<string, mixed>
     */
    private function composeSubschemas(mixed $first, mixed $second): array
    {
        $a = $first instanceof stdClass ? get_object_vars($first) : (is_array($first) ? $first : []);
        $b = $second instanceof stdClass ? get_object_vars($second) : (is_array($second) ? $second : []);

        if ($a === $b) {
            return $a;
        }

        $branches = [];

        if (count($a) === 1 && isset($a['allOf']) && is_array($a['allOf']) && array_is_list($a['allOf'])) {
            $branches = [...$branches, ...$a['allOf']];
        } else {
            $branches[] = $a;
        }

        if (count($b) === 1 && isset($b['allOf']) && is_array($b['allOf']) && array_is_list($b['allOf'])) {
            $branches = [...$branches, ...$b['allOf']];
        } else {
            $branches[] = $b;
        }

        return ['allOf' => $branches];
    }

    /**
     * @param  array<array-key, mixed>  $rawSchema
     * @param  array<string, true>  $visited
     * @return list<array<array-key, mixed>>
     */
    private function conjunctsOf(array $rawSchema, array $visited = []): array
    {
        $current = $rawSchema;
        $siblings = [];

        while (isset($current['$ref']) && is_string($current['$ref'])) {
            $ref = $current['$ref'];

            if (isset($visited[$ref])) {
                return [];
            }

            $visited[$ref] = true;
            $own = $current;
            unset($own['$ref']);
            $siblings = [...$own, ...$siblings];

            $target = $this->pointer($ref);

            if ($target instanceof stdClass) {
                $target = get_object_vars($target);
            }

            if (! is_array($target)) {
                return [];
            }

            $current = $target;
        }

        $combined = $siblings !== [] ? [...$current, ...$siblings] : $current;
        $allOf = SpecReader::listValue($combined['allOf'] ?? null);

        if ($allOf === []) {
            return [];
        }

        $members = [];

        foreach ($allOf as $member) {
            if ($member instanceof stdClass) {
                $member = get_object_vars($member);
            }

            if (! is_array($member)) {
                continue;
            }

            $nestedConjuncts = $this->conjunctsOf($member, $visited);

            if ($nestedConjuncts !== []) {
                foreach ($nestedConjuncts as $nested) {
                    $members[] = $nested;
                }
            }

            $resolved = $this->resolveSchema($member, $visited);

            if ($resolved !== null) {
                $members[] = $resolved;
            }
        }

        return $members;
    }

    /**
     * @param  array<array-key, mixed>  $schema
     */
    public function schemaAllowsNull(array $schema): bool
    {
        if (($schema['nullable'] ?? null) === true) {
            return true;
        }

        if (in_array('null', $this->declaredTypes($schema), true)) {
            return true;
        }

        foreach (['anyOf', 'oneOf'] as $keyword) {
            foreach (SpecReader::listValue($schema[$keyword] ?? null) as $branch) {
                if (! is_array($branch)) {
                    continue;
                }

                $resolved = $this->resolveSchema($branch);

                if ($resolved !== null && $this->schemaAllowsNull($resolved)) {
                    return true;
                }
            }
        }

        return false;
    }

    /**
     * @param  array<array-key, mixed>  $branch
     * @return array<array-key, mixed>
     */
    private function withNullable(array $branch): array
    {
        $resolved = $this->resolveSchema($branch);

        if ($resolved === null) {
            return $branch;
        }

        $resolved['nullable'] = true;

        return $resolved;
    }

    /**
     * @param  array<array-key, mixed>  $property
     * @param  'request'|'response'  $direction
     */
    private function isSkippedForDirection(array $property, string $direction): bool
    {
        $resolved = $this->resolveSchema($property);

        if ($resolved === null) {
            return false;
        }

        return $direction === 'request'
            ? ($resolved['readOnly'] ?? null) === true
            : ($resolved['writeOnly'] ?? null) === true;
    }

    /**
     * @param  array<array-key, mixed>  $schema
     * @return list<string>
     */
    public function declaredTypes(array $schema): array
    {
        $type = $schema['type'] ?? null;

        if (is_string($type) && $type !== '') {
            return [$type];
        }

        if (is_array($type) && array_is_list($type)) {
            return array_values(array_filter($type, static fn (mixed $item): bool => is_string($item) && $item !== ''));
        }

        return [];
    }

    /**
     * @param  array<array-key, mixed>  $node
     * @return array<array-key, mixed>|null
     */
    public function dereferenceTarget(array $node): ?array
    {
        $visited = [];
        $current = $node;

        while (isset($current['$ref']) && is_string($current['$ref'])) {
            $ref = $current['$ref'];

            if (isset($visited[$ref])) {
                return null;
            }

            $visited[$ref] = true;
            $target = $this->pointer($ref);

            if (! is_array($target)) {
                return null;
            }

            $siblings = $current;
            unset($siblings['$ref']);
            $current = $siblings !== [] ? [...$target, ...$siblings] : $target;
        }

        return $current;
    }

    public function pointerExists(string $reference): bool
    {
        return $this->pointer($reference) !== null;
    }

    private function pointer(string $reference): mixed
    {
        if (! str_starts_with($reference, '#/components/')) {
            return null;
        }

        $current = $this->document;

        foreach (explode('/', substr($reference, 2)) as $segment) {
            $segment = str_replace(['~1', '~0'], ['/', '~'], $segment);

            if (! is_array($current) || ! array_key_exists($segment, $current)) {
                return null;
            }

            $current = $current[$segment];
        }

        return $current;
    }

    /**
     * @param  array<array-key, mixed>  $content
     * @return array<array-key, mixed>|null
     */
    public function firstJsonMediaSchema(array $content): ?array
    {
        $fallback = null;

        foreach ($content as $mediaType => $mediaValue) {
            $base = strtolower(trim(explode(';', (string) $mediaType, 2)[0]));
            $media = SpecReader::objectMap($mediaValue);
            $schema = $media['schema'] ?? null;

            if ($schema instanceof stdClass) {
                $schema = get_object_vars($schema);
            }

            if (! is_array($schema)) {
                continue;
            }

            if ($base === 'application/json') {
                return $schema;
            }

            if ($fallback === null && str_ends_with($base, '+json')) {
                $fallback = $schema;
            }
        }

        return $fallback;
    }

    private function matchesFormat(string $format, string $value): bool
    {
        return match ($format) {
            'date' => preg_match('/^\d{4}-\d{2}-\d{2}$/', $value) === 1 && $this->isCalendarDate($value),
            'date-time' => preg_match('/^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/', $value) === 1
                && $this->isCalendarDate(substr($value, 0, 10)),
            'email' => preg_match('/^[^\s@]+@[^\s@]+\.[^\s@]+$/', $value) === 1,
            'uuid' => preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $value) === 1,
            'uri' => preg_match('/^[A-Za-z][A-Za-z\d+.-]*:/', $value) === 1
                && filter_var($value, FILTER_VALIDATE_URL) !== false,
            default => true,
        };
    }

    private function isCalendarDate(string $date): bool
    {
        $parsed = DateTimeImmutable::createFromFormat('!Y-m-d', $date);

        return $parsed !== false && $parsed->format('Y-m-d') === $date;
    }

    private function isMultipleOf(int|float $value, int|float $divisor): bool
    {
        $quotient = (float) $value / (float) $divisor;

        // Only floating-point rounding is forgiven, and that grows by machine epsilon.
        return abs($quotient - round($quotient)) < max(1e-9, 2 * PHP_FLOAT_EPSILON * abs($quotient));
    }

    private function childPath(string $path, string $name): string
    {
        if (preg_match(self::IDENTIFIER_PATTERN, $name) === 1) {
            return $path === '' ? $name : $path.'.'.$name;
        }

        return sprintf('%s[%s]', $path, json_encode($name, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
    }

    /**
     * JSON encoding with sorted keys. A `stdClass` is always an object, except for
     * PHP attribute literals, which can only spell `{}` as `[]`.
     */
    private function canonical(mixed $value, bool $allowEmptyArrayAsObject = false): string
    {
        $isJsonObject = $value instanceof stdClass && ! $allowEmptyArrayAsObject;

        if ($value instanceof stdClass) {
            $value = (array) $value;
        }

        if (is_array($value)) {
            if (! $isJsonObject && array_is_list($value)) {
                return '['.implode(',', array_map(fn (mixed $item): string => $this->canonical($item, $allowEmptyArrayAsObject), $value)).']';
            }

            $keys = array_map(static fn (int|string $key): string => (string) $key, array_keys($value));
            sort($keys, SORT_STRING);

            $entries = [];

            foreach ($keys as $key) {
                $entries[] = json_encode($key, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE).':'.$this->canonical($value[$key], $allowEmptyArrayAsObject);
            }

            return '{'.implode(',', $entries).'}';
        }

        $encoded = json_encode($value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);

        return $encoded !== false ? $encoded : (string) $value;
    }

    /**
     * @param  list<SchemaIssue>  $issues
     */
    private function push(array &$issues, int $limit, SchemaIssue $issue): void
    {
        if (count($issues) < $limit) {
            $issues[] = $issue;
        }
    }
}
