<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Console;

use Illuminate\Console\Command;
use JsonException;
use Lvntr\ApiDock\Support\AuditResult;
use Lvntr\ApiDock\Support\ContractAuditor;
use Lvntr\ApiDock\Support\DocumentGenerator;

final class AuditCommand extends Command
{
    protected $signature = 'api-dock:audit
        {--strict : Exit with code 1 when warnings are present as well as errors}
        {--json : Emit the audit report as JSON}
        {--api= : Scramble API name to inspect (defaults to api-dock.scramble_api)}';

    protected $description = 'Audit the generated OpenAPI contract and AI metadata for drift and completeness';

    /** @throws JsonException */
    public function handle(DocumentGenerator $documentGenerator): int
    {
        $rawApi = $this->option('api');
        $api = is_string($rawApi) && trim($rawApi) !== '' ? trim($rawApi) : null;

        $strict = $this->option('strict') === true;
        $result = (new ContractAuditor)->audit($documentGenerator($api));

        if ($this->option('json') === true) {
            $this->line((string) json_encode(
                $result->toArray($strict),
                JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR,
            ));

            return $result->passes($strict) ? self::SUCCESS : self::FAILURE;
        }

        $this->renderResult($result);

        return $result->passes($strict) ? self::SUCCESS : self::FAILURE;
    }

    private function renderResult(AuditResult $result): void
    {
        $errors = $result->errors();
        $warnings = $result->warnings();

        if ($errors !== []) {
            $this->line('ERRORS');

            foreach ($errors as $issue) {
                $this->line(sprintf('  - [%s] %s', $issue->code, $issue->message));
            }
        }

        if ($warnings !== []) {
            if ($errors !== []) {
                $this->line('');
            }

            $this->line('WARNINGS');

            foreach ($warnings as $issue) {
                $this->line(sprintf('  - [%s] %s', $issue->code, $issue->message));
            }
        }

        $summary = sprintf(
            'Audited %d operation(s): %d error(s), %d warning(s).',
            $result->operationsAudited,
            count($errors),
            count($warnings),
        );

        if ($errors !== []) {
            $this->error($summary);

            return;
        }

        $this->info($summary);
    }
}
