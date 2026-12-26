<?php

declare(strict_types=1);

namespace Lvntr\ApiDock;

use Composer\InstalledVersions;
use Dedoc\Scramble\Scramble;
use Illuminate\Contracts\Auth\Authenticatable;
use Illuminate\Foundation\Http\Middleware\TrimStrings;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Gate;
use Illuminate\Support\HtmlString;
use Illuminate\Testing\TestResponse;
use InvalidArgumentException;
use Lvntr\ApiDock\Console\AgentGuideCommand;
use Lvntr\ApiDock\Console\AuditCommand;
use Lvntr\ApiDock\Console\CacheCommand;
use Lvntr\ApiDock\Console\ClearCommand;
use Lvntr\ApiDock\Console\DiffCommand;
use Lvntr\ApiDock\Console\ExportCommand;
use Lvntr\ApiDock\Console\McpServeCommand;
use Lvntr\ApiDock\Console\SyncCommand;
use Lvntr\ApiDock\Extensions\AiMetadataOperationExtension;
use Lvntr\ApiDock\Extensions\FeatureOperationExtension;
use Lvntr\ApiDock\Http\Middleware\ApiDockAccess;
use Lvntr\ApiDock\Testing\ContractAssertion;
use RuntimeException;
use Spatie\LaravelPackageTools\Package;
use Spatie\LaravelPackageTools\PackageServiceProvider;
use Symfony\Component\HttpFoundation\Response;

final class ApiDockServiceProvider extends PackageServiceProvider
{
    /**
     * Fallback when the installed version cannot be resolved.
     *
     * The real version is a git tag: Composer packages do not carry a `version`
     * key, and this package is consumed through a VCS repository entry, so the
     * only authority at runtime is Composer's installed metadata.
     */
    public const VERSION = 'dev';

    /**
     * The rendered ` nonce="…"` attribute, or an empty string when no nonce is set.
     */
    private static string $nonceAttribute = '';

    /**
     * The installed package version, as Composer resolved it.
     *
     * Returns the git tag without its `v` prefix for a tagged install
     * (`0.0.3`), the branch alias for a branch install (`dev-main`), and
     * `self::VERSION` when the package is not a Composer install at all — a
     * local checkout running its own test suite, for instance.
     */
    public static function version(): string
    {
        if (! class_exists(InstalledVersions::class) || ! InstalledVersions::isInstalled('lvntr/api-dock')) {
            return self::VERSION;
        }

        $version = InstalledVersions::getPrettyVersion('lvntr/api-dock');

        // A root package with no tag on HEAD reports `1.0.0+no-version-set`,
        // which is a placeholder rather than a version anyone shipped.
        if (! is_string($version) || $version === '' || str_contains($version, 'no-version-set')) {
            return self::VERSION;
        }

        return ltrim($version, 'v');
    }

    public function configurePackage(Package $package): void
    {
        $package
            ->name('api-dock')
            ->hasConfigFile()
            ->hasRoutes('api-dock')
            ->hasViews()
            ->hasAssets()
            ->hasCommands(...$this->commandClasses());
    }

    public function packageBooted(): void
    {
        $this->registerDefaultAccessGate();
        $this->registerTestingMacros();

        // The proxy forwards what the reader typed: a multipart value or header that loses its
        // surrounding spaces is a different request. Global middleware runs before routing, so
        // the try-it path is matched rather than the route name.
        TrimStrings::skipWhen(fn (Request $request): bool => $request->isMethod('POST')
            && $request->is(trim((string) config('api-dock.route_prefix', 'api-dock'), '/').'/try-it'));

        if ($this->app->runningInConsole()) {
            $this->optimizes(
                optimize: 'api-dock:cache',
                clear: 'api-dock:clear',
                key: 'api-dock',
            );
        }

        // Appended to the host application's OWN Scramble API rather than a private
        // one. `Scramble::registerApi()` CLONES the default config at the moment it
        // is called (GeneratorConfigCollection::register), so a package that
        // registers during its own boot silently freezes a copy taken before the
        // application configured Scramble in its AppServiceProvider: its route
        // filter, its servers, its operation transformers — all missing, and the
        // documented base URL pointing at a host the API does not answer on.
        // Appending is order-independent, so it does not matter who boots first.
        //
        // Deferred to `booted` only so the default config is guaranteed to exist.
        $this->app->booted(function (): void {
            try {
                $this->registerScrambleExtensions();
            } catch (InvalidArgumentException) {
                // Defer invalid `api-dock.scramble_api` failure until an API Dock
                // route or Artisan command actually resolves `scrambleApi()`, so a
                // misconfigured docs setting cannot crash unrelated host routes on boot.
            }
        });
    }

