<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Console;

use Illuminate\Console\Command;
use Lvntr\ApiDock\Support\DocumentGenerator;
use Lvntr\ApiDock\Support\OpenApiSnapshot;
use Lvntr\ApiDock\Support\SpecChange;
use Lvntr\ApiDock\Support\SpecDiffer;
use Lvntr\ApiDock\Support\SpecDiffResult;

final class SyncCommand extends Command
{
    protected $signature = 'api-dock:sync
        {--check : Exit with code 1 on breaking changes and do not write the snapshot}
        {--api= : Scramble API name to inspect (defaults to api-dock.scramble_api)}';

    protected $description = 'Regenerate, compare, and store the API Dock OpenAPI snapshot';

    public function handle(DocumentGenerator $documentGenerator): int
    {
        $rawApi = $this->option('api');
        $api = is_string($rawApi) && trim($rawApi) !== '' ? trim($rawApi) : null;

        $document = $documentGenerator($api);

        $snapshot = OpenApiSnapshot::fromConfig($api);
        $existing = $snapshot->read();

        if ($this->option('check') === true) {
            if ($existing === null) {
                $this->error(sprintf(
                    'No OpenAPI snapshot found at [%s]. Run `php artisan api-dock:sync` first.',
                    $snapshot->path(),
                ));

                return self::FAILURE;
            }

            if ($existing === [] || (! array_key_exists('openapi', $existing) && ! array_key_exists('paths', $existing))) {
                $this->error(sprintf(
                    'The OpenAPI snapshot at [%s] is empty or invalid. Run `php artisan api-dock:sync` first.',
                    $snapshot->path(),
                ));

                return self::FAILURE;
            }
        }

        $result = (new SpecDiffer)->diff($existing ?? [], $document);

        $this->renderResult($result);

        if ($this->option('check') === true) {
            return $result->hasBreaking() ? self::FAILURE : self::SUCCESS;
        }

        $snapshot->write($document);
        $this->info('OpenAPI snapshot written.');

        return self::SUCCESS;
    }

    private function renderResult(SpecDiffResult $result): void
    {
        if ($result->changes === []) {
            $this->info('No OpenAPI changes detected.');

            return;
        }

        foreach (['breaking', 'additive', 'cosmetic'] as $severity) {
            $changes = array_values(array_filter(
                $result->changes,
                static fn (SpecChange $change): bool => $change->severity === $severity,
            ));

            if ($changes === []) {
                continue;
            }

            $this->line(strtoupper($severity));

            foreach ($changes as $change) {
                $this->line(sprintf('  - [%s] %s', $change->type, $change->description));
            }
        }
    }
}
