<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Support;

use JsonException;
use Lvntr\ApiDock\Export\SpecReader;
use RuntimeException;
use stdClass;

final readonly class OpenApiSnapshot
{
    private const JSON_FLAGS = JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE;

    private const MAX_EXACT_FLOAT_INT = 9007199254740991.0;

    public function __construct(private string $path)
    {
        if ($this->path === '') {
            throw new RuntimeException('The API Dock snapshot path cannot be empty.');
        }
    }

    public function path(): string
    {
        return $this->path;
    }

    public static function fromConfig(?string $api = null): self
    {
        $path = config('api-dock.snapshot.path');

        if (! is_string($path) || $path === '') {
            throw new RuntimeException('The api-dock.snapshot.path configuration value must be a non-empty string.');
        }

        return new self(SpecCache::qualifyPathForApi($path, $api));
    }

    /**
     * @return array<string, mixed>|null
     *
     * @throws RuntimeException
     */
    public function read(): ?array
    {
        if (! is_file($this->path)) {
            return null;
        }

        $contents = file_get_contents($this->path);

        if ($contents === false) {
            throw new RuntimeException(sprintf('Unable to read the API Dock snapshot at [%s].', $this->path));
        }

        try {
            return self::decodeJsonObject($contents, $this->path);
        } catch (JsonException $exception) {
            throw new RuntimeException(
                sprintf('The API Dock snapshot at [%s] contains invalid JSON: %s', $this->path, $exception->getMessage()),
                0,
                $exception,
            );
        }
    }

    /**
     * Decodes a JSON object into an associative PHP array while keeping nested
     * empty (`{}`) and list-shaped (`{"0": ...}`) JSON objects as `stdClass`
     * instances so re-encoding never corrupts an object into a JSON array.
     *
     * @return array<string, mixed>
     *
     * @throws JsonException
     * @throws RuntimeException
     */
    public static function decodeJsonObject(string $contents, ?string $sourcePath = null): array
    {
        $decoded = json_decode($contents, false, 512, JSON_THROW_ON_ERROR);

        if (! $decoded instanceof stdClass) {
            $message = $sourcePath !== null
                ? sprintf('The API Dock snapshot at [%s] must contain a JSON object.', $sourcePath)
                : 'Expected a root JSON object.';

            throw new RuntimeException($message);
        }

        $root = [];

        foreach (get_object_vars($decoded) as $key => $item) {
            $root[(string) $key] = self::preserveDecodedNode($item);
        }

        return $root;
    }

    private static function preserveDecodedNode(mixed $node): mixed
    {
        if ($node instanceof stdClass) {
            $vars = get_object_vars($node);

            if ($vars === []) {
                return new stdClass;
            }

            $mapped = [];

            foreach ($vars as $key => $item) {
                $mapped[(string) $key] = self::preserveDecodedNode($item);
            }

            // A list-shaped map (`{"0": ...}`) would re-encode as a JSON array.
            return SpecReader::jsonObject($mapped);
        }

        if (is_array($node)) {
            return array_map(static fn (mixed $item): mixed => self::preserveDecodedNode($item), $node);
        }

        if (
            is_float($node)
            && is_finite($node)
            && floor($node) === $node
            && abs($node) <= self::MAX_EXACT_FLOAT_INT
        ) {
            return (int) $node;
        }

        return $node;
    }

    /**
     * @param  array<string, mixed>  $document
     *
     * @throws JsonException
     */
    public function write(array $document): void
    {
        $directory = dirname($this->path);

        if (! is_dir($directory) && ! mkdir($directory, 0777, true) && ! is_dir($directory)) {
            throw new RuntimeException(sprintf('Unable to create the API Dock snapshot directory [%s].', $directory));
        }

        $bytes = $this->encode($document).PHP_EOL;

        if (file_put_contents($this->path, $bytes, LOCK_EX) === false) {
            throw new RuntimeException(sprintf('Unable to write the API Dock snapshot at [%s].', $this->path));
        }
    }

    /**
     * @param  array<string, mixed>  $document
     *
     * @throws JsonException
     */
    public function encode(array $document): string
    {
        $normalised = self::normalise($document);

        if ($normalised === []) {
            $normalised = new stdClass;
        }

        return json_encode($normalised, self::JSON_FLAGS | JSON_THROW_ON_ERROR);
    }

    /**
     * Recursively sort associative keys, preserve list order and empty `{}`
     * (`stdClass`) objects, and canonicalise exact whole-number floats (`1.0` -> `1`)
     * so in-memory documents match JSON-round-tripped snapshots.
     */
    public static function normalise(mixed $value): mixed
    {
        if ($value instanceof stdClass) {
            $vars = get_object_vars($value);

            if ($vars === []) {
                return new stdClass;
            }

            ksort($vars, SORT_STRING);

            foreach ($vars as $key => $item) {
                $vars[$key] = self::normalise($item);
            }

            return $vars;
        }

        if (
            is_float($value)
            && is_finite($value)
            && floor($value) === $value
            && abs($value) <= self::MAX_EXACT_FLOAT_INT
        ) {
            return (int) $value;
        }

        if (! is_array($value)) {
            return $value;
        }

        if (array_is_list($value)) {
            return array_map(static fn (mixed $item): mixed => self::normalise($item), $value);
        }

        ksort($value, SORT_STRING);

        foreach ($value as $key => $item) {
            $value[$key] = self::normalise($item);
        }

        return $value;
    }
}