    private function registerScrambleExtensions(): void
    {
        $registered = array_map(
            'strval',
            array_keys(Scramble::getConfigurationsInstance()->all()),
        );
        $explicitPrimary = config('api-dock.scramble_api') !== null
            ? [self::scrambleApi()]
            : [];
        $targets = array_values(array_unique([
            ...$explicitPrimary,
            ...self::configuredApiNames(),
        ]));

        foreach ($targets as $apiName) {
            if (! in_array($apiName, $registered, true)) {
                continue;
            }

            Scramble::configure($apiName)
                ->withOperationTransformers([
                    AiMetadataOperationExtension::class,
                    FeatureOperationExtension::class,
                ]);
        }
    }

    /**
     * The Scramble API this package documents by default.
     *
     * `default` is the one an application configures with a bare
     * `Scramble::configure()`. An application that keeps its documented surface in
     * a named API points this at that name instead.
     */
    public static function scrambleApi(): string
    {
        /** @var mixed $api */
        $api = config('api-dock.scramble_api');

        if ($api === null) {
            return Scramble::DEFAULT_API;
        }

        if (is_int($api)) {
            $api = (string) $api;
        }

        if (! is_string($api) || ! self::isValidApiIdentifier($api)) {
            throw new InvalidArgumentException(
                'The api-dock.scramble_api configuration value must be a valid Scramble API identifier ([A-Za-z0-9][A-Za-z0-9._-]{0,63}).',
            );
        }

        return $api;
    }

    /**
     * Map of Scramble API identifiers (`name => label`) exposed over HTTP.
     *
     * Accepts either a map (`['default' => 'Public v1', 'v2' => 'Public v2']`) or
     * a list (`['default', 'v2']`) under `api-dock.apis`. Identifiers are
     * restricted to `[A-Za-z0-9._-]+` so derived cache and snapshot filenames can
     * never traverse directories. Falls back to `[self::scrambleApi() => label]`.
     *
     * @return array<string|int, string>
     */
    public static function configuredApis(): array
    {
        /** @var mixed $raw */
        $raw = config('api-dock.apis', []);
        $resolved = [];

        if (is_array($raw) && $raw !== []) {
            if (array_is_list($raw)) {
                foreach ($raw as $value) {
                    $candidate = is_int($value) ? (string) $value : $value;

                    if (is_string($candidate) && self::isValidApiIdentifier($candidate)) {
                        $resolved[$candidate] = $candidate;
                    }
                }
            } else {
                foreach ($raw as $key => $value) {
                    $id = (string) $key;

                    if (self::isValidApiIdentifier($id) && (is_string($value) || is_int($value))) {
                        $label = trim((string) $value);

                        if ($label !== '') {
                            $resolved[$id] = $label;
                        }
                    }
                }
            }
        }

        if ($resolved !== []) {
            return $resolved;
        }

        $primary = self::scrambleApi();

        return [$primary => $primary];
    }

    /**
     * Returns configured Scramble API names strictly as strings, even when PHP
     * coerced a numeric key like `'1'` into `int(1)`.
     *
     * @return list<string>
     */
    public static function configuredApiNames(): array
    {
        return array_map('strval', array_keys(self::configuredApis()));
    }

    /**
     * Default Scramble API served when an HTTP request omits `?api=`.
     */
    public static function defaultHttpApi(): string
    {
        $configured = self::configuredApis();
        $primary = self::scrambleApi();

        if (array_key_exists($primary, $configured)) {
            return $primary;
        }

        $first = array_key_first($configured);

        return $first !== null ? (string) $first : $primary;
    }

    /**
     * Validates an HTTP `?api=` query parameter against `configuredApis()`.
     *
     * Returns `defaultHttpApi()` when `$requested` is null or empty, and `null`
     * when `$requested` is not an exposed API surface.
     */
    public static function resolveHttpApi(?string $requested): ?string
    {
        if ($requested === null || $requested === '') {
            return self::defaultHttpApi();
        }

        $configured = self::configuredApis();

        return isset($configured[$requested]) ? $requested : null;
    }

    public static function isValidApiIdentifier(string $name): bool
    {
        return preg_match('/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/', $name) === 1;
    }

    /**
     * The panel stylesheet, fonts included, as an inline `<style>` element.
     *
     * Read from the package itself, so the page always matches the installed version and
     * nothing has to be published to `public/`.
     */
    public static function css(): HtmlString
    {
        $css = self::escapeInlineCss(self::readDist('api-dock.css'));

        return new HtmlString('<style'.self::$nonceAttribute.'>'.$css.'</style>');
    }

    /**
     * The panel application as an inline `<script>` element.
     *
     * A module script runs after the document is parsed, so the mount element exists
     * wherever the view prints this.
     */
    public static function js(): HtmlString
    {
        $js = self::escapeInlineJs(self::readDist('api-dock.js'));

        return new HtmlString('<script type="module"'.self::$nonceAttribute.'>'.$js.'</script>');
    }

