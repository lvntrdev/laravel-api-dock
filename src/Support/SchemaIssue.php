<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Support;

final readonly class SchemaIssue
{
    public function __construct(
        public string $path,
        public string $code,
        public ?string $expected = null,
        public ?string $actual = null,
    ) {}

    public function describe(): string
    {
        $target = $this->path !== '' ? $this->path : 'root';

        return match ($this->code) {
            'type' => sprintf('%s: expected %s, got %s', $target, $this->expected ?? 'valid type', $this->actual ?? 'unknown'),
            'required' => sprintf('%s: required field is missing', $target),
            'enum' => sprintf('%s: expected one of %s, got %s', $target, $this->expected ?? 'enum', $this->actual ?? 'unknown'),
            'const' => sprintf('%s: expected %s, got %s', $target, $this->expected ?? 'const', $this->actual ?? 'unknown'),
            'minimum' => sprintf('%s: must be at least %s, got %s', $target, $this->expected ?? '0', $this->actual ?? 'unknown'),
            'maximum' => sprintf('%s: must be at most %s, got %s', $target, $this->expected ?? '0', $this->actual ?? 'unknown'),
            'exclusiveMinimum' => sprintf('%s: must be greater than %s, got %s', $target, $this->expected ?? '0', $this->actual ?? 'unknown'),
            'exclusiveMaximum' => sprintf('%s: must be less than %s, got %s', $target, $this->expected ?? '0', $this->actual ?? 'unknown'),
            'multipleOf' => sprintf('%s: must be a multiple of %s, got %s', $target, $this->expected ?? '1', $this->actual ?? 'unknown'),
            'minLength' => sprintf('%s: must be at least %s characters, got %s', $target, $this->expected ?? '0', $this->actual ?? '0'),
            'maxLength' => sprintf('%s: must be at most %s characters, got %s', $target, $this->expected ?? '0', $this->actual ?? '0'),
            'pattern' => sprintf('%s: does not match pattern %s', $target, $this->expected ?? ''),
            'format' => sprintf('%s: is not a valid %s', $target, $this->expected ?? 'format'),
            'minItems' => sprintf('%s: needs at least %s items, got %s', $target, $this->expected ?? '0', $this->actual ?? '0'),
            'maxItems' => sprintf('%s: allows at most %s items, got %s', $target, $this->expected ?? '0', $this->actual ?? '0'),
            'uniqueItems' => sprintf('%s: repeats an earlier item', $target),
            'additional' => sprintf('%s: property is not allowed by the schema', $target),
            'variant' => sprintf('%s: matches none of the allowed schema variants (got %s)', $target, $this->actual ?? 'unknown'),
            default => sprintf('%s: failed %s validation', $target, $this->code),
        };
    }

    /**
     * @return array{path: string, code: string, expected?: string, actual?: string}
     */
    public function toArray(): array
    {
        $payload = [
            'path' => $this->path,
            'code' => $this->code,
        ];

        if ($this->expected !== null) {
            $payload['expected'] = $this->expected;
        }

        if ($this->actual !== null) {
            $payload['actual'] = $this->actual;
        }

        return $payload;
    }
}
