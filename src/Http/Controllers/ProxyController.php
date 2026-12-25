<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Http\Controllers;

use GuzzleHttp\Psr7\MultipartStream;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Session;
use JsonException;
use Lvntr\ApiDock\Support\AuthProfileStore;
use Lvntr\ApiDock\Support\OutboundRequestGuard;
use RuntimeException;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

/**
 * Executes a try-it request on behalf of the documentation panel.
 *
 * Every outbound call in this package goes through {@see OutboundRequestGuard};
 * there is no second path. The feature is off by default and only an operator's
 * explicit configuration turns it on.
 */
final class ProxyController
{
    /** @var list<string> */
    private const BODYLESS_METHODS = ['GET', 'HEAD'];

    /**
     * CR, LF, a double quote, a backslash or NUL in a part name/filename would break
     * out of the quoted Content-Disposition parameter (a trailing backslash escapes the
     * closing quote for a receiver that unescapes). Refused explicitly rather than
     * relying on the installed psr7 version to escape it.
     */
    private const PART_PARAMETER_FORBIDDEN = '/[\r\n"\\\\\x00]/';

    public function __construct(
        private readonly OutboundRequestGuard $guard,
        private readonly AuthProfileStore $profiles,
    ) {}

    public function __invoke(Request $request): JsonResponse
    {

        if (! (bool) config('api-dock.try_it.enabled', false)) {
            return self::error(
                'The API Dock try-it proxy is disabled. Enable api-dock.try_it.enabled to use it.',
                Response::HTTP_FORBIDDEN,
            );
        }

        $data = $request->validate([
            'method' => ['required', 'string', 'max:10'],
            'url' => ['sometimes', 'nullable', 'string', 'max:2048'],
            'server' => ['sometimes', 'nullable', 'string', 'max:2048'],
            'server_variables' => ['sometimes', 'array'],
            'server_variables.*' => ['nullable', 'string', 'max:255'],
            'server_variable_spec' => ['sometimes', 'array'],
            'path' => ['sometimes', 'nullable', 'string', 'max:2048'],
            'query' => ['sometimes', 'array'],
            'query.*' => ['nullable', 'string', 'max:2048'],
            'headers' => ['sometimes', 'array'],
            'headers.*' => ['nullable', 'string', 'max:4096'],
            'profile' => ['sometimes', 'nullable', 'string', 'max:64'],
            'body_type' => ['sometimes', 'nullable', 'string', 'in:json,multipart'],
            'form_fields' => ['sometimes', 'array', 'max:200'],
            'form_fields.*' => ['array'],
            'form_fields.*.name' => ['required', 'string', 'max:255', 'not_regex:'.self::PART_PARAMETER_FORBIDDEN],
            // Nullable: an empty form value is legitimate, and ConvertEmptyStringsToNull turns '' into null.
            'form_fields.*.value' => ['nullable', 'string', 'max:65535'],
            'form_files' => ['sometimes', 'array', 'max:10'],
            'form_files.*' => ['array'],
            'form_files.*.name' => ['required', 'string', 'max:255', 'not_regex:'.self::PART_PARAMETER_FORBIDDEN],
            'form_files.*.filename' => ['required', 'string', 'max:255', 'not_regex:'.self::PART_PARAMETER_FORBIDDEN],
            // `D`: without it `$` also matches before a trailing newline.
            'form_files.*.content_type' => ['nullable', 'string', 'max:255', 'regex:/^[\w.+-]+\/[\w.+-]+$/D'],
            'form_files.*.data' => ['nullable', 'string'],
        ]);

        $method = strtoupper(trim(is_string($data['method']) ? $data['method'] : ''));

        if (! in_array($method, self::allowedMethods(), true)) {
            return self::error('The requested HTTP method is not allowed.', Response::HTTP_UNPROCESSABLE_ENTITY);
        }

        try {
            $target = $this->buildTargetUrl($data);
        } catch (RuntimeException $exception) {
            return self::error($exception->getMessage(), Response::HTTP_UNPROCESSABLE_ENTITY);
        }

        if ($target === null) {
            return self::error('A target url or server template is required.', Response::HTTP_UNPROCESSABLE_ENTITY);
        }

        $headers = OutboundRequestGuard::filterRequestHeaders(self::stringMap($data['headers'] ?? []));

        $body = null;
        $contentType = null;
        $sendsBody = ! in_array($method, self::BODYLESS_METHODS, true);

        if ($sendsBody && ($data['body_type'] ?? null) === 'multipart') {
            // The boundary is ours; a client Content-Type would carry a different one.
            // `body` is ignored in this mode.
            $headers = self::withoutHeader($headers, 'content-type');

            $built = self::buildMultipart($data['form_fields'] ?? [], $data['form_files'] ?? [], self::maxRequestBytes());

            if ($built instanceof JsonResponse) {
                return $built;
            }

            [$body, $contentType] = $built;

            if (strlen($body) > self::maxRequestBytes()) {
                return self::requestTooLarge();
            }
        } elseif ($request->exists('body') && $sendsBody) {
            try {
                $body = self::encodeBody($request->input('body'));
            } catch (JsonException) {
                return self::error('The request body could not be encoded as JSON.', Response::HTTP_UNPROCESSABLE_ENTITY);
            }

            $contentType = self::headerValue($headers, 'content-type') ?? 'application/json';
            $headers = self::withoutHeader($headers, 'content-type');

            // The cap runs in both directions. A throttle bounds how OFTEN the
            // panel can call out, not how much this server buffers and ships per
            // call, so an unbounded body is memory and egress an operator never
            // agreed to.
            if ($body !== null && strlen($body) > self::maxRequestBytes()) {
                return self::requestTooLarge();
            }
        }

        $profileId = is_string($data['profile'] ?? null) ? $data['profile'] : null;

        if ($profileId !== null && $profileId !== '') {
            $applied = $this->applyProfile($headers, $profileId);

            if ($applied instanceof JsonResponse) {
                return $applied;
            }

            $headers = $applied;
        }

        try {
            $result = $this->guard->send($method, $target, $headers, $body, $contentType);
        } catch (RuntimeException $exception) {
            // Guard messages describe the host, scheme or variable that was refused.
            // They never carry a header, and therefore never a credential.
            return self::error($exception->getMessage(), Response::HTTP_UNPROCESSABLE_ENTITY);
        } catch (Throwable $exception) {
            // The CLASS name only — never the message, and never a chained cause.
            // An upstream exception can quote the request it was building, and the
            // outbound headers are an argument of this stack frame, so nothing
            // beyond the type of failure may leave here. Without this much, every
            // failure looked identical from the panel and was undiagnosable.
            return self::error(
                'The try-it request could not be completed ('.class_basename($exception).').',
                Response::HTTP_BAD_GATEWAY,
            );
        }

        $queryPosition = strpos($result['url'], '?');

        return new JsonResponse([
            'status' => $result['status'],
            'headers' => $result['headers'],
            'body' => $result['body'],
            // True when the upstream body was not text: the guard replaced it with
            // a placeholder rather than let malformed UTF-8 reach json_encode().
            'binary' => $result['binary'],
            'truncated' => $result['truncated'],
            'host' => $result['host'],
            // Query stripped: it is echoed back to the panel and never needs to be.
            'url' => $queryPosition === false ? $result['url'] : substr($result['url'], 0, $queryPosition),
        ]);
    }

