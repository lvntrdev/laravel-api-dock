<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Mcp;

/**
 * Intercepts direct `php://stdout` and `php://fd/1` writes executed inside
 * controllers or debug helpers (such as VarDumper / Herd's `dd()`) during an
 * in-process MCP tool call, while transparently delegating all other `php://`
 * streams (`php://temp`, `php://memory`, `php://input`, `php://output`,
 * `php://stderr`).
 */
final class PhpStdoutGuard
{
    /** @var resource|null */
    public $context = null;

    /** @var resource|null */
    private $delegate = null;

    private static bool $active = false;

    public static function enable(): void
    {
        if (self::$active || ! in_array('php', stream_get_wrappers(), true)) {
            return;
        }

        if (@stream_wrapper_unregister('php')) {
            if (@stream_wrapper_register('php', self::class)) {
                self::$active = true;
            } else {
                @stream_wrapper_restore('php');
            }
        }
    }

    public static function disable(): void
    {
        if (! self::$active) {
            return;
        }

        self::$active = false;
        @stream_wrapper_restore('php');
    }

    public function stream_open(string $path, string $mode, int $options, ?string &$openedPath): bool
    {
        if (self::targetsStdout($path)) {
            $this->delegate = null;
            $openedPath = $path;

            return true;
        }

        @stream_wrapper_restore('php');

        try {
            $reportErrors = ($options & STREAM_REPORT_ERRORS) !== 0;

            if (is_resource($this->context)) {
                $handle = $reportErrors
                    ? fopen($path, $mode, false, $this->context)
                    : @fopen($path, $mode, false, $this->context);
            } else {
                $handle = $reportErrors
                    ? fopen($path, $mode)
                    : @fopen($path, $mode);
            }
        } finally {
            if (self::$active) {
                @stream_wrapper_unregister('php');
                @stream_wrapper_register('php', self::class);
            }
        }

        if (! is_resource($handle)) {
            return false;
        }

        $this->delegate = $handle;
        $openedPath = $path;

        return true;
    }

    public function stream_write(string $data): int
    {
        if (! is_resource($this->delegate)) {
            return strlen($data);
        }

        $written = fwrite($this->delegate, $data);

        return $written === false ? 0 : $written;
    }

    public function stream_read(int $count): string|false
    {
        if (! is_resource($this->delegate)) {
            return '';
        }

        return fread($this->delegate, max(1, $count));
    }

    public function stream_eof(): bool
    {
        return ! is_resource($this->delegate) || feof($this->delegate);
    }

    public function stream_tell(): int
    {
        if (! is_resource($this->delegate)) {
            return 0;
        }

        $position = ftell($this->delegate);

        return $position === false ? 0 : $position;
    }

    public function stream_seek(int $offset, int $whence = SEEK_SET): bool
    {
        if (! is_resource($this->delegate)) {
            return false;
        }

        return fseek($this->delegate, $offset, $whence) === 0;
    }

    public function stream_flush(): bool
    {
        if (! is_resource($this->delegate)) {
            return true;
        }

        return fflush($this->delegate);
    }

    /**
     * @return array<int|string, int>|false
     */
    public function stream_stat(): array|false
    {
        if (! is_resource($this->delegate)) {
            return [];
        }

        return fstat($this->delegate);
    }

    public function stream_truncate(int $newSize): bool
    {
        if (! is_resource($this->delegate) || $newSize < 0) {
            return true;
        }

        return ftruncate($this->delegate, $newSize);
    }

    public function stream_set_option(int $option, int $arg1, ?int $arg2): bool
    {
        return false;
    }

    /**
     * @return resource|false
     */
    public function stream_cast(int $castAs)
    {
        return is_resource($this->delegate) ? $this->delegate : false;
    }

    public function stream_close(): void
    {
        if (is_resource($this->delegate)) {
            fclose($this->delegate);
        }

        $this->delegate = null;
    }

    private static function targetsStdout(string $path): bool
    {
        $lower = strtolower(trim($path));

        return $lower === 'php://stdout'
            || str_starts_with($lower, 'php://stdout?')
            || $lower === 'php://fd/1'
            || str_starts_with($lower, 'php://fd/1?')
            || str_contains($lower, 'resource=php://stdout')
            || str_contains($lower, 'resource=php://fd/1');
    }
}
