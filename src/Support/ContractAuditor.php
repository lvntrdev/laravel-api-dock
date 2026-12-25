<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Support;

use DateTimeImmutable;
use Lvntr\ApiDock\Export\SpecReader;

/**
 * Audits a generated OpenAPI document for contract integrity and AI metadata
 * completeness.
 *
 * Errors flag broken contracts — dangling `$ref` pointers, duplicate operation
 * or MCP tool identifiers, malformed changelog dates, and `#[AiExample]`
 * payloads that no longer match the operation's schemas. Warnings flag missing
 * editorial guidance (`summary`, `AiHint`, `AiExample`, `2xx` schema) and
 * become CI failures only under `--strict`.
 */
final readonly class ContractAuditor
{
    /**
     * @param  array<string, mixed>  $document
     */
    public function audit(array $document): AuditResult
    {
        $reader = new SpecReader($document);
        $validator = new SchemaValidator($document);
        $operations = $reader->operations();
        $issues = [];

        $seenOperationIds = [];
        $seenToolNames = [];

        foreach ($operations as $entry) {
            $path = $entry['path'];
            $method = $entry['method'];
            $operation = $entry['operation'];
            $label = strtoupper($method).' '.$path;

            $this->checkReferences($validator, $entry['pathParameters'], $path, $method, $label, $issues);
            $this->checkReferences($validator, $operation, $path, $method, $label, $issues);

            $operationId = SpecReader::nonEmptyString($operation['operationId'] ?? null);

            if ($operationId !== null) {
                if (isset($seenOperationIds[$operationId])) {
                    $issues[] = new AuditIssue(
                        severity: AuditIssue::SEVERITY_ERROR,
                        path: $path,
                        operation: $method,
                        code: 'duplicate_operation_id',
                        message: sprintf(
                            '%s reuses operationId "%s" already declared on %s.',
                            $label,
                            $operationId,
                            $seenOperationIds[$operationId],
                        ),
                    );
                } else {
                    $seenOperationIds[$operationId] = $label;
                }
            }

            $aiTool = SpecReader::objectMap($operation['x-ai-tool'] ?? null);
            $toolEnabled = ($aiTool['enabled'] ?? true) !== false;
            $toolName = SpecReader::nonEmptyString($aiTool['name'] ?? null);

            if ($toolEnabled && $toolName !== null) {
                if (isset($seenToolNames[$toolName])) {
                    $issues[] = new AuditIssue(
                        severity: AuditIssue::SEVERITY_ERROR,
                        path: $path,
                        operation: $method,
                        code: 'duplicate_tool_name',
                        message: sprintf(
                            '%s reuses explicit MCP tool name "%s" already declared on %s.',
                            $label,
                            $toolName,
                            $seenToolNames[$toolName],
                        ),
                    );
                } else {
                    $seenToolNames[$toolName] = $label;
                }
            }

            $this->checkChangelog($operation, $path, $method, $label, $issues);
            $this->checkExamples($validator, $entry['pathParameters'], $operation, $path, $method, $label, $issues);
            $this->checkCompleteness($validator, $operation, $path, $method, $label, $issues);
        }

        return new AuditResult(
            operationsAudited: count($operations),
            issues: $issues,
        );
    }

    /**
     * Walks an arbitrary node to catch dangling local `#/components/...` pointers
     * before an exporter or UI panel silently collapses them into `{}`.
     *
     * @param  list<AuditIssue>  $issues
     * @param  array<string, true>  $reported
     */
    private function checkReferences(
        SchemaValidator $validator,
        mixed $node,
        string $path,
        string $method,
        string $label,
        array &$issues,
        array &$reported = [],
    ): void {
        if (! is_array($node)) {
            return;
        }

        $ref = $node['$ref'] ?? null;

        if (is_string($ref) && ! isset($reported[$ref])) {
            if (! str_starts_with($ref, '#/components/') || ! $validator->pointerExists($ref)) {
                $reported[$ref] = true;
                $issues[] = new AuditIssue(
                    severity: AuditIssue::SEVERITY_ERROR,
                    path: $path,
                    operation: $method,
                    code: 'unresolved_reference',
                    message: sprintf('%s references "%s", which could not be resolved in components.', $label, $ref),
                );
            }
        }

        foreach ($node as $key => $child) {
            if ($key === '$ref') {
                continue;
            }

            $this->checkReferences($validator, $child, $path, $method, $label, $issues, $reported);
        }
    }

    /**
     * @param  array<array-key, mixed>  $operation
     * @param  list<AuditIssue>  $issues
     */
    private function checkChangelog(
        array $operation,
        string $path,
        string $method,
        string $label,
        array &$issues,
    ): void {
        foreach (SpecReader::listValue($operation['x-api-dock-changelog'] ?? null) as $entryValue) {
            $entry = SpecReader::objectMap($entryValue);
            $date = is_string($entry['date'] ?? null) ? $entry['date'] : '';

            if (! $this->isValidCalendarDate($date)) {
                $issues[] = new AuditIssue(
                    severity: AuditIssue::SEVERITY_ERROR,
                    path: $path,
                    operation: $method,
                    code: 'invalid_changelog_date',
                    message: sprintf('%s has an AiChangelog entry with an invalid Y-m-d date "%s".', $label, $date),
                );
            }
        }
    }

    /**
     * @param  list<mixed>  $pathParameters
     * @param  array<array-key, mixed>  $operation
     * @param  list<AuditIssue>  $issues
     */
    private function checkExamples(
        SchemaValidator $validator,
        array $pathParameters,
        array $operation,
        string $path,
        string $method,
        string $label,
        array &$issues,
    ): void {
        $examples = SpecReader::listValue($operation['x-ai-examples'] ?? null);

        if ($examples === []) {
            return;
        }

        $parameterSchemas = $this->parameterSchemas($validator, $pathParameters, $operation);
        $requestBody = $validator->requestBodySchema($operation);
        $responseSchemas = $validator->responseSchemas($operation);

        foreach ($examples as $index => $exampleValue) {
            $example = SpecReader::objectMap($exampleValue);
            $name = SpecReader::nonEmptyString($example['name'] ?? null) ?? sprintf('#%d', $index + 1);
            $request = $example['request'] ?? [];
            $response = $example['response'] ?? [];

            $this->validateExampleRequest(
                $validator,
                $parameterSchemas,
                $requestBody,
                $request,
                $name,
                $path,
                $method,
                $label,
                $issues,
            );

            $this->validateExampleResponse(
                $validator,
                $responseSchemas,
                $response,
                $name,
                $path,
                $method,
                $label,
                $issues,
            );
        }
    }

    /**
     * Validates an `AiExample::$request` payload.
     *
     * Authors write `request: ['id' => 'res_42']` for parameter-only operations
     * and either pure body fields or parameter+body fields for operations with a
     * JSON body. Parameter keys are checked against their parameter schemas when
     * they are not part of the body, and the body payload is checked against the
     * JSON request body schema.
     *
     * @param  array<string, array{in: string, schema: array<array-key, mixed>}>  $parameterSchemas
     * @param  array{schema: array<array-key, mixed>, required: bool}|null  $requestBody
     * @param  list<AuditIssue>  $issues
     */
    private function validateExampleRequest(
        SchemaValidator $validator,
        array $parameterSchemas,
        ?array $requestBody,
        mixed $request,
        string $exampleName,
        string $path,
        string $method,
        string $label,
        array &$issues,
    ): void {
        if ($request === []) {
            return;
        }

        if ($requestBody !== null) {
            $directIssues = $validator->validate($request, $requestBody['schema'], 'request', allowEmptyArrayAsObject: true);

            if ($directIssues === []) {
                return;
            }

            // If the author included path/query/header parameters alongside body
            // fields in `request`, split known parameter keys out and validate both.
            if (is_array($request) && ! array_is_list($request) && $parameterSchemas !== []) {
                $resolvedBody = $validator->resolveSchema($requestBody['schema']);
                $bodyProperties = SpecReader::objectMap($resolvedBody['properties'] ?? null);
                $remainingBody = [];
                $paramIssues = [];
                $extractedAny = false;

                foreach ($request as $key => $val) {
                    $field = (string) $key;

                    if (! array_key_exists($field, $bodyProperties) && isset($parameterSchemas[$field])) {
                        $extractedAny = true;
                        $coerced = $this->coerceWireScalar($val, $parameterSchemas[$field]['schema'], $validator);

                        foreach ($validator->validate($coerced, $parameterSchemas[$field]['schema'], 'request', allowEmptyArrayAsObject: true) as $issue) {
                            $paramIssues[] = new SchemaIssue(
                                path: $issue->path !== '' ? $field.'.'.$issue->path : $field,
                                code: $issue->code,
                                expected: $issue->expected,
                                actual: $issue->actual,
                            );
                        }

                        continue;
                    }

                    $remainingBody[$field] = $val;
                }

                if ($extractedAny) {
                    $bodyIssues = ($remainingBody === [] && ! $requestBody['required'])
                        ? []
                        : $validator->validate($remainingBody, $requestBody['schema'], 'request', allowEmptyArrayAsObject: true);
                    $combined = [...$paramIssues, ...$bodyIssues];

                    if ($combined === []) {
                        return;
                    }

                    $directIssues = $combined;
                }
            }

            $issues[] = new AuditIssue(
                severity: AuditIssue::SEVERITY_ERROR,
                path: $path,
                operation: $method,
                code: 'example_request_invalid',
                message: sprintf(
                    '%s example "%s" request does not match schema (%s).',
                    $label,
                    $exampleName,
                    $directIssues[0]->describe(),
                ),
            );

            return;
        }

        // Parameter-only operation: check keys matching declared parameter schemas.
        if (is_array($request) && ! array_is_list($request) && $parameterSchemas !== []) {
            foreach ($request as $key => $val) {
                $field = (string) $key;

                if (! isset($parameterSchemas[$field])) {
                    continue;
                }

                $coerced = $this->coerceWireScalar($val, $parameterSchemas[$field]['schema'], $validator);
                $paramIssues = $validator->validate($coerced, $parameterSchemas[$field]['schema'], 'request', allowEmptyArrayAsObject: true);

                if ($paramIssues !== []) {
                    $first = $paramIssues[0];
                    $prefixed = new SchemaIssue(
                        path: $first->path !== '' ? $field.'.'.$first->path : $field,
                        code: $first->code,
                        expected: $first->expected,
                        actual: $first->actual,
                    );

                    $issues[] = new AuditIssue(
                        severity: AuditIssue::SEVERITY_ERROR,
                        path: $path,
                        operation: $method,
                        code: 'example_request_invalid',
                        message: sprintf(
                            '%s example "%s" request parameter "%s" does not match schema (%s).',
                            $label,
                            $exampleName,
                            $field,
                            $prefixed->describe(),
                        ),
                    );

                    return;
                }
            }
        }
    }

    /**
     * An `AiExample::$response` may document a success OR an interesting error
     * (`docs/ai-metadata-authoring.md` §3), so it passes when it satisfies at
     * least one declared JSON response schema on the operation.
     *
     * @param  array<int|string, array<array-key, mixed>>  $responseSchemas
     * @param  list<AuditIssue>  $issues
     */
    private function validateExampleResponse(
        SchemaValidator $validator,
        array $responseSchemas,
        mixed $response,
        string $exampleName,
        string $path,
        string $method,
        string $label,
        array &$issues,
    ): void {
        if ($response === [] || $responseSchemas === []) {
            return;
        }

        $closestError = 'schema mismatch';
        $has2xxCandidate = false;

        foreach ($responseSchemas as $status => $schema) {
            $statusCode = (string) $status;
            $schemaIssues = $validator->validate($response, $schema, 'response', allowEmptyArrayAsObject: true);

            if ($schemaIssues === []) {
                return;
            }

            $is2xx = str_starts_with($statusCode, '2') || strtoupper($statusCode) === '2XX';

            if (! $has2xxCandidate && ($closestError === 'schema mismatch' || $is2xx)) {
                $closestError = sprintf('HTTP %s -> %s', $statusCode, $schemaIssues[0]->describe());
                $has2xxCandidate = $is2xx;
            }
        }

        $issues[] = new AuditIssue(
            severity: AuditIssue::SEVERITY_ERROR,
            path: $path,
            operation: $method,
            code: 'example_response_invalid',
            message: sprintf(
                '%s example "%s" response matches none of the declared response schemas (%s).',
                $label,
                $exampleName,
                $closestError,
            ),
        );
    }

    /**
     * @param  array<array-key, mixed>  $operation
     * @param  list<AuditIssue>  $issues
     */
    private function checkCompleteness(
        SchemaValidator $validator,
        array $operation,
        string $path,
        string $method,
        string $label,
        array &$issues,
    ): void {
        $summary = SpecReader::nonEmptyString($operation['summary'] ?? null);
        $description = SpecReader::nonEmptyString($operation['description'] ?? null);

        if ($summary === null && $description === null) {
            $issues[] = new AuditIssue(
                severity: AuditIssue::SEVERITY_WARNING,
                path: $path,
                operation: $method,
                code: 'missing_summary',
                message: sprintf('%s has neither a summary nor a description.', $label),
            );
        }

        if (SpecReader::nonEmptyString($operation['x-ai-hint'] ?? null) === null) {
            $issues[] = new AuditIssue(
                severity: AuditIssue::SEVERITY_WARNING,
                path: $path,
                operation: $method,
                code: 'missing_ai_hint',
                message: sprintf('%s has no #[AiHint] guidance.', $label),
            );
        }

        if (SpecReader::listValue($operation['x-ai-examples'] ?? null) === []) {
            $issues[] = new AuditIssue(
                severity: AuditIssue::SEVERITY_WARNING,
                path: $path,
                operation: $method,
                code: 'missing_ai_examples',
                message: sprintf('%s has no #[AiExample] scenarios.', $label),
            );
        }

        if (in_array(strtolower($method), ['head', 'options'], true)) {
            return;
        }

        $responses = SpecReader::objectMap($operation['responses'] ?? null);
        $hasEmptySuccess = isset($responses['204']) || isset($responses['202']);

        if ($hasEmptySuccess) {
            return;
        }

        $hasSuccessSchema = false;

        foreach ($validator->responseSchemas($operation) as $status => $_schema) {
            $statusCode = (string) $status;

            if (str_starts_with($statusCode, '2') || strtoupper($statusCode) === '2XX') {
                $hasSuccessSchema = true;

                break;
            }
        }

        if (! $hasSuccessSchema) {
            $issues[] = new AuditIssue(
                severity: AuditIssue::SEVERITY_WARNING,
                path: $path,
                operation: $method,
                code: 'missing_response_schema',
                message: sprintf('%s declares no 2xx JSON response schema.', $label),
            );
        }
    }

    /**
     * @param  list<mixed>  $pathParameters
     * @param  array<array-key, mixed>  $operation
     * @return array<string, array{in: string, schema: array<array-key, mixed>}>
     */
    private function parameterSchemas(
        SchemaValidator $validator,
        array $pathParameters,
        array $operation,
    ): array {
        $merged = [];

        foreach ([...$pathParameters, ...SpecReader::listValue($operation['parameters'] ?? null)] as $candidate) {
            if (! is_array($candidate)) {
                continue;
            }

            $parameter = $validator->dereferenceTarget($candidate);

            if ($parameter === null) {
                continue;
            }

            $name = SpecReader::nonEmptyString($parameter['name'] ?? null);
            $in = SpecReader::nonEmptyString($parameter['in'] ?? null);
            $schema = $parameter['schema'] ?? null;

            if ($name === null || $in === null || ! is_array($schema)) {
                continue;
            }

            $merged[$in.':'.$name] = ['name' => $name, 'in' => $in, 'schema' => $schema];
        }

        $byName = [];

        foreach ($merged as $item) {
            $byName[$item['name']] = ['in' => $item['in'], 'schema' => $item['schema']];
        }

        return $byName;
    }

    /**
     * Path, query, and header values travel as strings on the wire, so an author
     * writing `request: ['id' => '42']` for an integer path parameter is writing
     * a valid wire representation. Non-numeric strings (`'abc'`) stay untouched
     * so the schema check still flags them.
     *
     * @param  array<array-key, mixed>  $rawSchema
     */
    private function coerceWireScalar(mixed $value, array $rawSchema, SchemaValidator $validator): mixed
    {
        if (! is_string($value)) {
            return $value;
        }

        $resolved = $validator->resolveSchema($rawSchema);

        if ($resolved === null) {
            return $value;
        }

        $types = $validator->declaredTypes($resolved);

        if (in_array('string', $types, true)) {
            return $value;
        }

        if (in_array('integer', $types, true) && preg_match('/^-?\d+$/', $value) === 1) {
            return (int) $value;
        }

        if (in_array('number', $types, true) && is_numeric($value)) {
            return (float) $value;
        }

        if (in_array('boolean', $types, true) && in_array(strtolower($value), ['true', 'false', '1', '0'], true)) {
            return in_array(strtolower($value), ['true', '1'], true);
        }

        return $value;
    }

    private function isValidCalendarDate(string $date): bool
    {
        if ($date === '') {
            return false;
        }

        $parsed = DateTimeImmutable::createFromFormat('!Y-m-d', $date);

        return $parsed !== false && $parsed->format('Y-m-d') === $date;
    }
}