    /**
     * Set the CSP nonce printed on the panel's `<style>` and `<script>` elements.
     *
     * Call it on every request that sends a CSP header: the value is static, so a
     * long-running worker keeps the last one. `null` removes the attribute.
     */
    public static function cspNonce(?string $nonce): void
    {
        self::$nonceAttribute = $nonce === null || $nonce === '' ? '' : ' nonce="'.e($nonce).'"';
    }

    private static function readDist(string $file): string
    {
        $path = dirname(__DIR__).'/resources/dist/'.$file;
        $contents = @file_get_contents($path);

        if ($contents === false) {
            throw new RuntimeException(
                "API Dock cannot read its compiled asset [{$path}]. Reinstall lvntr/api-dock, or run `npm run build` in a source checkout.",
            );
        }

        return $contents;
    }

    /**
     * `<\/` is the same text as `</` in a CSS string, but does not close the element.
     */
    private static function escapeInlineCss(string $css): string
    {
        return (string) preg_replace('~</(?=style)~i', '<\\\\/', $css);
    }

    /**
     * `\x3C` is `<` in both a string and a regex literal, but not to the HTML parser.
     *
     * `<!--` is covered too: after it, a `<script` in the bundle would make the parser
     * skip the real closing tag.
     */
    private static function escapeInlineJs(string $js): string
    {
        return (string) preg_replace('~<(?=/script|!--)~i', '\x3C', $js);
    }

    /**
     * URL for a published package asset, fingerprinted by its own mtime.
     *
     * The published file keeps one filename forever, so without the fingerprint a browser
     * that cached `api-dock.js` once serves that copy after every upgrade. The mtime
     * changes when `vendor:publish` overwrites the file, and needs no build manifest.
     *
     * @deprecated 1.0.0 The package view inlines its assets through `css()` and `js()`.
     *             Kept through 1.x for applications that published the older view.
     */
    public static function assetUrl(string $file): string
    {
        $path = public_path('vendor/api-dock/'.$file);
        clearstatcache(true);
        $version = is_file($path) ? (string) filemtime($path) : self::VERSION;

        return asset('vendor/api-dock/'.$file).'?id='.$version;
    }

    /**
     * Register the deny-all `viewApiDock` default, so the optional gate fails closed.
     *
     * Only when `gate.enabled` is on and the application has not defined the ability
     * itself. Laravel already denies an ability nobody defined, so this does not create
     * the refusal — it makes it a deliberate, inspectable one: `Gate::has('viewApiDock')`
     * answers true, and an operator who turns the gate on and misspells the ability name
     * finds a registered refusal rather than a silent fallthrough.
     *
     * The `has()` guard is load-bearing in BOTH boot orders. An auto-discovered package
     * provider boots BEFORE the application's own providers, so `has()` is normally false
     * here and the host's later `Gate::define()` overwrites this default — which is the
     * intent. When this provider is instead listed after the host's provider in
     * `bootstrap/providers.php`, `has()` is already true and we must NOT overwrite:
     * clobbering it would revoke an ability the application deliberately granted and lock
     * out the very admins it was defined for.
     */
    private function registerDefaultAccessGate(): void
    {
        if (! (bool) config('api-dock.gate.enabled', false)) {
            return;
        }

        if (Gate::has(ApiDockAccess::ABILITY)) {
            return;
        }

        // The parameter is nullable so the refusal also covers an unauthenticated
        // request: given a callback whose first parameter does not admit null, Laravel
        // skips it for a guest instead of running it.
        Gate::define(
            ApiDockAccess::ABILITY,
            static fn (?Authenticatable $user): bool => false,
        );
    }

    private function registerTestingMacros(): void
    {
        if (! class_exists(TestResponse::class) || TestResponse::hasMacro('assertMatchesApiDockContract')) {
            return;
        }

        TestResponse::macro(
            'assertMatchesApiDockContract',
            function (?string $api = null, bool $validateRequest = true): TestResponse {
                /** @var TestResponse<Response> $this */
                return ContractAssertion::assertMatches(
                    response: $this,
                    api: $api,
                    validateRequest: $validateRequest,
                );
            },
        );
    }

    /**
     * Console commands are added here by the command-owning package tasks.
     *
     * @return array<class-string>
     */
    private function commandClasses(): array
    {
        return [
            SyncCommand::class,
            DiffCommand::class,
            ExportCommand::class,
            AgentGuideCommand::class,
            AuditCommand::class,
            CacheCommand::class,
            ClearCommand::class,
            McpServeCommand::class,
        ];
    }
}
