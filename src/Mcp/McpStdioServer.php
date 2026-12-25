<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Mcp;

use Illuminate\Contracts\Auth\Authenticatable;
use Illuminate\Contracts\Foundation\Application as ApplicationContract;
use Illuminate\Contracts\Http\Kernel;
use Illuminate\Foundation\Bootstrap\HandleExceptions;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Facade;
use JsonException;
use Lvntr\ApiDock\ApiDockServiceProvider;
use Lvntr\ApiDock\Export\LlmsTxtExporter;
use Lvntr\ApiDock\Export\McpToolExporter;
use Lvntr\ApiDock\Export\SpecReader;
use Lvntr\ApiDock\Export\TypeScriptExporter;
use Lvntr\ApiDock\Support\ContractAuditor;
use Lvntr\ApiDock\Support\OpenApiSnapshot;
use Lvntr\ApiDock\Support\SpecCache;
use Lvntr\ApiDock\Support\SpecDiffer;
use ReflectionObject;
use stdClass;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpKernel\Exception\MethodNotAllowedHttpException;
use Symfony\Component\HttpKernel\Exception\NotFoundHttpException;
use Symfony\Component\VarDumper\VarDumper;
use Throwable;

/**
 * Live Model Context Protocol (MCP) JSON-RPC 2.0 server over STDIO.
 *
 * Exposes the same tool definitions as `McpToolExporter` and executes `tools/call`
 * directly in-process against the host Laravel HTTP kernel — no network socket,
 * no outbound SSRF surface, and accidental output buffering inside controllers
 * is discarded so STDOUT remains strictly newline-delimited JSON-RPC.
 *
 * @phpstan-import-type McpToolBinding from McpToolExporter
 */
final class McpStdioServer
{
    private const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

    private const DEFAULT_MAX_INPUT_LINE_BYTES = 4194304;

    private const UNSAFE_PATH_SEGMENT_PATTERN = '/[\/\\\\\x00-\x1F\x7F]/';

    /** @var list<string> */
    private const SUPPORTED_PROTOCOL_VERSIONS = [
        '2024-11-05',
        '2025-03-26',
        '2025-06-18',
    ];

    /** @var array<string, McpToolBinding> */
    private array $bindingsByName = [];

    private static bool $shutdownRegistered = false;

    private static ?string $reservedMemory = null;

    /** @var array{output: resource|null, id: string|int|null, active: bool, obLevel: int, stdoutFilter: resource|null} */
    private static array $activeExecution = [
        'output' => null,
        'id' => null,
        'active' => false,
        'obLevel' => 0,
        'stdoutFilter' => null,
    ];

    /** @var resource|null */
    private $currentOutputStream = null;

    private string|int|null $currentCallId = null;

    /**
     * @param  array<string, mixed>  $document
     * @param  array<string, string>  $defaultHeaders
     */
    public function __construct(
        private readonly array $document,
        private readonly Kernel $kernel,
        private readonly bool $readOnly = false,
        private readonly array $defaultHeaders = [],
        private readonly int $maxResponseBytes = 262144,
        private readonly ?Authenticatable $actingAs = null,
        private readonly ?string $authGuard = null,
        private readonly ?string $api = null,
        private readonly int $maxInputLineBytes = self::DEFAULT_MAX_INPUT_LINE_BYTES,
    ) {
        foreach ((new McpToolExporter)->exportBindings($this->document, $this->readOnly) as $binding) {
            $this->bindingsByName[$binding['tool']['name']] = $binding;
        }
    }

    /**
     * Reads newline-delimited JSON-RPC messages from `$input` and writes
     * responses to `$output` until EOF.
     *
     * @param  resource  $input
     * @param  resource  $output
     */
    public function serve($input, $output): void
    {
        $this->ensureShutdownGuardRegistered();
        $previousOutput = $this->currentOutputStream;
        $this->currentOutputStream = $output;

        try {
            while (true) {
                $read = $this->readBoundedLine($input);

                if ($read['eof']) {
                    break;
                }

                if ($read['oversized']) {
                    $errorLine = $this->encodeJson(
                        $this->errorResponse(null, -32600, 'Invalid Request: message exceeds maximum line length.'),
                    );
                    fwrite($output, $errorLine."\n");
                    fflush($output);

                    continue;
                }

                $trimmed = trim($read['line']);

                if ($trimmed === '') {
                    continue;
                }

                $response = $this->handleLine($trimmed);

                if ($response === null) {
                    continue;
                }

                fwrite($output, $response."\n");
                fflush($output);
            }
        } finally {
            $this->currentOutputStream = $previousOutput;
        }
    }

    /**
     * Reads one newline-terminated line with a strict upper memory bound,
     * draining any excess bytes up to the next `\n` or EOF.
     *
     * @param  resource  $input
     * @return array{eof: bool, oversized: bool, line: string}
     */
    private function readBoundedLine($input): array
    {
        $limit = $this->maxInputLineBytes > 0
            ? $this->maxInputLineBytes
            : self::DEFAULT_MAX_INPUT_LINE_BYTES;
        $buffer = '';
        $oversized = false;

        while (! feof($input)) {
            $chunk = fgets($input, 65536);

            if ($chunk === false) {
                if ($buffer === '' && ! $oversized) {
                    return ['eof' => true, 'oversized' => false, 'line' => ''];
                }

                break;
            }

            $hasNewline = str_ends_with($chunk, "\n");

            if (! $oversized) {
                if (strlen($buffer) + strlen($chunk) > $limit) {
                    $oversized = true;
                    $buffer = '';
                } else {
                    $buffer .= $chunk;
                }
            }

            if ($hasNewline) {
                break;
            }
        }

        if ($buffer === '' && ! $oversized && feof($input)) {
            return ['eof' => true, 'oversized' => false, 'line' => ''];
        }

        return [
            'eof' => false,
            'oversized' => $oversized,
            'line' => $buffer,
        ];
    }

