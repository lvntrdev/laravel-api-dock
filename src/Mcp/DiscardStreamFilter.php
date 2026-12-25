<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Mcp;

use php_user_filter;

/**
 * Swallows direct `fwrite(STDOUT, ...)` writes executed inside controllers
 * during an in-process MCP tool call so non-protocol bytes cannot corrupt the
 * newline-delimited JSON-RPC stream.
 *
 * When `$discarding` is toggled back to `false` (including inside a fatal/OOM
 * shutdown handler where `stream_filter_remove()` may fail), buckets pass
 * straight through so the protocol error response is never swallowed.
 */
final class DiscardStreamFilter extends php_user_filter
{
    public const NAME = 'api-dock.mcp.discard';

    public static bool $discarding = false;

    private static bool $registered = false;

    public static function ensureRegistered(): bool
    {
        if (self::$registered) {
            return true;
        }

        if (in_array(self::NAME, stream_get_filters(), true)) {
            self::$registered = true;

            return true;
        }

        self::$registered = @stream_filter_register(self::NAME, self::class);

        return self::$registered;
    }

    /**
     * @param  resource  $in
     * @param  resource  $out
     * @param  int  $consumed
     */
    public function filter($in, $out, &$consumed, bool $closing): int
    {
        while ($bucket = stream_bucket_make_writeable($in)) {
            $consumed += (int) $bucket->datalen;

            if (! self::$discarding) {
                stream_bucket_append($out, $bucket);
            }
        }

        return PSFS_PASS_ON;
    }
}
