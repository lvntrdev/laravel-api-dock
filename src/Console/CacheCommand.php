<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Console;

use Illuminate\Console\Command;
use Lvntr\ApiDock\ApiDockServiceProvider;
use Lvntr\ApiDock\Support\DocumentGenerator;
use Lvntr\ApiDock\Support\SpecCache;
use Throwable;

final class CacheCommand extends Command
{
    protected $signature = 'api-dock:cache
        {--api= : Scramble API name to cache (defaults to all configured APIs)}';

    protected $description = 'Cache the generated OpenAPI specification for instant panel responses';

    public function handle(DocumentGenerator $documentGenerator): int
    {
        $requestedApi = $this->option('api');
        $targets = is_string($requestedApi) && trim($requestedApi) !== ''
            ? [trim($requestedApi)]
            : ApiDockServiceProvider::configuredApiNames();

        try {
            foreach ($targets as $api) {
                $cache = SpecCache::fromConfig($api);
                $cache->write($documentGenerator($api));
            }

            $this->components->info('API Dock OpenAPI specification cached successfully.');
        } catch (Throwable $throwable) {
            $this->components->error('Unable to cache API Dock specification: '.$throwable->getMessage());

            return self::FAILURE;
        }

        return self::SUCCESS;
    }
}