    /**
     * @param  array<string, mixed>  $data
     */
    private function buildTargetUrl(array $data): ?string
    {
        $server = is_string($data['server'] ?? null) ? trim($data['server']) : '';
        $url = is_string($data['url'] ?? null) ? trim($data['url']) : '';

        if ($server !== '') {
            $target = $this->guard->substituteServerTemplate(
                $server,
                self::stringMap($data['server_variables'] ?? []),
                is_array($data['server_variable_spec'] ?? null) ? $data['server_variable_spec'] : [],
            );
        } elseif ($url !== '') {
            $target = $url;
        } else {
            return null;
        }

        $path = is_string($data['path'] ?? null) ? trim($data['path']) : '';

        if ($path !== '') {
            $target = rtrim($target, '/').(str_starts_with($path, '/') ? $path : '/'.$path);
        }

        $query = self::stringMap($data['query'] ?? []);

        if ($query !== []) {
            $target .= (str_contains($target, '?') ? '&' : '?').http_build_query($query);
        }

        return $target;
    }

    /**
     * @param  array<string, string>  $headers
     * @return array<string, string>|JsonResponse
     */
    private function applyProfile(array $headers, string $profileId): array|JsonResponse
    {
        if (! self::sessionStarted()) {
            return self::error('A session is required to use a stored try-it profile.', Response::HTTP_UNPROCESSABLE_ENTITY);
        }

        $profile = $this->profiles->find($profileId);

        if ($profile === null) {
            return self::error('The requested try-it profile does not exist for this session.', Response::HTTP_NOT_FOUND);
        }

        $credential = $this->profiles->revealCredentialForOutboundRequest($profileId);

        if ($credential === null) {
            return self::error('The stored try-it credential could not be read.', Response::HTTP_UNPROCESSABLE_ENTITY);
        }

        $name = $profile['scheme'] === 'header' ? $profile['credential_header'] : 'Authorization';

        if ($name === null) {
            return self::error('The stored try-it profile has no credential header name.', Response::HTTP_UNPROCESSABLE_ENTITY);
        }

        // The client cannot keep its own value alongside the profile's: a duplicate
        // Authorization header would otherwise be sent upstream.
        $headers = self::withoutHeader($headers, $name);

        $headers[$name] = match ($profile['scheme']) {
            'basic' => 'Basic '.base64_encode($credential),
            'header' => $credential,
            default => 'Bearer '.$credential,
        };

        unset($credential);

        return $headers;
    }

