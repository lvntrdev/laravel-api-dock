<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Console;

use Dedoc\Scramble\Scramble;
use Illuminate\Console\Command;
use Lvntr\ApiDock\ApiDockServiceProvider;
use Lvntr\ApiDock\Support\SpecCache;
use Throwable;

final class ClearCommand extends Command
{
    protected $signature = 'api-dock:clear
        {--api= : Scramble API name whose cache file should be cleared (defaults to all configured APIs)}';

    protected $description = 'Remove the cached API Dock OpenAPI specification file';

    public function handle(): int
    {
        $requestedApi = $this->option('api');
        $explicitApi = is_string($requestedApi) && trim($requestedApi) !== ''
            ? trim($requestedApi)
            : null;

        try {
            if ($explicitApi !== null) {
                if (! ApiDockServiceProvider::isValidApiIdentifier($explicitApi)) {
                    throw new \InvalidArgumentException(sprintf(
                        'Invalid Scramble API identifier [%s].',
                        $explicitApi,
                    ));
                }

                Scramble::getGeneratorConfig($explicitApi);
                $targets = [$explicitApi];
            } else {
                $targets = ApiDockServiceProvider::configuredApiNames();
            }

            foreach ($targets as $api) {
                SpecCache::fromConfig($api)->clear();
            }

            $this->components->info('API Dock OpenAPI specification cache cleared.');
        } catch (Throwable $throwable) {
            $this->components->error('Unable to clear API Dock specification cache: '.$throwable->getMessage());

            return self::FAILURE;
        }

        return self::SUCCESS;
    }
}
