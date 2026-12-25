<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Support;

final readonly class AuditIssue
{
    public const SEVERITY_ERROR = 'error';

    public const SEVERITY_WARNING = 'warning';

    /**
     * @param  self::SEVERITY_ERROR|self::SEVERITY_WARNING  $severity
     */
    public function __construct(
        public string $severity,
        public string $path,
        public ?string $operation,
        public string $code,
        public string $message,
    ) {}

    /**
     * @return array{
     *     severity: self::SEVERITY_ERROR|self::SEVERITY_WARNING,
     *     path: string,
     *     operation: ?string,
     *     code: string,
     *     message: string
     * }
     */
    public function toArray(): array
    {
        return [
            'severity' => $this->severity,
            'path' => $this->path,
            'operation' => $this->operation,
            'code' => $this->code,
            'message' => $this->message,
        ];
    }
}
