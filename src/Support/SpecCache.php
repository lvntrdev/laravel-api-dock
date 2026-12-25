<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Support;

use Illuminate\Http\Request;
use Illuminate\Routing\Route;
use JsonException;
use Lvntr\ApiDock\ApiDockServiceProvider;
use RuntimeException;
use Throwable;

/**
 * Atomic file cache for the generated OpenAPI document served over HTTP.
 *
 * Only HTTP controllers consult this cache; console commands (`sync`, `diff`,
 * `export`, `audit`, `mcp-serve`) always inspect live code so CI checks and
 * developer artifacts never read a stale cached spec.
 */
final readonly class SpecCache
{
    private const JSON_FLAGS = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE;

    private const META_KEY = '_api_dock_cache_meta';

    public function __construct(private string $path)
    {
        if ($this->path === '') {
            throw new RuntimeException('The API Dock cache path cannot be empty.');
        }
    }

    public static function fromConfig(?string $api = null): self
    {
        $configured = config('api-dock.cache.path');

        if ($configured === null) {
            $configured = base_path('bootstrap/cache/api-dock.json');
        }

        if (! is_string($configured) || trim($configured) === '') {
            throw new RuntimeException('The api-dock.cache.path configuration value must be a non-empty string.');
        }

        return new self(self::qualifyPathForApi($configured, $api));
    }

    public static function qualifyPathForApi(string $basePath, ?string $api): string
    {
        $primary = ApiDockServiceProvider::scrambleApi();

        if ($api === null || $api === '' || $api === $primary) {
            return $basePath;
        }

        if (! ApiDockServiceProvider::isValidApiIdentifier($api)) {
            throw new RuntimeException(sprintf('Invalid API Dock Scramble API identifier [%s].', $api));
        }

        if (str_ends_with(strtolower($basePath), '.json')) {
            return substr($basePath, 0, -5).'.'.$api.'.json';
        }

        return $basePath.'.'.$api;
    }

    public function path(): string
    {
        return $this->path;
    }

    public function exists(): bool
    {
        return is_file($this->path);
    }

    /**
     * Reads the cached OpenAPI document if present and valid, falling back to
     * live generation when no cache exists.
     *
     * @return array<string, mixed>
     */
    public function readOrGenerate(DocumentGenerator $generator, ?string $api = null): array
    {
        $cached = $this->read();

        return $cached ?? $generator($api);
    }

    /**
     * @return array<string, mixed>|null
     */
    public function read(): ?array
    {
        if (! is_file($this->path)) {
            return null;
        }

        $contents = @file_get_contents($this->path);

        if ($contents === false) {
            return null;
        }

        try {
            $decoded = OpenApiSnapshot::decodeJsonObject($contents);
        } catch (JsonException|RuntimeException) {
            return null;
        }

        $meta = is_array($decoded[self::META_KEY] ?? null) ? $decoded[self::META_KEY] : null;
        unset($decoded[self::META_KEY]);

        if (is_string($meta['routes_hash'] ?? null)) {
            $currentRoutesHash = self::currentRoutesFingerprint();

            if ($currentRoutesHash !== null && $meta['routes_hash'] !== $currentRoutesHash) {
                return null;
            }
        }

        if ($decoded === []) {
            return null;
        }

        /** @var array<string, mixed> $decoded */
        return $decoded;
    }

    /**
     * Reads the cached specification (or generates it live) and adapts any
     * default `APP_URL`-derived server origin/base-path to the active HTTP request.
     *
     * @return array<string, mixed>
     */
    public function readOrGenerateForRequest(
        DocumentGenerator $generator,
        Request $request,
        ?string $api = null,
    ): array {
        [$cachedOrigin, $cachedBaseUrl] = $this->readCachedAppMeta();
        $cached = $this->read();

        if ($cached === null) {
            return $generator($api);
        }

        $requestHostOrigin = rtrim($request->getSchemeAndHttpHost(), '/');
        $requestBasePath = rtrim($request->getBaseUrl(), '/');
        $bakedOrigins = array_values(array_unique(array_filter([
            $cachedOrigin,
            self::configuredAppOrigin(),
        ], static fn (?string $origin): bool => is_string($origin) && $origin !== '')));
        $bakedBaseUrls = array_values(array_unique(array_filter([
            $cachedBaseUrl,
            self::configuredAppBaseUrl(),
        ], static fn (?string $base): bool => is_string($base) && $base !== '')));

        if ($requestHostOrigin === '' || $bakedOrigins === []) {
            return $cached;
        }

        return self::rewriteDocumentServerOrigins(
            $cached,
            $bakedOrigins,
            $bakedBaseUrls,
            $requestHostOrigin,
            $requestBasePath,
        );
    }

    /**
     * @param  array<string, mixed>  $document
     *
     * @throws JsonException
     */
    public function write(array $document): void
    {
        $directory = dirname($this->path);

        if (! is_dir($directory) && ! @mkdir($directory, 0755, true) && ! is_dir($directory)) {
            throw new RuntimeException(sprintf('Unable to create the API Dock cache directory [%s].', $directory));
        }

        unset($document[self::META_KEY]);
        $payload = [
            self::META_KEY => [
                'routes_hash' => self::currentRoutesFingerprint(),
                'app_origin' => self::configuredAppOrigin(),
                'app_base_url' => self::configuredAppBaseUrl(),
            ],
            ...$document,
        ];

        $encoded = json_encode($payload, self::JSON_FLAGS | JSON_THROW_ON_ERROR).PHP_EOL;
        $temp = @tempnam($directory, 'api-dock-spec-');

        if ($temp === false) {
            throw new RuntimeException(sprintf('Unable to allocate a temporary cache file in [%s].', $directory));
        }

        if (@file_put_contents($temp, $encoded) === false) {
            @unlink($temp);

            throw new RuntimeException(sprintf('Unable to write the API Dock cache file [%s].', $this->path));
        }

        @chmod($temp, 0644);

        if (! @rename($temp, $this->path)) {
            @unlink($temp);

            throw new RuntimeException(sprintf('Unable to move the API Dock cache file into place at [%s].', $this->path));
        }
    }

    public function clear(): void
    {
        if (is_file($this->path) && ! @unlink($this->path) && is_file($this->path)) {
            throw new RuntimeException(sprintf('Unable to delete the API Dock cache file at [%s].', $this->path));
        }
    }

    public static function configuredAppOrigin(): ?string
    {
        $appUrl = config('app.url');

        if (! is_string($appUrl) || trim($appUrl) === '') {
            return null;
        }

        return self::extractOrigin(trim($appUrl));
    }

    public static function configuredAppBaseUrl(): ?string
    {
        $appUrl = config('app.url');

        if (! is_string($appUrl) || trim($appUrl) === '') {
            return null;
        }

        $trimmed = rtrim(trim($appUrl), '/');
        $origin = self::extractOrigin($trimmed);

        if ($origin === null) {
            return null;
        }

        $path = parse_url($trimmed, PHP_URL_PATH);
        $basePath = is_string($path) ? rtrim($path, '/') : '';

        return $origin.$basePath;
    }

    public static function extractOrigin(string $url): ?string
    {
        if (str_contains($url, '{')) {
            $schemeEnd = strpos($url, '://');
            $authorityPart = $schemeEnd !== false ? substr($url, $schemeEnd + 3) : $url;
            $authorityOnly = explode('/', $authorityPart, 2)[0];

            if (str_contains($authorityOnly, '{')) {
                return null;
            }
        }

        $parts = parse_url($url);

        if (! is_array($parts) || ! isset($parts['scheme'], $parts['host']) || $parts['host'] === '') {
            return null;
        }

        $port = isset($parts['port']) ? ':'.$parts['port'] : '';

        return strtolower($parts['scheme']).'://'.strtolower($parts['host']).$port;
    }

    /**
     * Aligns runtime-environment server URLs in `$current` with untemplated
     * server URLs in `$snapshot` when only the host/scheme differs (for example
     * a snapshot generated under `http://localhost` viewed on a staging or
     * tenant host) while keeping base-path or variable changes visible.
     *
     * @param  array<string, mixed>  $snapshot
     * @param  array<string, mixed>  $current
     * @param  list<string>  $environmentOrigins
     * @return array<string, mixed>
     */
    public static function alignRuntimeServersToSnapshot(
        array $snapshot,
        array $current,
        array $environmentOrigins,
    ): array {
        $normalisedEnv = array_values(array_unique(array_filter(array_map(
            static fn (string $origin): ?string => self::extractOrigin($origin) ?? (trim($origin) !== '' ? strtolower(rtrim(trim($origin), '/')) : null),
            $environmentOrigins,
        ))));

        if ($normalisedEnv === []) {
            return $current;
        }

        if (is_array($snapshot['servers'] ?? null) && is_array($current['servers'] ?? null)) {
            $current['servers'] = self::alignServerList($snapshot['servers'], $current['servers'], $normalisedEnv);
        }

        if (is_array($snapshot['paths'] ?? null) && is_array($current['paths'] ?? null)) {
            foreach ($current['paths'] as $path => $currentPathItem) {
                if (! is_array($currentPathItem) || ! is_array($snapshot['paths'][$path] ?? null)) {
                    continue;
                }

                $snapPathItem = $snapshot['paths'][$path];

                if (is_array($snapPathItem['servers'] ?? null) && is_array($currentPathItem['servers'] ?? null)) {
                    $current['paths'][$path]['servers'] = self::alignServerList(
                        $snapPathItem['servers'],
                        $currentPathItem['servers'],
                        $normalisedEnv,
                    );
                }

                foreach (['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as $method) {
                    if (
                        is_array($snapPathItem[$method]['servers'] ?? null)
                        && is_array($currentPathItem[$method]['servers'] ?? null)
                    ) {
                        $current['paths'][$path][$method]['servers'] = self::alignServerList(
                            $snapPathItem[$method]['servers'],
                            $currentPathItem[$method]['servers'],
                            $normalisedEnv,
                        );
                    }
                }
            }
        }

        return $current;
    }

    /**
     * @param  array<array-key, mixed>  $snapshotServers
     * @param  array<array-key, mixed>  $currentServers
     * @param  list<string>  $environmentOrigins
     * @return array<array-key, mixed>
     */
    private static function alignServerList(
        array $snapshotServers,
        array $currentServers,
        array $environmentOrigins,
    ): array {
        if (count($snapshotServers) !== count($currentServers)) {
            return $currentServers;
        }

        foreach ($currentServers as $idx => $currentServer) {
            $snapshotServer = $snapshotServers[$idx] ?? null;

            if (! is_array($currentServer) || ! is_array($snapshotServer)) {
                continue;
            }

            $currentUrl = is_string($currentServer['url'] ?? null) ? trim($currentServer['url']) : '';
            $snapshotUrl = is_string($snapshotServer['url'] ?? null) ? trim($snapshotServer['url']) : '';

            if ($currentUrl === '' || $snapshotUrl === '' || $currentUrl === $snapshotUrl) {
                continue;
            }

            $currentOrigin = self::extractOrigin($currentUrl);
            $snapshotOrigin = self::extractOrigin($snapshotUrl);

            if ($currentOrigin === null || $snapshotOrigin === null) {
                continue;
            }

            if (! in_array($currentOrigin, $environmentOrigins, true)) {
                continue;
            }

            $currentSuffix = self::urlSuffixAfterOrigin($currentUrl);
            $snapshotSuffix = self::urlSuffixAfterOrigin($snapshotUrl);

            if ($currentSuffix === $snapshotSuffix) {
                $currentServers[$idx]['url'] = substr($snapshotUrl, 0, strlen($snapshotUrl) - strlen($snapshotSuffix)).$currentSuffix;
            }
        }

        return $currentServers;
    }

    private static function urlSuffixAfterOrigin(string $url): string
    {
        $schemePos = strpos($url, '://');

        if ($schemePos === false) {
            return $url;
        }

        $rest = substr($url, $schemePos + 3);
        $slashPos = strpos($rest, '/');
        $queryPos = strpos($rest, '?');

        if ($slashPos === false && $queryPos === false) {
            return '';
        }

        if ($slashPos === false) {
            return substr($rest, (int) $queryPos);
        }

        if ($queryPos === false) {
            return rtrim(substr($rest, $slashPos), '/');
        }

        return rtrim(substr($rest, min($slashPos, $queryPos)), '/');
    }

    /**
     * @return array{0: string|null, 1: string|null}
     */
    private function readCachedAppMeta(): array
    {
        if (! is_file($this->path)) {
            return [null, null];
        }

        $contents = @file_get_contents($this->path);

        if ($contents === false) {
            return [null, null];
        }

        try {
            $decoded = json_decode($contents, true, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            return [null, null];
        }

        $meta = is_array($decoded[self::META_KEY] ?? null) ? $decoded[self::META_KEY] : null;
        $origin = is_string($meta['app_origin'] ?? null) && $meta['app_origin'] !== ''
            ? $meta['app_origin']
            : null;
        $baseUrl = is_string($meta['app_base_url'] ?? null) && $meta['app_base_url'] !== ''
            ? rtrim($meta['app_base_url'], '/')
            : null;

        return [$origin, $baseUrl];
    }

    /**
     * @param  array<string, mixed>  $document
     * @param  list<string>  $bakedOrigins
     * @param  list<string>  $bakedBaseUrls
     * @return array<string, mixed>
     */
    private static function rewriteDocumentServerOrigins(
        array $document,
        array $bakedOrigins,
        array $bakedBaseUrls,
        string $requestHostOrigin,
        string $requestBasePath,
    ): array {
        $targetExtracted = self::extractOrigin($requestHostOrigin);

        if ($targetExtracted === null) {
            return $document;
        }

        $normalisedBaked = array_values(array_unique(array_filter(array_map(
            static fn (string $origin): ?string => self::extractOrigin($origin),
            $bakedOrigins,
        ))));

        if ($normalisedBaked === []) {
            return $document;
        }

        $bakedBasePaths = [];

        foreach ($bakedBaseUrls as $baseUrl) {
            $path = parse_url($baseUrl, PHP_URL_PATH);

            if (is_string($path)) {
                $clean = rtrim($path, '/');

                if ($clean !== '') {
                    $bakedBasePaths[] = $clean;
                }
            }
        }

        $bakedBasePaths = array_values(array_unique($bakedBasePaths));
        usort($bakedBasePaths, static fn (string $a, string $b): int => strlen($b) <=> strlen($a));

        if (is_array($document['servers'] ?? null)) {
            $document['servers'] = self::rewriteServerEntries(
                $document['servers'],
                $normalisedBaked,
                $bakedBasePaths,
                $requestHostOrigin,
                $requestBasePath,
            );
        }

        if (is_array($document['paths'] ?? null)) {
            foreach ($document['paths'] as $path => $pathItem) {
                if (! is_array($pathItem)) {
                    continue;
                }

                if (is_array($pathItem['servers'] ?? null)) {
                    $document['paths'][$path]['servers'] = self::rewriteServerEntries(
                        $pathItem['servers'],
                        $normalisedBaked,
                        $bakedBasePaths,
                        $requestHostOrigin,
                        $requestBasePath,
                    );
                }

                foreach (['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as $method) {
                    if (is_array($pathItem[$method]['servers'] ?? null)) {
                        $document['paths'][$path][$method]['servers'] = self::rewriteServerEntries(
                            $pathItem[$method]['servers'],
                            $normalisedBaked,
                            $bakedBasePaths,
                            $requestHostOrigin,
                            $requestBasePath,
                        );
                    }
                }
            }
        }

        return $document;
    }

    /**
     * @param  array<array-key, mixed>  $servers
     * @param  list<string>  $bakedOrigins
     * @param  list<string>  $bakedBasePaths
     * @return array<array-key, mixed>
     */
    private static function rewriteServerEntries(
        array $servers,
        array $bakedOrigins,
        array $bakedBasePaths,
        string $requestHostOrigin,
        string $requestBasePath,
    ): array {
        foreach ($servers as $idx => $server) {
            if (! is_array($server) || ! is_string($server['url'] ?? null)) {
                continue;
            }

            $url = trim($server['url']);
            $origin = self::extractOrigin($url);

            if ($origin === null || ! in_array($origin, $bakedOrigins, true)) {
                continue;
            }

            $schemePos = strpos($url, '://');

            if ($schemePos === false) {
                continue;
            }

            $rest = substr($url, $schemePos + 3);
            $slashPos = strpos($rest, '/');
            $queryPos = strpos($rest, '?');

            if ($slashPos === false && $queryPos === false) {
                $suffix = '';
            } elseif ($slashPos === false) {
                $suffix = substr($rest, (int) $queryPos);
            } elseif ($queryPos === false) {
                $suffix = substr($rest, $slashPos);
            } else {
                $suffix = substr($rest, min($slashPos, $queryPos));
            }

            $matchedBakedPrefix = '';

            foreach ($bakedBasePaths as $bakedPath) {
                if (
                    $suffix === $bakedPath
                    || str_starts_with($suffix, $bakedPath.'/')
                    || str_starts_with($suffix, $bakedPath.'?')
                ) {
                    $matchedBakedPrefix = $bakedPath;

                    break;
                }
            }

            if ($matchedBakedPrefix !== '') {
                $relativeAfterBase = substr($suffix, strlen($matchedBakedPrefix));
                $effectiveBasePath = $requestBasePath !== '' ? $requestBasePath : $matchedBakedPrefix;
                $servers[$idx]['url'] = rtrim($requestHostOrigin, '/').$effectiveBasePath.$relativeAfterBase;
            } elseif (
                $requestBasePath !== ''
                && $suffix !== $requestBasePath
                && ! str_starts_with($suffix, $requestBasePath.'/')
                && ! str_starts_with($suffix, $requestBasePath.'?')
            ) {
                $servers[$idx]['url'] = rtrim($requestHostOrigin, '/').$requestBasePath.$suffix;
            } else {
                $servers[$idx]['url'] = rtrim($requestHostOrigin, '/').$suffix;
            }
        }

        return $servers;
    }

    private static function currentRoutesFingerprint(): ?string
    {
        try {
            $app = app();

            if (! $app->bound('router')) {
                return null;
            }

            /** @var list<Route> $routes */
            $routes = $app->make('router')->getRoutes()->getRoutes();
            $signatures = [];

            foreach ($routes as $route) {
                $methods = $route->methods();
                sort($methods, SORT_STRING);
                $action = $route->getActionName();
                /** @var array<array-key, mixed> $rawMiddleware */
                $rawMiddleware = $route->middleware();
                $middleware = array_map(
                    static fn (mixed $item): string => is_string($item) ? $item : (is_object($item) ? $item::class : ''),
                    $rawMiddleware,
                );
                $routeName = (string) $route->getName();

                // `php artisan route:cache` assigns synthetic `generated::...` names
                // to unnamed routes; stripping them keeps the cache fingerprint
                // identical whether routes were compiled before or after `api-dock:cache`.
                if (str_starts_with($routeName, 'generated::')) {
                    $routeName = '';
                }

                $signatures[] = implode('|', [
                    implode(',', $methods),
                    (string) $route->getDomain(),
                    $route->uri(),
                    $action,
                    $routeName,
                    implode(',', $middleware),
                ]);
            }

            sort($signatures, SORT_STRING);

            return hash('sha256', implode("\n", $signatures));
        } catch (Throwable) {
            return null;
        }
    }
}