    /**
     * @param  array<string, string>  $headers
     * @return array<string, string>
     */
    private static function withoutHeader(array $headers, string $name): array
    {
        $name = strtolower($name);

        return array_filter(
            $headers,
            static fn (string $header): bool => strtolower($header) !== $name,
            ARRAY_FILTER_USE_KEY,
        );
    }

    /**
     * Fails closed on an unstarted session.
     *
     * Without StartSession there is no session to read a profile out of, and the
     * facade would hand back a store nobody persists. An operator who sets
     * `api-dock.middleware` to a stack without StartSession gets a refusal rather
     * than a credential lookup against a throwaway store.
     */
    private static function sessionStarted(): bool
    {
        try {
            return Session::isStarted();
        } catch (Throwable) {
            return false;
        }
    }

    /**
     * Build a multipart/form-data body: fields first, then files.
     *
     * The running total of raw bytes is checked while decoding so an oversized
     * payload is refused before every file is decoded; the caller applies the
     * authoritative cap to the built string.
     *
     * @return array{0: string, 1: string}|JsonResponse
     */
    private static function buildMultipart(mixed $fields, mixed $files, int $maxRequestBytes): array|JsonResponse
    {
        $elements = [];
        $total = 0;

        foreach (is_array($fields) ? $fields : [] as $field) {
            if (! is_array($field) || ! is_string($field['name'] ?? null)) {
                continue;
            }

            $value = is_string($field['value'] ?? null) ? $field['value'] : '';
            $total += strlen($value);

            if ($total > $maxRequestBytes) {
                return self::requestTooLarge();
            }

            $elements[] = ['name' => $field['name'], 'contents' => $value];
        }

        foreach (is_array($files) ? $files : [] as $file) {
            if (! is_array($file) || ! is_string($file['name'] ?? null) || ! is_string($file['filename'] ?? null)) {
                continue;
            }

            $encoded = is_string($file['data'] ?? null) ? $file['data'] : '';
            $remaining = $maxRequestBytes - $total;
            // Base64 expands 3 raw bytes into 4 characters (plus optional MIME line
            // breaks and up to 2 `=` padding bytes). Anything past 1.5x the
            // remaining budget + 64 bytes cannot decode within the cap and is
            // refused before allocating the decoded buffer.
            if (strlen($encoded) > intdiv($remaining * 3 + 1, 2) + 64) {
                return self::requestTooLarge();
            }

            $decoded = base64_decode($encoded, true);

            if ($decoded === false) {
                return self::error('A form file is not valid base64.', Response::HTTP_UNPROCESSABLE_ENTITY);
            }

            $total += strlen($decoded);

            if ($total > $maxRequestBytes) {
                return self::requestTooLarge();
            }

            $contentType = is_string($file['content_type'] ?? null) ? $file['content_type'] : 'application/octet-stream';

            $elements[] = [
                'name' => $file['name'],
                'contents' => $decoded,
                'filename' => $file['filename'],
                'headers' => ['Content-Type' => $contentType],
            ];
        }

        $stream = new MultipartStream($elements);

        return [(string) $stream, 'multipart/form-data; boundary='.$stream->getBoundary()];
    }

