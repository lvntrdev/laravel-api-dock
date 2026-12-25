<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Console;

use Illuminate\Console\Command;
use Illuminate\Contracts\Auth\Authenticatable;
use Illuminate\Contracts\Auth\UserProvider;
use Illuminate\Contracts\Http\Kernel;
use Illuminate\Support\Facades\Auth;
use Lvntr\ApiDock\Mcp\McpStdioServer;
use Lvntr\ApiDock\Support\DocumentGenerator;

final class McpServeCommand extends Command
{
    protected $signature = 'api-dock:mcp-serve
        {--read-only : Expose and execute only safe read operations (GET and HEAD)}
        {--header=* : Default HTTP header ("Name: Value") sent with every tool call}
        {--act-as= : Authenticatable user ID to impersonate on in-process tool calls (local/testing only)}
        {--guard= : Auth guard used with --act-as (defaults to auth.defaults.guard)}
        {--api= : Scramble API name to serve (defaults to api-dock.scramble_api)}';

    protected $description = 'Run a live Model Context Protocol (MCP) JSON-RPC 2.0 server over STDIO';

    public function handle(DocumentGenerator $documentGenerator, Kernel $kernel): int
    {
        $headers = $this->resolveDefaultHeaders();

        if ($headers === null) {
            return self::FAILURE;
        }

        $rawGuard = $this->option('guard');
        $guard = is_string($rawGuard) && trim($rawGuard) !== '' ? trim($rawGuard) : null;

        [$ok, $actingAs] = $this->resolveActingAsUser($guard);

        if (! $ok) {
            return self::FAILURE;
        }

        $rawApi = $this->option('api');
        $api = is_string($rawApi) && trim($rawApi) !== '' ? trim($rawApi) : null;

        $maxBytes = config('api-dock.try_it.max_response_bytes', 262144);
        $cap = is_numeric($maxBytes) && (int) $maxBytes > 0 ? (int) $maxBytes : 262144;

        try {
            $document = $documentGenerator($api);
            $server = new McpStdioServer(
                document: $document,
                kernel: $kernel,
                readOnly: $this->option('read-only') === true,
                defaultHeaders: $headers,
                maxResponseBytes: $cap,
                actingAs: $actingAs,
                authGuard: $guard,
                api: $api,
            );
        } catch (\Throwable $throwable) {
            $this->output->getErrorStyle()->writeln(
                'Unable to start MCP server: '.$throwable->getMessage(),
            );

            return self::FAILURE;
        }

        $server->serve(STDIN, STDOUT);

        return self::SUCCESS;
    }

    /**
     * Resolves `--act-as` strictly inside `local` or `testing` environments.
     *
     * @return array{0: bool, 1: Authenticatable|null}
     */
    private function resolveActingAsUser(?string $guard): array
    {
        $rawActAs = $this->option('act-as');

        if (! is_string($rawActAs) || trim($rawActAs) === '') {
            return [true, null];
        }

        if (! $this->laravel->environment(['local', 'testing'])) {
            $this->output->getErrorStyle()->writeln(
                'Refusing --act-as outside the "local" and "testing" environments. Use API_DOCK_MCP_TOKEN instead.',
            );

            return [false, null];
        }

        $identifier = trim($rawActAs);
        $effectiveGuard = $guard ?? (string) config('auth.defaults.guard', 'web');
        $provider = $this->resolveUserProvider($effectiveGuard);

        if ($provider === null) {
            $this->output->getErrorStyle()->writeln(sprintf(
                'Unable to resolve a user provider for guard "%s".',
                $effectiveGuard,
            ));

            return [false, null];
        }

        $lookupId = ctype_digit($identifier) ? (int) $identifier : $identifier;
        $user = $provider->retrieveById($lookupId);

        if (! $user instanceof Authenticatable) {
            $this->output->getErrorStyle()->writeln(sprintf(
                'No authenticatable user found for ID "%s" on guard "%s".',
                $identifier,
                $effectiveGuard,
            ));

            return [false, null];
        }

        return [true, $user];
    }

    private function resolveUserProvider(string $guardName): ?UserProvider
    {
        try {
            $guardInstance = Auth::guard($guardName);

            if (method_exists($guardInstance, 'getProvider')) {
                $provider = $guardInstance->getProvider();

                if ($provider instanceof UserProvider) {
                    return $provider;
                }
            }
        } catch (\Throwable) {
            // Fall through to configuration lookup.
        }

        $defaultGuard = (string) config('auth.defaults.guard', 'web');
        $providerName = config("auth.guards.{$guardName}.provider")
            ?? config("auth.guards.{$defaultGuard}.provider");

        if (! is_string($providerName) || $providerName === '') {
            return null;
        }

        return Auth::createUserProvider($providerName);
    }

    /**
     * Builds default headers from `API_DOCK_MCP_TOKEN` and `--header` flags.
     * Passing a bearer token through the environment keeps it off the process
     * command line (`ps`), while `--header` remains available for non-secret
     * headers such as `X-Tenant` or `Accept-Language`.
     *
     * @return array<string, string>|null
     */
    private function resolveDefaultHeaders(): ?array
    {
        $headers = [];
        $envToken = $_SERVER['API_DOCK_MCP_TOKEN'] ?? $_ENV['API_DOCK_MCP_TOKEN'] ?? getenv('API_DOCK_MCP_TOKEN');

        if (is_string($envToken) && trim($envToken) !== '') {
            $headers['Authorization'] = 'Bearer '.trim($envToken);
        }

        $rawHeaders = $this->option('header');

        foreach (is_array($rawHeaders) ? $rawHeaders : [] as $entry) {
            if (! is_string($entry) || ! str_contains($entry, ':')) {
                $this->output->getErrorStyle()->writeln('Invalid --header format; expected "Name: Value".');

                return null;
            }

            [$name, $value] = explode(':', $entry, 2);
            $name = trim($name);
            $value = trim($value);

            if ($name === '' || preg_match("/[\r\n\0]/", $name.$value) === 1) {
                $this->output->getErrorStyle()->writeln('Invalid header name or control character in --header.');

                return null;
            }

            $headers[$name] = $value;
        }

        return $headers;
    }
}
