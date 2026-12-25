<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Support;

final readonly class AuditResult
{
    /**
     * @param  list<AuditIssue>  $issues
     */
    public function __construct(
        public int $operationsAudited,
        public array $issues,
    ) {}

    /**
     * @return list<AuditIssue>
     */
    public function errors(): array
    {
        return array_values(array_filter(
            $this->issues,
            static fn (AuditIssue $issue): bool => $issue->severity === AuditIssue::SEVERITY_ERROR,
        ));
    }

    /**
     * @return list<AuditIssue>
     */
    public function warnings(): array
    {
        return array_values(array_filter(
            $this->issues,
            static fn (AuditIssue $issue): bool => $issue->severity === AuditIssue::SEVERITY_WARNING,
        ));
    }

    public function hasErrors(): bool
    {
        return $this->errors() !== [];
    }

    public function hasWarnings(): bool
    {
        return $this->warnings() !== [];
    }

    public function passes(bool $strict = false): bool
    {
        if ($this->hasErrors()) {
            return false;
        }

        return ! ($strict && $this->hasWarnings());
    }

    /**
     * @return array{
     *     passed: bool,
     *     operations_audited: int,
     *     error_count: int,
     *     warning_count: int,
     *     issues: list<array{
     *         severity: 'error'|'warning',
     *         path: string,
     *         operation: ?string,
     *         code: string,
     *         message: string
     *     }>
     * }
     */
    public function toArray(bool $strict = false): array
    {
        return [
            'passed' => $this->passes($strict),
            'operations_audited' => $this->operationsAudited,
            'error_count' => count($this->errors()),
            'warning_count' => count($this->warnings()),
            'issues' => array_map(
                static fn (AuditIssue $issue): array => $issue->toArray(),
                $this->issues,
            ),
        ];
    }
}