    private static function requestTooLarge(): JsonResponse
    {
        return self::error(
            'The request body exceeds the configured try-it limit of '.self::maxRequestBytes().' bytes.',
            Response::HTTP_UNPROCESSABLE_ENTITY,
        );
    }

    private static function maxRequestBytes(): int
    {
        /** @var mixed $max */
        $max = config('api-dock.try_it.max_request_bytes', 262144);
        $max = is_numeric($max) ? (int) $max : 262144;

        return $max > 0 ? $max : 262144;
    }

    /**
     * @return list<string>
     */
    private static function allowedMethods(): array
    {
        /** @var mixed $configured */
        $configured = config('api-dock.try_it.allowed_methods', OutboundRequestGuard::SUPPORTED_METHODS);
        $configured = is_array($configured) ? $configured : [];

        $methods = [];

        foreach ($configured as $method) {
            if (! is_string($method)) {
                continue;
            }

            $method = strtoupper(trim($method));

            // Intersected with the guard's own list so config can narrow the verbs
            // but never widen them.
            if (in_array($method, OutboundRequestGuard::SUPPORTED_METHODS, true)) {
                $methods[] = $method;
            }
        }

        return array_values(array_unique($methods));
    }

    /**
     * @throws JsonException
     */
    private static function encodeBody(mixed $body): ?string
    {
        if ($body === null) {
            return null;
        }

        // The panel sends the editor text as a string precisely so the object/array shape
        // survives: re-encoding a decoded body turns `{}` into `[]` and unquotes a bare string.
        if (is_string($body)) {
            return $body;
        }

        return json_encode($body, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }

    /**
     * @param  array<string, string>  $headers
     */
    private static function headerValue(array $headers, string $name): ?string
    {
        foreach ($headers as $header => $value) {
            if (strtolower($header) === $name) {
                return $value;
            }
        }

        return null;
    }

    /**
     * @return array<string, string>
     */
    private static function stringMap(mixed $value): array
    {
        if (! is_array($value)) {
            return [];
        }

        $map = [];

        foreach ($value as $key => $item) {
            if (! is_string($key) || $item === null) {
                continue;
            }

            if (is_string($item) || is_int($item) || is_float($item) || is_bool($item)) {
                $map[$key] = is_bool($item) ? ($item ? 'true' : 'false') : (string) $item;
            }
        }

        return $map;
    }

    private static function error(string $message, int $status): JsonResponse
    {
        return new JsonResponse(['message' => $message], $status);
    }
}