    /**
     * Processes one JSON-RPC line (single message or batch) and returns its
     * JSON-encoded response line, or `null` for notifications.
     */
    public function handleLine(string $line): ?string
    {
        try {
            // Objects stay `stdClass`: an associative decode turns a `{}` inside
            // the tool arguments into `[]` before it reaches the endpoint.
            $decoded = json_decode($line, false, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            return $this->encodeJson([
                'jsonrpc' => '2.0',
                'id' => null,
                'error' => [
                    'code' => -32700,
                    'message' => 'Parse error',
                ],
            ]);
        }

        if (! $decoded instanceof stdClass && (! is_array($decoded) || $decoded === [])) {
            return $this->encodeJson($this->errorResponse(null, -32600, 'Invalid Request'));
        }

        if (is_array($decoded)) {
            $responses = [];

            foreach ($decoded as $item) {
                if (! $item instanceof stdClass) {
                    $responses[] = $this->errorResponse(null, -32600, 'Invalid Request');

                    continue;
                }

                $reply = $this->handleMessage((array) $item);

                if ($reply !== null) {
                    $responses[] = $reply;
                }
            }

            return $responses === [] ? null : $this->encodeJson($responses);
        }

        $reply = $this->handleMessage((array) $decoded);

        return $reply === null ? null : $this->encodeJson($reply);
    }

    /**
     * @param  array<array-key, mixed>  $message
     * @return array<string, mixed>|null
     */
    public function handleMessage(array $message): ?array
    {
        $hasId = array_key_exists('id', $message);
        $id = $hasId ? $message['id'] : null;

        if (($message['jsonrpc'] ?? null) !== '2.0' || ! is_string($message['method'] ?? null)) {
            return $this->errorResponse($this->normaliseId($id), -32600, 'Invalid Request');
        }

        if ($hasId && ! (is_string($id) || is_int($id) || $id === null)) {
            return $this->errorResponse(null, -32600, 'Invalid Request');
        }

        $method = $message['method'];
        $params = $message['params'] ?? [];

        if ($params instanceof stdClass) {
            $params = (array) $params;
        }

        if (! is_array($params)) {
            return $hasId
                ? $this->errorResponse($id, -32602, 'Invalid params: expected an object.')
                : null;
        }

        // JSON-RPC notifications carry no `id` and must never be answered.
        if (! $hasId) {
            return null;
        }

        return match ($method) {
            'initialize' => $this->resultResponse($id, $this->initialize($params)),
            'ping' => $this->resultResponse($id, new stdClass),
            'tools/list' => $this->resultResponse($id, $this->listTools()),
            'tools/call' => $this->callTool($id, $params),
            'resources/list' => $this->resultResponse($id, $this->listResources()),
            'resources/templates/list' => $this->resultResponse($id, $this->listResourceTemplates()),
            'resources/read' => $this->readResource($id, $params),
            default => $this->errorResponse($id, -32601, sprintf('Method not found: %s', $method)),
        };
    }

    /**
     * @param  array<array-key, mixed>  $params
     * @return array<string, mixed>
     */
    private function initialize(array $params): array
    {
        $requestedVersion = is_string($params['protocolVersion'] ?? null)
            ? $params['protocolVersion']
            : self::DEFAULT_PROTOCOL_VERSION;

        $version = in_array($requestedVersion, self::SUPPORTED_PROTOCOL_VERSIONS, true)
            ? $requestedVersion
            : self::DEFAULT_PROTOCOL_VERSION;

        $appName = config('app.name', 'laravel');
        $serverName = (is_string($appName) && trim($appName) !== '' ? trim($appName) : 'laravel').' (api-dock)';

        return [
            'protocolVersion' => $version,
            'capabilities' => [
                'tools' => new stdClass,
                'resources' => new stdClass,
            ],
            'serverInfo' => [
                'name' => $serverName,
                'version' => ApiDockServiceProvider::version(),
            ],
        ];
    }

    /**
     * @return array{tools: list<array<string, mixed>>}
     */
    private function listTools(): array
    {
        return [
            'tools' => array_values(array_map(
                static fn (array $binding): array => $binding['tool'],
                $this->bindingsByName,
            )),
        ];
    }

    /**
     * @return array{resources: list<array<string, string>>}
     */
    private function listResources(): array
    {
        $resources = [
            [
                'uri' => 'apidock://llms.txt',
                'name' => 'llms.txt',
                'description' => 'Complete AI-oriented Markdown API catalogue with hints, pitfalls, parameters, schemas, examples, and changelogs.',
                'mimeType' => 'text/markdown',
            ],
            [
                'uri' => 'apidock://openapi.json',
                'name' => 'openapi.json',
                'description' => 'Generated OpenAPI 3.1 JSON specification.',
                'mimeType' => 'application/json',
            ],
            [
                'uri' => 'apidock://audit.json',
                'name' => 'audit.json',
                'description' => 'Live contract integrity and AI metadata audit report.',
                'mimeType' => 'application/json',
            ],
            [
                'uri' => 'apidock://diff.json',
                'name' => 'diff.json',
                'description' => 'Live contract diff report against the stored OpenAPI snapshot.',
                'mimeType' => 'application/json',
            ],
            [
                'uri' => 'apidock://types.d.ts',
                'name' => 'api-types.d.ts',
                'description' => 'TypeScript interfaces and operation contract map generated from the OpenAPI specification.',
                'mimeType' => 'text/typescript',
            ],
        ];

        $schemas = SpecReader::objectMap(
            SpecReader::objectMap($this->document['components'] ?? null)['schemas'] ?? null,
        );
        ksort($schemas, SORT_STRING);

        foreach ($schemas as $modelName => $schemaValue) {
            $schema = SpecReader::objectMap($schemaValue);
            $description = SpecReader::nonEmptyString($schema['description'] ?? null)
                ?? sprintf('Reusable OpenAPI schema component "%s".', $modelName);

            $resources[] = [
                'uri' => 'apidock://models/'.rawurlencode($modelName),
                'name' => $modelName,
                'description' => $description,
                'mimeType' => 'application/json',
            ];
        }

        return ['resources' => $resources];
    }

    /**
     * @return array{resourceTemplates: list<array<string, string>>}
     */
    private function listResourceTemplates(): array
    {
        return [
            'resourceTemplates' => [
                [
                    'uriTemplate' => 'apidock://models/{name}',
                    'name' => 'OpenAPI Component Schema',
                    'description' => 'Resolved OpenAPI component schema by model name.',
                    'mimeType' => 'application/json',
                ],
            ],
        ];
    }

    /**
     * @param  array<array-key, mixed>  $params
     * @return array<string, mixed>
     */
    private function readResource(string|int|null $id, array $params): array
    {
        $uri = $params['uri'] ?? null;

        if (! is_string($uri) || trim($uri) === '') {
            return $this->errorResponse($id, -32602, 'Invalid params: resource "uri" must be a non-empty string.');
        }

        try {
            $resolved = $this->resolveResourceContents($uri);
        } catch (Throwable $throwable) {
            return $this->errorResponse($id, -32603, 'Failed to read resource: '.$throwable->getMessage());
        }

        if ($resolved === null) {
            return $this->errorResponse($id, -32002, sprintf('Resource not found: %s', $uri));
        }

        return $this->resultResponse($id, [
            'contents' => [
                [
                    'uri' => $uri,
                    'mimeType' => $resolved['mimeType'],
                    'text' => $resolved['text'],
                ],
            ],
        ]);
    }

    /**
     * @return array{mimeType: string, text: string}|null
     *
     * @throws JsonException
     */
    private function resolveResourceContents(string $uri): ?array
    {
        if ($uri === 'apidock://llms.txt') {
            return [
                'mimeType' => 'text/markdown',
                'text' => (new LlmsTxtExporter)->export($this->document),
            ];
        }

        if ($uri === 'apidock://openapi.json') {
            return [
                'mimeType' => 'application/json',
                'text' => $this->prettyEncode($this->document),
            ];
        }

        if ($uri === 'apidock://audit.json') {
            $audit = (new ContractAuditor)->audit($this->document)->toArray(false);

            return [
                'mimeType' => 'application/json',
                'text' => $this->prettyEncode($audit),
            ];
        }

        if ($uri === 'apidock://diff.json') {
            try {
                $snapshot = OpenApiSnapshot::fromConfig($this->api)->read();
            } catch (Throwable) {
                $snapshot = null;
            }

            if ($snapshot === null) {
                $payload = [
                    'has_snapshot' => false,
                    'has_breaking' => false,
                    'changes' => [],
                ];
            } else {
                $configuredOrigin = SpecCache::configuredAppOrigin();
                $envOrigins = ($configuredOrigin !== null && $configuredOrigin !== '')
                    ? [$configuredOrigin]
                    : [];
                $aligned = SpecCache::alignRuntimeServersToSnapshot($snapshot, $this->document, $envOrigins);
                $diff = (new SpecDiffer)->diff($snapshot, $aligned);
                $payload = [
                    'has_snapshot' => true,
                    ...$diff->toArray(),
                ];
            }

            return [
                'mimeType' => 'application/json',
                'text' => $this->prettyEncode($payload),
            ];
        }

        if ($uri === 'apidock://types.d.ts') {
            return [
                'mimeType' => 'text/typescript',
                'text' => (new TypeScriptExporter)->export($this->document),
            ];
        }

        if (str_starts_with($uri, 'apidock://models/')) {
            $modelName = rawurldecode(substr($uri, strlen('apidock://models/')));
            $schemas = SpecReader::objectMap(
                SpecReader::objectMap($this->document['components'] ?? null)['schemas'] ?? null,
            );

            if ($modelName === '' || ! array_key_exists($modelName, $schemas)) {
                return null;
            }

            $resolved = (new SpecReader($this->document))->resolveObject($schemas[$modelName]);

            return [
                'mimeType' => 'application/json',
                'text' => $this->prettyEncode(SpecReader::jsonObject($resolved)),
            ];
        }

        return null;
    }

    /**
     * @throws JsonException
     */
    private function prettyEncode(mixed $value): string
    {
        return (string) json_encode(
            $value,
            JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE | JSON_THROW_ON_ERROR,
        );
    }

    /**
     * @param  array<array-key, mixed>  $params
     * @return array<string, mixed>
     */
    private function callTool(string|int|null $id, array $params): array
    {
        $name = $params['name'] ?? null;

        if (! is_string($name) || $name === '') {
            return $this->errorResponse($id, -32602, 'Invalid params: tool "name" must be a non-empty string.');
        }

        $binding = $this->bindingsByName[$name] ?? null;

        if ($binding === null) {
            return $this->errorResponse($id, -32602, sprintf('Unknown tool: %s', $name));
        }

        $rawArguments = $params['arguments'] ?? [];

        if (
            ! $rawArguments instanceof stdClass
            && (! is_array($rawArguments) || ($rawArguments !== [] && array_is_list($rawArguments)))
        ) {
            return $this->errorResponse($id, -32602, 'Invalid params: tool "arguments" must be an object.');
        }

        $arguments = SpecReader::objectMap($rawArguments);

        foreach ($binding['tool']['inputSchema']['required'] as $requiredArg) {
            if (! array_key_exists($requiredArg, $arguments)) {
                return $this->resultResponse($id, $this->toolOutput(
                    sprintf('Missing required argument: %s', $requiredArg),
                    isError: true,
                ));
            }

            if ($arguments[$requiredArg] === null && ! $this->inputArgumentAllowsNull($binding, $requiredArg)) {
                return $this->resultResponse($id, $this->toolOutput(
                    sprintf('Missing required argument: %s', $requiredArg),
                    isError: true,
                ));
            }
        }

        $previousCallId = $this->currentCallId;
        $this->currentCallId = $id;

        try {
            return $this->resultResponse($id, $this->dispatch($binding, $arguments));
        } finally {
            $this->currentCallId = $previousCallId;
        }
    }

    /**
     * @param  McpToolBinding  $binding
     */
    private function inputArgumentAllowsNull(array $binding, string $argName): bool
    {
        if (isset($binding['pathParams'][$argName])) {
            return false;
        }

        $properties = SpecReader::objectMap($binding['tool']['inputSchema']['properties']);

        if (! array_key_exists($argName, $properties)) {
            return false;
        }

        $schema = SpecReader::objectMap($properties[$argName]);

        if ($schema === []) {
            return is_array($properties[$argName]) || $properties[$argName] instanceof stdClass;
        }

        return $this->schemaAllowsNull($schema);
    }

    /**
     * @param  array<string, mixed>  $schema
     */
    private function schemaAllowsNull(array $schema): bool
    {
        if (($schema['nullable'] ?? null) === true) {
            return true;
        }

        $type = $schema['type'] ?? null;

        if ($type === 'null') {
            return true;
        }

        if (is_array($type) && in_array('null', $type, true)) {
            return true;
        }

        foreach (['anyOf', 'oneOf'] as $combiner) {
            if (! is_array($schema[$combiner] ?? null)) {
                continue;
            }

            foreach ($schema[$combiner] as $branch) {
                if (is_array($branch) && $this->schemaAllowsNull(SpecReader::objectMap($branch))) {
                    return true;
                }
            }
        }

        return false;
    }

    /**
     * @param  McpToolBinding  $binding
     * @param  array<array-key, mixed>  $arguments
     * @return array{content: list<array{type: 'text', text: string}>, isError: bool}
     */
    private function dispatch(array $binding, array $arguments): array
    {
        $path = $binding['path'];

        foreach ($binding['pathParams'] as $argName => $paramName) {
            if (! array_key_exists($argName, $arguments) || $arguments[$argName] === null) {
                return $this->toolOutput(
                    sprintf('Missing required argument: %s', $argName),
                    isError: true,
                );
            }

            $scalar = $this->stringifyScalar($arguments[$argName]);

            if ($scalar === null) {
                return $this->toolOutput(
                    sprintf('Path parameter "%s" must be a scalar value.', $argName),
                    isError: true,
                );
            }

            $validationError = $this->validatePathSegment($argName, $scalar);

            if ($validationError !== null) {
                return $this->toolOutput($validationError, isError: true);
            }

            $path = str_replace('{'.$paramName.'}', rawurlencode($scalar), $path);
        }

        if (preg_match('/\{[^\/}]+\}/', $path) === 1) {
            return $this->toolOutput(
                'Path template still contains an unsubstituted parameter.',
                isError: true,
            );
        }

        $query = [];

        foreach ($binding['queryParams'] as $argName => $paramName) {
            if (! array_key_exists($argName, $arguments) || $arguments[$argName] === null) {
                continue;
            }

            $query[$paramName] = $arguments[$argName];
        }

        $expectedMethod = strtoupper($binding['method']);
        $headers = [];

        foreach ($this->defaultHeaders as $defaultName => $defaultValue) {
            $this->setHeaderCaseInsensitive($headers, $defaultName, $defaultValue);
        }

        if ($this->getHeaderCaseInsensitive($headers, 'Accept') === null) {
            $headers['Accept'] = 'application/json';
        }

        foreach ($binding['headerParams'] as $argName => $paramName) {
            if (! array_key_exists($argName, $arguments) || $arguments[$argName] === null) {
                continue;
            }

            $scalar = $this->stringifyScalar($arguments[$argName]);

            if ($scalar !== null) {
                $this->setHeaderCaseInsensitive($headers, $paramName, $scalar);
            }
        }

        foreach (['X-HTTP-Method-Override', 'X-Method-Override'] as $overrideHeader) {
            $overrideValue = $this->getHeaderCaseInsensitive($headers, $overrideHeader);

            if ($overrideValue !== null && strtoupper(trim($overrideValue)) !== $expectedMethod) {
                return $this->toolOutput(
                    'Refusing to dispatch: HTTP method override does not match the tool method.',
                    isError: true,
                );
            }
        }

        $bodyContentType = $binding['bodyContentType'] ?? 'application/json';
        $baseContentType = strtolower(trim(explode(';', $bodyContentType, 2)[0]));
        $isFormEncoded = in_array($baseContentType, ['application/x-www-form-urlencoded', 'multipart/form-data'], true);
        $content = null;
        $parameters = [];

        if ($binding['bodyMode'] === 'whole' && $binding['wholeBodyArg'] !== null) {
            if (array_key_exists($binding['wholeBodyArg'], $arguments)) {
                $rawBody = $arguments[$binding['wholeBodyArg']];

                if ($rawBody instanceof stdClass) {
                    $rawBody = (array) $rawBody;
                }

                if (is_array($rawBody) && $this->hasConflictingMethodOverride($rawBody, $expectedMethod)) {
                    return $this->toolOutput(
                        'Refusing to dispatch: _method override does not match the tool method.',
                        isError: true,
                    );
                }

                if ($isFormEncoded && is_array($rawBody)) {
                    $parameters = $this->formFields($rawBody);

                    if ($baseContentType === 'application/x-www-form-urlencoded') {
                        $content = $this->buildQueryString($rawBody);
                    }
                } elseif ($baseContentType === 'text/plain' && is_scalar($rawBody)) {
                    $content = $this->stringifyScalar($rawBody);
                } else {
                    try {
                        $content = json_encode(
                            $arguments[$binding['wholeBodyArg']],
                            JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE | JSON_THROW_ON_ERROR,
                        );
                    } catch (JsonException $exception) {
                        return $this->toolOutput('Failed to encode request body: '.$exception->getMessage(), isError: true);
                    }
                }
            }
        } elseif ($binding['bodyMode'] === 'spread') {
            $bodyPayload = [];

            foreach ($binding['bodyParams'] as $argName => $propertyName) {
                if (array_key_exists($argName, $arguments)) {
                    $bodyPayload[$propertyName] = $arguments[$argName];
                }
            }

            if ($this->hasConflictingMethodOverride($bodyPayload, $expectedMethod)) {
                return $this->toolOutput(
                    'Refusing to dispatch: _method override does not match the tool method.',
                    isError: true,
                );
            }

            // A required body whose fields are all optional may arrive without a
            // single argument; the endpoint still expects a body, so send `{}`.
            if ($bodyPayload !== [] || $binding['bodyRequired']) {
                if ($isFormEncoded) {
                    $parameters = $this->formFields($bodyPayload);

                    if ($baseContentType === 'application/x-www-form-urlencoded') {
                        $content = $this->buildQueryString($bodyPayload);
                    }
                } else {
                    try {
                        $content = json_encode(
                            SpecReader::jsonObject($bodyPayload),
                            JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE | JSON_THROW_ON_ERROR,
                        );
                    } catch (JsonException $exception) {
                        return $this->toolOutput('Failed to encode request body: '.$exception->getMessage(), isError: true);
                    }
                }
            }
        }

        if ($content !== null || $parameters !== []) {
            $this->setHeaderCaseInsensitive($headers, 'Content-Type', $bodyContentType);
        }

        $explicitContentType = $this->getHeaderCaseInsensitive($headers, 'Content-Type');
        $target = $this->resolveTargetUri($binding['servers'], $path, $query);
        $expectedTemplate = $this->resolveExpectedRouteTemplate($binding['servers'], $binding['path']);

        $serverVars = [
            'HTTP_HOST' => $target['host'],
            'HTTPS' => $target['https'] ? 'on' : 'off',
        ];

        if ($explicitContentType !== null) {
            $serverVars['CONTENT_TYPE'] = $explicitContentType;
        }

        $request = Request::create(
            uri: $target['uri'],
            method: $expectedMethod,
            parameters: $parameters,
            cookies: [],
            files: [],
            server: $serverVars,
            content: $content,
        );

        if ($explicitContentType === null) {
            $request->headers->remove('Content-Type');
            $request->server->remove('CONTENT_TYPE');
            $request->server->remove('HTTP_CONTENT_TYPE');
        }

        foreach ($headers as $headerName => $headerValue) {
            $request->headers->set($headerName, $headerValue);
        }

        if ($explicitContentType !== null) {
            $request->server->set('CONTENT_TYPE', $explicitContentType);
            $request->server->remove('HTTP_CONTENT_TYPE');
        }

        Request::enableHttpMethodParameterOverride();

        if (! $this->matchesExpectedRoute($request, $expectedMethod, $expectedTemplate)) {
            return $this->toolOutput(
                'Refusing to dispatch: resolved route does not match the tool target.',
                isError: true,
            );
        }

        try {
            [$response, $capturedBody] = $this->executeKernelRequest($request);
        } catch (Throwable $throwable) {
            return $this->toolOutput('Internal dispatch error: '.$throwable->getMessage(), isError: true);
        }

        return $this->formatHttpResponse($response, $capturedBody);
    }

    /**
     * A form body has no JSON object type: Laravel expects nested arrays.
     *
     * @param  array<array-key, mixed>  $payload
     * @return array<array-key, mixed>
     */
    private function formFields(array $payload): array
    {
        return array_map(
            fn (mixed $value): mixed => is_array($value) || $value instanceof stdClass
                ? $this->formFields((array) $value)
                : $value,
            $payload,
        );
    }

    /**
     * @param  array<array-key, mixed>  $payload
     */
    private function hasConflictingMethodOverride(array $payload, string $expectedMethod): bool
    {
        if (! array_key_exists('_method', $payload) || $payload['_method'] === null) {
            return false;
        }

        if (! is_string($payload['_method'])) {
            return true;
        }

        return strtoupper(trim($payload['_method'])) !== $expectedMethod;
    }

    /**
     * @return array{0: Response, 1: array{body: string, totalBytes: int, truncated: bool}|null}
     */
    private function executeKernelRequest(Request $request): array
    {
        $app = app();
        $previousDefaultGuard = config('auth.defaults.guard');
        $baselineTerminating = $this->readTerminatingCallbacks($app);
        $previousDisplayErrors = ini_get('display_errors');

        $this->ensureShutdownGuardRegistered();
        $this->primeEmergencyMemoryReserve();
        $this->resetPerRequestContainerState($app);
        $this->prepareAuthState($app);

        @ini_set('display_errors', '0');

        $initialObLevel = ob_get_level();
        ob_start(static fn (): string => '', 1);

        $stdoutFilter = null;
        if (defined('STDOUT') && is_resource(\STDOUT) && DiscardStreamFilter::ensureRegistered()) {
            DiscardStreamFilter::$discarding = true;
            $appended = @stream_filter_append(\STDOUT, DiscardStreamFilter::NAME, \STREAM_FILTER_WRITE);
            $stdoutFilter = is_resource($appended) ? $appended : null;
        }

        PhpStdoutGuard::enable();
        $restoreVarDumpers = $this->silenceVarDumpers();

        self::$activeExecution = [
            'output' => $this->currentOutputStream,
            'id' => $this->currentCallId,
            'active' => true,
            'obLevel' => $initialObLevel,
            'stdoutFilter' => $stdoutFilter,
        ];

        $capturedBody = null;

        try {
            $response = $this->kernel->handle($request);

            if ($response->getContent() === false) {
                $capturedBody = $this->captureStreamedResponseBody($response);
            }

            $this->kernel->terminate($request, $response);
        } finally {
            self::$activeExecution['active'] = false;
            self::$activeExecution['output'] = null;
            self::$activeExecution['stdoutFilter'] = null;

            $restoreVarDumpers();
            PhpStdoutGuard::disable();
            DiscardStreamFilter::$discarding = false;

            if (is_resource($stdoutFilter)) {
                @stream_filter_remove($stdoutFilter);
            }

            while (ob_get_level() > $initialObLevel) {
                @ob_end_clean();
            }

            if (is_string($previousDisplayErrors)) {
                @ini_set('display_errors', $previousDisplayErrors);
            }

            $this->writeTerminatingCallbacks($app, $baselineTerminating);
            $this->resetPerRequestContainerState($app);
            $this->restoreAuthState($app, $previousDefaultGuard);
        }

        return [$response, $capturedBody];
    }

    /**
     * @return array{body: string, totalBytes: int, truncated: bool}
     */
    private function captureStreamedResponseBody(Response $response): array
    {
        $cap = $this->maxResponseBytes > 0 ? $this->maxResponseBytes : 0;
        $buffer = '';
        $totalBytes = 0;
        $truncated = false;
        $startLevel = ob_get_level();

        ob_start(static function (string $chunk) use ($cap, &$buffer, &$totalBytes, &$truncated): string {
            $length = strlen($chunk);
            $totalBytes += $length;

            if ($cap === 0) {
                $buffer .= $chunk;
            } else {
                $remaining = $cap - strlen($buffer);

                if ($remaining > 0) {
                    $buffer .= $remaining >= $length ? $chunk : substr($chunk, 0, $remaining);
                }

                if ($totalBytes > $cap) {
                    $truncated = true;
                }
            }

            return '';
        }, 4096);

        try {
            $response->sendContent();
        } finally {
            while (ob_get_level() > $startLevel) {
                @ob_end_flush();
            }
        }

        return [
            'body' => $buffer,
            'totalBytes' => $totalBytes,
            'truncated' => $truncated,
        ];
    }

    /**
     * Silences Symfony's `VarDumper` (and prefixed runtime loaders such as
     * Laravel Herd's `dump-loader.php`) during an in-process tool call so
     * `dump()` cannot write directly to `php://stdout`.
     *
     * @return callable(): void
     */
    private function silenceVarDumpers(): callable
    {
        $targets = [];

        if (class_exists(VarDumper::class)) {
            $targets[VarDumper::class] = true;
        }

        foreach (get_declared_classes() as $declared) {
            if (
                str_ends_with($declared, '\\VarDumper')
                && method_exists($declared, 'setHandler')
            ) {
                $targets[$declared] = true;
            }
        }

        if ($targets === []) {
            return static function (): void {};
        }

        $hadFormat = array_key_exists('VAR_DUMPER_FORMAT', $_SERVER);
        $previousFormat = $_SERVER['VAR_DUMPER_FORMAT'] ?? null;
        unset($_SERVER['VAR_DUMPER_FORMAT']);

        /** @var array<class-string, callable|null> $previousHandlers */
        $previousHandlers = [];

        foreach (array_keys($targets) as $dumperClass) {
            /** @var callable|null $prev */
            $prev = $dumperClass::setHandler(static fn (): mixed => null);
            $previousHandlers[$dumperClass] = $prev;
        }

        // Lock VarDumper's handler while inside the kernel so bootstrappers
        // cannot overwrite our no-op handler mid-request.
        $_SERVER['VAR_DUMPER_FORMAT'] = 'cli';

        return static function () use ($previousHandlers, $hadFormat, $previousFormat): void {
            unset($_SERVER['VAR_DUMPER_FORMAT']);

            foreach ($previousHandlers as $dumperClass => $prev) {
                $dumperClass::setHandler($prev);
            }

            if ($hadFormat) {
                $_SERVER['VAR_DUMPER_FORMAT'] = $previousFormat;
            }
        };
    }

    private function validatePathSegment(string $argName, string $value): ?string
    {
        if (trim($value) === '') {
            return sprintf('Path parameter "%s" must be a non-empty value.', $argName);
        }

        $decoded = $value;

        for ($pass = 0; $pass < 5; $pass++) {
            if (
                $decoded === '.'
                || $decoded === '..'
                || preg_match(self::UNSAFE_PATH_SEGMENT_PATTERN, $decoded) === 1
            ) {
                return sprintf('Path parameter "%s" contains characters that are not allowed in a path segment.', $argName);
            }

            $next = rawurldecode($decoded);

            if ($next === $decoded) {
                return null;
            }

            $decoded = $next;
        }

        return sprintf('Path parameter "%s" is encoded too deeply to be validated.', $argName);
    }

    /**
     * Ensures the concrete URI and HTTP verb resolve to the exact Laravel route
     * belonging to this tool's OpenAPI path template rather than traversing onto
     * a sibling, parent collection, different parameter route, or spoofed method.
     */
    private function matchesExpectedRoute(Request $request, string $expectedMethod, string $expectedTemplate): bool
    {
        if (
            strtoupper($request->getMethod()) !== $expectedMethod
            || strtoupper($request->getRealMethod()) !== $expectedMethod
        ) {
            return false;
        }

        $app = app();

        if (! $app->bound('router')) {
            return true;
        }

        try {
            $matched = $app->make('router')->getRoutes()->match($request);
        } catch (NotFoundHttpException|MethodNotAllowedHttpException) {
            return true;
        }

        $matchedMethods = array_map('strtoupper', $matched->methods());

        if (! in_array($expectedMethod, $matchedMethods, true)) {
            return false;
        }

        $matchedUri = '/'.ltrim($matched->uri(), '/');
        $expectedCanonical = $this->canonicalRouteTemplate($expectedTemplate);

        if ($this->canonicalRouteTemplate($matchedUri) === $expectedCanonical) {
            return true;
        }

        // Allow trailing optional parameters on the Laravel route (`{slug?}`)
        // when the bound OpenAPI path omits that optional trailing segment.
        $strippedOptional = $matchedUri;

        while (preg_match('#^(.*)/\{[^/}]+\?\}$#', $strippedOptional, $m) === 1) {
            $strippedOptional = $m[1] !== '' ? $m[1] : '/';

            if ($this->canonicalRouteTemplate($strippedOptional) === $expectedCanonical) {
                return true;
            }
        }

        return false;
    }

    private function canonicalRouteTemplate(string $template): string
    {
        $normalised = '/'.trim($template, '/');

        return (string) preg_replace('/\{([^\/?:}]+)(?::[^\/?}]*)?\??\}/', '{$1}', $normalised);
    }

    private function resetPerRequestContainerState(ApplicationContract $app): void
    {
        $app->forgetScopedInstances();
        Facade::clearResolvedInstances();

        if ($app->resolved('session')) {
            /** @var mixed $sessionManager */
            $sessionManager = $app->make('session');

            if (is_object($sessionManager) && method_exists($sessionManager, 'getDrivers')) {
                /** @var mixed $drivers */
                $drivers = $sessionManager->getDrivers();

                if (is_iterable($drivers)) {
                    foreach ($drivers as $driver) {
                        if (! is_object($driver)) {
                            continue;
                        }

                        if (method_exists($driver, 'flush')) {
                            $driver->flush();
                        }

                        if (method_exists($driver, 'setId')) {
                            $driver->setId(null);
                        }
                    }
                }
            }

            if (is_object($sessionManager) && method_exists($sessionManager, 'forgetDrivers')) {
                $sessionManager->forgetDrivers();
            }
        }

        $app->forgetInstance('session.store');

        if ($app->resolved('cookie')) {
            /** @var mixed $cookie */
            $cookie = $app->make('cookie');

            if (is_object($cookie) && method_exists($cookie, 'flushQueuedCookies')) {
                $cookie->flushQueuedCookies();
            }
        }
    }

    private function prepareAuthState(ApplicationContract $app): void
    {
        if (! $app->bound('auth')) {
            return;
        }

        $auth = $app->make('auth');
        $auth->forgetGuards();

        if ($this->actingAs !== null) {
            $guard = ($this->authGuard !== null && $this->authGuard !== '') ? $this->authGuard : null;
            $auth->guard($guard)->setUser($this->actingAs);

            if ($guard !== null) {
                $auth->shouldUse($guard);
            }
        }
    }

    private function restoreAuthState(ApplicationContract $app, mixed $previousDefaultGuard): void
    {
        if (is_string($previousDefaultGuard) || $previousDefaultGuard === null) {
            config()->set('auth.defaults.guard', $previousDefaultGuard);
        }

        if ($app->bound('auth')) {
            $app->make('auth')->forgetGuards();
        }
    }

    /**
     * @return list<mixed>|null
     */
    private function readTerminatingCallbacks(ApplicationContract $app): ?array
    {
        try {
            $reflection = new ReflectionObject($app);

            while ($reflection !== false) {
                if ($reflection->hasProperty('terminatingCallbacks')) {
                    $prop = $reflection->getProperty('terminatingCallbacks');
                    $value = $prop->getValue($app);

                    return is_array($value) ? array_values($value) : null;
                }

                $reflection = $reflection->getParentClass();
            }
        } catch (Throwable) {
            return null;
        }

        return null;
    }

    /**
     * @param  list<mixed>|null  $callbacks
     */
    private function writeTerminatingCallbacks(ApplicationContract $app, ?array $callbacks): void
    {
        if ($callbacks === null) {
            return;
        }

        try {
            $reflection = new ReflectionObject($app);

            while ($reflection !== false) {
                if ($reflection->hasProperty('terminatingCallbacks')) {
                    $prop = $reflection->getProperty('terminatingCallbacks');
                    $prop->setValue($app, $callbacks);

                    return;
                }

                $reflection = $reflection->getParentClass();
            }
        } catch (Throwable) {
            // Non-standard container without terminatingCallbacks property.
        }
    }

    private function primeEmergencyMemoryReserve(): void
    {
        $headroom = $this->availableMemoryHeadroom();

        if ($headroom !== null && $headroom < 1048576) {
            return;
        }

        // Allocate non-interned heap buffers so both Laravel's HandleExceptions
        // shutdown handler (which runs first and autoloads Monolog + console
        // renderers, requiring ~2 MiB on first invocation) and our MCP shutdown
        // handler have enough memory headroom after an out-of-memory fatal error.
        if (self::$reservedMemory === null) {
            self::$reservedMemory = str_repeat(chr(120), 262144);
        }

        if (class_exists(HandleExceptions::class)) {
            $targetBytes = $headroom === null
                ? 3145728
                : min(3145728, max(524288, intdiv($headroom, 3)));

            if (strlen((string) HandleExceptions::$reservedMemory) < $targetBytes) {
                HandleExceptions::$reservedMemory = str_repeat(chr(121), $targetBytes);
            }
        }
    }

    private function availableMemoryHeadroom(): ?int
    {
        $raw = trim((string) ini_get('memory_limit'));

        if ($raw === '' || $raw === '-1') {
            return null;
        }

        $unit = strtolower(substr($raw, -1));
        $number = (int) $raw;
        $limitBytes = match ($unit) {
            'g' => $number * 1073741824,
            'm' => $number * 1048576,
            'k' => $number * 1024,
            default => $number,
        };

        if ($limitBytes <= 0) {
            return null;
        }

        return max(0, $limitBytes - memory_get_usage(true));
    }

    private function ensureShutdownGuardRegistered(): void
    {
        if (self::$shutdownRegistered) {
            return;
        }

        self::$shutdownRegistered = true;

        register_shutdown_function(static function (): void {
            if (! self::$activeExecution['active']) {
                return;
            }

            self::$reservedMemory = null;
            self::$activeExecution['active'] = false;

            PhpStdoutGuard::disable();
            DiscardStreamFilter::$discarding = false;

            $filter = self::$activeExecution['stdoutFilter'];
            self::$activeExecution['stdoutFilter'] = null;

            if (is_resource($filter)) {
                @stream_filter_remove($filter);
            }

            $targetLevel = self::$activeExecution['obLevel'];

            while (ob_get_level() > $targetLevel) {
                @ob_end_clean();
            }

            $output = self::$activeExecution['output'];
            self::$activeExecution['output'] = null;

            if (is_resource($output)) {
                $error = error_get_last();
                $fatalTypes = [
                    E_ERROR,
                    E_PARSE,
                    E_CORE_ERROR,
                    E_COMPILE_ERROR,
                    E_USER_ERROR,
                    E_RECOVERABLE_ERROR,
                ];
                $text = (is_array($error) && in_array($error['type'], $fatalTypes, true))
                    ? sprintf('Tool execution triggered a fatal PHP error: %s', $error['message'])
                    : 'Tool execution terminated the PHP process unexpectedly (exit/die).';

                $payload = json_encode([
                    'jsonrpc' => '2.0',
                    'id' => self::$activeExecution['id'],
                    'result' => [
                        'content' => [
                            [
                                'type' => 'text',
                                'text' => $text,
                            ],
                        ],
                        'isError' => true,
                    ],
                ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);

                if (is_string($payload)) {
                    $line = $payload."\n";
                    $written = @fwrite($output, $line);

                    if (($written === false || $written === 0) && defined('STDOUT') && $output === \STDOUT) {
                        $fallback = @fopen('php://stdout', 'wb');

                        if (is_resource($fallback)) {
                            @fwrite($fallback, $line);
                            @fflush($fallback);
                            @fclose($fallback);
                        }
                    } else {
                        @fflush($output);
                    }
                }
            }
        });
    }

    /**
     * @param  array{body: string, totalBytes: int, truncated: bool}|null  $capturedBody
     * @return array{content: list<array{type: 'text', text: string}>, isError: bool}
     */
    private function formatHttpResponse(Response $response, ?array $capturedBody = null): array
    {
        $status = $response->getStatusCode();

        if ($capturedBody !== null) {
            $rawBody = $capturedBody['body'];
            $totalBytes = $capturedBody['totalBytes'];
            $truncated = $capturedBody['truncated'];
        } else {
            $fullContent = (string) $response->getContent();
            $totalBytes = strlen($fullContent);
            $rawBody = $fullContent;
            $truncated = false;

            if ($this->maxResponseBytes > 0 && $totalBytes > $this->maxResponseBytes) {
                $rawBody = substr($rawBody, 0, $this->maxResponseBytes);
                $truncated = true;
            }
        }

        if ($truncated) {
            $rawBody = self::trimPartialUtf8($rawBody);
        }

        if ($rawBody !== '' && ! mb_check_encoding($rawBody, 'UTF-8')) {
            $bodyText = sprintf('[binary response: %d bytes]', $totalBytes);
        } else {
            $bodyText = $this->prettyJsonOrRaw($rawBody);

            if ($truncated) {
                $bodyText .= "\n\n[truncated at ".$this->maxResponseBytes.' bytes]';
            }
        }

        $text = $bodyText !== ''
            ? sprintf("HTTP %d\n\n%s", $status, $bodyText)
            : sprintf('HTTP %d (empty body)', $status);

        return $this->toolOutput($text, isError: $status >= 400);
    }

    /**
     * Drops an incomplete trailing multi-byte UTF-8 sequence severed by `$maxResponseBytes`.
     */
    private static function trimPartialUtf8(string $body): string
    {
        for ($i = 0; $i < 3 && $body !== '' && ! mb_check_encoding($body, 'UTF-8'); $i++) {
            if ((ord(substr($body, -1)) & 0x80) === 0) {
                break;
            }

            $body = substr($body, 0, -1);
        }

        return $body;
    }

    private function prettyJsonOrRaw(string $raw): string
    {
        if ($raw === '') {
            return '';
        }

        try {
            $decoded = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
            $pretty = json_encode(
                $decoded,
                JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE,
            );

            return is_string($pretty) ? $pretty : $raw;
        } catch (JsonException) {
            return $raw;
        }
    }

    /**
     * Combines the OpenAPI server base path (for example Scramble's `/api`) with
     * the operation path (`/resources/42`) into a Kernel-dispatchable URI.
     *
     * @param  list<mixed>  $servers
     * @param  array<string, mixed>  $query
     * @return array{uri: string, host: string, https: bool}
     */
    private function resolveTargetUri(array $servers, string $operationPath, array $query): array
    {
        $basePath = '';
        $host = $this->defaultHost();
        $https = $this->defaultHttps();

        if ($servers !== [] && is_array($servers[0])) {
            $server = SpecReader::objectMap($servers[0]);
            $url = is_string($server['url'] ?? null) ? trim($server['url']) : '';

            if ($url !== '') {
                $variables = SpecReader::objectMap($server['variables'] ?? null);

                foreach ($variables as $varName => $definitionValue) {
                    $definition = SpecReader::objectMap($definitionValue);
                    $default = is_string($definition['default'] ?? null) ? $definition['default'] : '';

                    if ($default !== '') {
                        $url = str_replace('{'.$varName.'}', rawurlencode($default), $url);
                    }
                }

                $parsed = parse_url($url);

                if (is_array($parsed)) {
                    $basePath = isset($parsed['path']) ? rtrim($parsed['path'], '/') : '';

                    if (isset($parsed['host']) && $parsed['host'] !== '') {
                        $host = isset($parsed['port'])
                            ? $parsed['host'].':'.$parsed['port']
                            : $parsed['host'];
                    }

                    if (isset($parsed['scheme'])) {
                        $https = strtolower($parsed['scheme']) === 'https';
                    }
                }
            }
        }

        $joinedPath = $basePath.'/'.ltrim($operationPath, '/');
        $uri = '/'.ltrim($joinedPath, '/');

        if ($query !== []) {
            $queryString = $this->buildQueryString($query);

            if ($queryString !== '') {
                $uri .= '?'.$queryString;
            }
        }

        return [
            'uri' => $uri,
            'host' => $host,
            'https' => $https,
        ];
    }

    /**
     * @param  list<mixed>  $servers
     */
    private function resolveExpectedRouteTemplate(array $servers, string $bindingPath): string
    {
        $target = $this->resolveTargetUri($servers, $bindingPath, []);

        return $target['uri'];
    }

    /**
     * Encodes query parameters while preserving OpenAPI/Scramble array names
     * that already end in `[]` (such as `ids[]` or `filter[ids][]`).
     *
     * @param  array<string, mixed>  $query
     */
    private function buildQueryString(array $query): string
    {
        $pairs = [];

        foreach ($query as $name => $value) {
            $this->appendQueryPairs($pairs, (string) $name, $value);
        }

        return implode('&', $pairs);
    }

    /**
     * @param  list<string>  $pairs
     */
    private function appendQueryPairs(array &$pairs, string $key, mixed $value): void
    {
        if ($value === null) {
            return;
        }

        if ($value instanceof stdClass) {
            $value = (array) $value;
        }

        if (is_array($value)) {
            if ($value === []) {
                return;
            }

            if (str_ends_with($key, '[]') && array_is_list($value)) {
                foreach ($value as $item) {
                    $this->appendQueryPairs($pairs, $key, $item);
                }

                return;
            }

            $baseKey = str_ends_with($key, '[]') ? substr($key, 0, -2) : $key;

            if (array_is_list($value)) {
                foreach ($value as $item) {
                    $this->appendQueryPairs($pairs, $baseKey.'[]', $item);
                }

                return;
            }

            foreach ($value as $subKey => $item) {
                $this->appendQueryPairs($pairs, $baseKey.'['.$subKey.']', $item);
            }

            return;
        }

        if (is_bool($value)) {
            $pairs[] = rawurlencode($key).'='.($value ? '1' : '0');

            return;
        }

        $scalar = $this->stringifyScalar($value);

        if ($scalar !== null) {
            $pairs[] = rawurlencode($key).'='.rawurlencode($scalar);
        }
    }

    private function defaultHost(): string
    {
        $appUrl = config('app.url', 'http://localhost');

        if (is_string($appUrl)) {
            $parsed = parse_url($appUrl);

            if (is_array($parsed) && isset($parsed['host']) && $parsed['host'] !== '') {
                return isset($parsed['port'])
                    ? $parsed['host'].':'.$parsed['port']
                    : $parsed['host'];
            }
        }

        return 'localhost';
    }

    private function defaultHttps(): bool
    {
        $appUrl = config('app.url', 'http://localhost');

        if (is_string($appUrl)) {
            $scheme = parse_url($appUrl, PHP_URL_SCHEME);

            return is_string($scheme) && strtolower($scheme) === 'https';
        }

        return false;
    }

    private function stringifyScalar(mixed $value): ?string
    {
        if (is_string($value)) {
            return $value;
        }

        if (is_int($value) || is_float($value)) {
            return (string) $value;
        }

        if (is_bool($value)) {
            return $value ? 'true' : 'false';
        }

        return null;
    }

    /**
     * @param  array<string, string>  $headers
     */
    private function setHeaderCaseInsensitive(array &$headers, string $name, string $value): void
    {
        $lower = strtolower($name);

        foreach (array_keys($headers) as $existing) {
            if (strtolower($existing) === $lower) {
                unset($headers[$existing]);
            }
        }

        $headers[$name] = $value;
    }

    /**
     * @param  array<string, string>  $headers
     */
    private function getHeaderCaseInsensitive(array $headers, string $name): ?string
    {
        $lower = strtolower($name);

        foreach ($headers as $existing => $value) {
            if (strtolower($existing) === $lower) {
                return $value;
            }
        }

        return null;
    }

    /**
     * @return array{content: list<array{type: 'text', text: string}>, isError: bool}
     */
    private function toolOutput(string $text, bool $isError): array
    {
        return [
            'content' => [
                [
                    'type' => 'text',
                    'text' => $text,
                ],
            ],
            'isError' => $isError,
        ];
    }

    private function normaliseId(mixed $id): string|int|null
    {
        return is_string($id) || is_int($id) ? $id : null;
    }

    /**
     * @return array{jsonrpc: '2.0', id: string|int|null, result: mixed}
     */
    private function resultResponse(string|int|null $id, mixed $result): array
    {
        return [
            'jsonrpc' => '2.0',
            'id' => $id,
            'result' => $result,
        ];
    }

    /**
     * @return array{jsonrpc: '2.0', id: string|int|null, error: array{code: int, message: string}}
     */
    private function errorResponse(string|int|null $id, int $code, string $message): array
    {
        return [
            'jsonrpc' => '2.0',
            'id' => $id,
            'error' => [
                'code' => $code,
                'message' => $message,
            ],
        ];
    }

    private function encodeJson(mixed $payload): string
    {
        return (string) json_encode(
            $payload,
            JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE,
        );
    }
}
