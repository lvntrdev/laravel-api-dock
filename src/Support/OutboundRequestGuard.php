<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Support;

use Closure;
use GuzzleHttp\Psr7\FnStream;
use GuzzleHttp\Psr7\Utils as Psr7Utils;
use Illuminate\Http\Client\Factory as HttpFactory;
use Psr\Http\Message\StreamInterface;
use RuntimeException;
use Throwable;

/**
 * The single boundary every try-it request crosses before it leaves the server.
 *
 * Nothing in this package performs an outbound HTTP call outside this class. The
 * checks are deliberately ordered so that the *fully substituted* URL — never a
 * server template — is what gets validated, and so that the address the request
 * actually connects to is the same address that passed the checks.
 */
final class OutboundRequestGuard
{
    /**
     * The only verbs this boundary will ever emit, whatever the operator configures.
     *
     * @var list<string>
     */
    public const SUPPORTED_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

    /**
     * Hop-by-hop headers plus anything carrying the host application's identity.
     * Stripped in BOTH directions so the panel can neither forge them on the way
     * out nor observe them on the way back.
     *
     * @var list<string>
     */
    private const FORBIDDEN_HEADERS = [
        'host',
        'connection',
        'keep-alive',
        'te',
        'trailer',
        'trailers',
        'transfer-encoding',
        'upgrade',
        'content-length',
        'expect',
        'cookie',
        'set-cookie',
        'set-cookie2',
        'forwarded',
        'x-forwarded-for',
        'x-forwarded-host',
        'x-forwarded-proto',
        'x-forwarded-port',
        'x-real-ip',
        'x-csrf-token',
        'x-xsrf-token',
    ];

    /** @var list<string> */
    private const FORBIDDEN_HEADER_PREFIXES = ['proxy-', 'sec-'];

    /**
     * Hosts that name an internal service by convention rather than by address.
     *
     * @var list<string>
     */
    private const DENIED_HOSTS = [
        'localhost',
        'localhost.localdomain',
        'metadata',
        'metadata.goog',
        'metadata.google.internal',
        'instance-data',
        'instance-data.ec2.internal',
    ];

    /** @var list<string> */
    private const DENIED_HOST_SUFFIXES = [
        '.localhost',
        '.local',
        '.localdomain',
        '.internal',
        '.home.arpa',
        '.in-addr.arpa',
        '.ip6.arpa',
    ];

    /**
     * Address ranges that must never be reachable through the proxy. Loopback,
     * link-local (which contains 169.254.169.254), every private range, the
     * unspecified address, multicast and the reserved/broadcast block.
     *
     * @var list<string>
     */
    private const DENIED_IPV4_RANGES = [
        '0.0.0.0/8',
        '10.0.0.0/8',
        '100.64.0.0/10',
        '127.0.0.0/8',
        '169.254.0.0/16',
        '172.16.0.0/12',
        '192.0.0.0/24',
        '192.0.2.0/24',
        '192.88.99.0/24',
        '192.168.0.0/16',
        '198.18.0.0/15',
        '198.51.100.0/24',
        '203.0.113.0/24',
        '224.0.0.0/4',
        '240.0.0.0/4',
    ];

    /**
     * fc00::/7 covers unique-local addressing, and with it the AWS IPv6 metadata
     * endpoint fd00:ec2::254.
     *
     * @var list<string>
     */
    private const DENIED_IPV6_RANGES = [
        '::/128',
        '::1/128',
        '100::/64',
        '2001::/32',
        '2001:db8::/32',
        'fc00::/7',
        'fe80::/10',
        'ff00::/8',
    ];

    /** Characters that would let a server variable rewrite the authority of the URL. */
    private const UNSAFE_VARIABLE_PATTERN = '/[\/\\\\@:?#\[\]\s\x00-\x1F\x7F]/';

    /** @var (Closure(string): list<string>)|null */
    private readonly ?Closure $resolver;

    /**
     * @param  (Closure(string): list<string>)|null  $resolver  Injected so address-class
     *                                                          checks stay testable; production resolves through DNS.
     */
    public function __construct(
        private readonly HttpFactory $http,
        ?Closure $resolver = null,
    ) {
        $this->resolver = $resolver;
    }

    /**
     * Replace `{variable}` placeholders in an OpenAPI server template.
     *
     * Substitution happens here — inside the boundary — because a variable filled
     * with `evil.com/` or `x@attacker` rewrites the authority outright. Matching an
     * allowlist against the *template* would therefore pass while the real request
     * left for somewhere else entirely.
     *
     * The enum/default metadata is spec-conformance, not a trust boundary: the
     * allowlist and address-class checks in {@see inspect()} are what actually
     * constrain where the request may go.
     *
     * @param  array<string, mixed>  $values
     * @param  array<string, mixed>  $specifications  Per-variable `enum`/`default` from the OpenAPI server object.
     */
    public function substituteServerTemplate(string $template, array $values = [], array $specifications = []): string
    {
        $template = trim($template);

        if ($template === '') {
            self::deny('No server template was supplied.');
        }

        preg_match_all('/\{([A-Za-z0-9_.\-]+)\}/', $template, $matches);

        $replacements = [];

        foreach (array_unique($matches[1]) as $name) {
            $specification = $specifications[$name] ?? null;
            $specification = is_array($specification) ? $specification : [];

            $value = $values[$name] ?? null;

            if ($value === null || $value === '') {
                $value = $specification['default'] ?? null;
            }

            if (! is_string($value) && ! is_int($value)) {
                self::deny(sprintf('Server variable [%s] has no supplied value and no default.', $name));
            }

            $value = (string) $value;

            if ($value === '') {
                self::deny(sprintf('Server variable [%s] has no supplied value and no default.', $name));
            }

            $enum = $specification['enum'] ?? null;

            if (is_array($enum) && $enum !== []) {
                $allowed = array_map(static fn (mixed $case): string => is_scalar($case) ? (string) $case : '', $enum);

                if (! in_array($value, $allowed, true)) {
                    self::deny(sprintf('Server variable [%s] is not one of the values declared by the specification.', $name));
                }
            }

            self::assertVariableValueIsInert($name, $value);

            $replacements['{'.$name.'}'] = rawurlencode($value);
        }

        $url = strtr($template, $replacements);

        if (preg_match('/\{[^}]*\}/', $url) === 1) {
            self::deny('The server template still contains an unsubstituted placeholder.');
        }

        return $url;
    }

    /**
     * Validate a fully substituted absolute URL and resolve it exactly once.
     *
     * @return array{url: string, scheme: string, host: string, port: int, addresses: list<string>, is_ip_literal: bool}
     */
    public function inspect(string $url): array
    {
        $url = trim($url);

        if ($url === '') {
            self::deny('No target URL was supplied.');
        }

        if (preg_match('/[\x00-\x20\x7F\\\\{}]/', $url) === 1) {
            self::deny('The target URL contains characters that are not allowed.');
        }

        $parts = parse_url($url);

        if (! is_array($parts)) {
            self::deny('The target URL could not be parsed.');
        }

        $scheme = isset($parts['scheme']) ? strtolower((string) $parts['scheme']) : '';

        if ($scheme !== 'http' && $scheme !== 'https') {
            self::deny('Only the http and https schemes may be proxied.');
        }

        if (isset($parts['user']) || isset($parts['pass'])) {
            self::deny('The target URL may not carry credentials in its authority.');
        }

        $host = isset($parts['host']) ? strtolower(rtrim((string) $parts['host'], '.')) : '';

        if ($host === '') {
            self::deny('The target URL has no host.');
        }

        $isIpLiteral = false;

        if (str_starts_with($host, '[') && str_ends_with($host, ']')) {
            $host = substr($host, 1, -1);

            if (filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) === false) {
                self::deny('The target URL has an invalid IPv6 literal host.');
            }

            $isIpLiteral = true;
        } elseif (filter_var($host, FILTER_VALIDATE_IP) !== false) {
            $isIpLiteral = true;
        } elseif (preg_match('/^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*$/', $host) !== 1) {
            self::deny('The target host is not a well-formed hostname.');
        }

        // The app's OWN host is not an outbound target in any meaningful sense:
        // whoever opened the docs already reaches it, and the documented API lives
        // on it. Making an operator allowlist their own site to try their own
        // endpoints was ceremony that protected nobody, so this is implicit and
        // not configurable away.
        $self = self::matchSelfHost($host);
        $isSelf = $self['kind'] !== null;

        if (! $isSelf) {
            self::assertHostIsNotInternal($host);
            $this->assertHostIsAllowlisted($host);
        }

        $hasExplicitPort = isset($parts['port']);
        $port = $hasExplicitPort ? (int) $parts['port'] : ($scheme === 'https' ? 443 : 80);

        if (! self::isValidPort($port)) {
            self::deny('The target URL has an invalid port.');
        }

        // The host allowlist alone is not enough: an allowlisted host usually
        // co-locates internal services, so an unconstrained port turns one
        // allowed name into a port scanner (`https://api.example.com:6379/`).
        $allowedPorts = self::allowedPorts();

        // On a self host the port check is the last boundary standing — the
        // allowlist is bypassed there already, and so is the address-class gate
        // for an exact match — so it is narrowed to the port this application
        // was configured to answer on, never dropped. Without it a stack from
        // `http://localhost:8000` could not reach its own documented API unless
        // the operator put 8000 in `allowed_ports`, which would have opened that
        // port on every allowlisted FOREIGN host as well. The port comes from
        // the entry that matched (`app.url`/`self_hosts`), so it applies to that
        // host alone and a foreign target still meets the unchanged list.
        if ($isSelf && $self['ports'] !== []) {
            $allowedPorts = array_merge($allowedPorts, $self['ports']);
        }

        if (! in_array($port, $allowedPorts, true)) {
            self::deny('The target port is not allowed.');
        }

        $path = isset($parts['path']) ? (string) $parts['path'] : '';

        if ($path === '') {
            $path = '/';
        }

        if (! str_starts_with($path, '/')) {
            self::deny('The target URL has a malformed path.');
        }

        $query = isset($parts['query']) ? (string) $parts['query'] : '';

        $addresses = $this->resolveHost($host);

        if ($addresses === []) {
            self::deny(sprintf('The host [%s] could not be resolved.', $host));
        }

        // A self host skips the address-class gate on purpose. A local or
        // intranet deployment answers on 127.0.0.1 or a private range, and
        // refusing to reach the very server that served this page would make
        // try-it useless exactly where it is used most.
        //
        // A NAMED self host (`app.url`, a `self_hosts` entry) is that server, so
        // it keeps the unconditional skip. A subdomain of one only inherits the
        // exemption where it inherits the addresses: `tenant.example.com` on the
        // app's own address is the app under another label, while the same name
        // pointed at 10.0.0.5 is an internal service that borrowed a suffix, and
        // an operator naming one apex would otherwise have exempted every
        // private address anyone can publish a subdomain record for. The
        // allowlist and internal-host skips are unchanged for both kinds; only
        // this gate distinguishes them, and the extra resolution happens once,
        // for a descendant only.
        $exemptFromAddressGate = $self['kind'] === 'exact'
            || ($self['kind'] === 'descendant' && $this->addressesBelongToSelfEntry($self['entries'], $addresses));

        foreach ($addresses as $address) {
            if (! $exemptFromAddressGate && self::isDeniedAddress($address)) {
                // Names the host only: the resolved address is what the caller
                // was probing for, and a denial that quotes it back answers the
                // question the boundary just refused to answer.
                self::deny(sprintf('The host [%s] resolves to an address that may not be reached from this server.', $host));
            }
        }

        $authority = ($isIpLiteral && str_contains($host, ':')) ? '['.$host.']' : $host;

        // Rebuilt from the validated parts, so cURL cannot parse a different
        // authority out of the original string than the one that was checked.
        $target = $scheme.'://'.$authority
            .($hasExplicitPort ? ':'.$port : '')
            .$path
            .($query !== '' ? '?'.$query : '');

        return [
            'url' => $target,
            'scheme' => $scheme,
            'host' => $host,
            'port' => $port,
            'addresses' => $addresses,
            'is_ip_literal' => $isIpLiteral,
        ];
    }

    /**
     * Perform the outbound request against the address that passed {@see inspect()}.
     *
     * @param  array<string, string>  $headers
     * @return array{status: int, headers: array<string, list<string>>, body: string, binary: bool, truncated: bool, url: string, host: string}
     */
    public function send(
        string $method,
        string $url,
        array $headers = [],
        ?string $body = null,
        ?string $contentType = null,
    ): array {
        $method = strtoupper(trim($method));

        if (! in_array($method, self::SUPPORTED_METHODS, true)) {
            self::deny('The requested HTTP method is not supported by the try-it proxy.');
        }

        if (! extension_loaded('curl')) {
            // Without cURL the resolved address cannot be pinned, which reopens the
            // DNS-rebind window between the check and the connection. Fail closed.
            self::deny('The try-it proxy requires the cURL extension so the checked address can be pinned.');
        }

        $target = $this->inspect($url);
        $maxBytes = self::positiveIntConfig('api-dock.try_it.max_response_bytes', 262144);

        // No `protocols` option: Guzzle 7 has no such top-level key and drops it
        // silently, so it was never the guarantee it looked like. The scheme is
        // constrained in `inspect()` and redirects are off, so nothing can hand the
        // handler a second scheme to follow.
        $proxy = self::proxyOption();

        $options = [
            'http_errors' => false,
            // An EMPTY string is a final "no proxy" to Guzzle: it neither consults
            // HTTP(S)_PROXY nor lets libcurl read them (Guzzle sets CURLOPT_PROXY
            // itself, to exactly this value). Omitting the option would leave the pin
            // below negotiable. CURLOPT_PROXY is NOT passed in the `curl` array as
            // well — Guzzle 8 refuses it there as a conflict with its own handling.
            'proxy' => $proxy,
        ];

        if (! $target['is_ip_literal']) {
            // Pin the exact addresses that were validated. The Host header (and with
            // it SNI/certificate verification) still carries the original hostname.
            $options['curl'][CURLOPT_RESOLVE] = [sprintf(
                '%s:%d:%s',
                $target['host'],
                $target['port'],
                implode(',', array_map(
                    static fn (string $address): string => str_contains($address, ':') ? '['.$address.']' : $address,
                    $target['addresses'],
                )),
            )];
        }

        $written = 0;
        $sink = self::boundedSink($maxBytes, $written);

        if ($sink instanceof StreamInterface) {
            $options['sink'] = $sink;
        }

        $filteredHeaders = self::filterRequestHeaders($headers);
        $sendsBody = $body !== null && $body !== '' && $method !== 'GET' && $method !== 'HEAD';

        if ($sendsBody) {
            foreach ($filteredHeaders as $headerName => $headerValue) {
                if (strcasecmp($headerName, 'Content-Type') === 0) {
                    $contentType ??= $headerValue;
                    unset($filteredHeaders[$headerName]);
                }
            }
        }

        $request = $this->http
            ->connectTimeout(self::positiveIntConfig('api-dock.try_it.connect_timeout', 5))
            ->timeout(self::positiveIntConfig('api-dock.try_it.timeout', 10))
            ->withoutRedirecting()
            ->withHeaders($filteredHeaders)
            ->withOptions($options);

        if ($sendsBody) {
            $request = $request->withBody($body, $contentType ?? 'application/json');
        }

        try {
            $response = $request->send($method, $target['url']);
        } catch (Throwable $exception) {
            // Deliberately not chained and not re-using the original message: an
            // upstream exception can quote the request it was building. Only the
            // exception class is surfaced, never a header or a credential.
            self::deny(sprintf(
                'The outbound request to [%s] failed (%s).',
                $target['host'],
                class_basename($exception),
            ));
        }

        $stream = $response->toPsrResponse()->getBody();

        if ($stream->isSeekable()) {
            $stream->rewind();
        }

        $read = '';

        while (! $stream->eof() && strlen($read) <= $maxBytes) {
            $chunk = $stream->read(8192);

            if ($chunk === '') {
                break;
            }

            $read .= $chunk;
        }

        $truncated = strlen($read) > $maxBytes || $written > $maxBytes;

        if (strlen($read) > $maxBytes) {
            $read = substr($read, 0, $maxBytes);
        }

        // The caller hands this body to a JsonResponse, and `json_encode` refuses
        // malformed UTF-8. Two ordinary responses would otherwise leave the proxy
        // as an unhandled 500: any binary payload, and a perfectly valid text body
        // whose last codepoint the byte cap above severed mid-sequence.
        $read = self::trimPartialUtf8($read);
        $binary = ! mb_check_encoding($read, 'UTF-8');

        if ($binary) {
            $read = '[binary response body: '.strlen($read).' bytes, not shown]';
        }

        /** @var array<string, list<string>> $responseHeaders */
        $responseHeaders = $response->headers();

        return [
            'status' => $response->status(),
            'headers' => self::filterResponseHeaders($responseHeaders),
            'body' => $read,
            'binary' => $binary,
            'truncated' => $truncated,
            'url' => $target['url'],
            'host' => $target['host'],
        ];
    }

    /**
     * @param  array<string, string>  $headers
     * @return array<string, string>
     */
    public static function filterRequestHeaders(array $headers): array
    {
        $filtered = [];

        foreach ($headers as $name => $value) {
            $name = trim((string) $name);

            if (! self::isForwardableHeader($name)) {
                continue;
            }

            if (preg_match('/[\r\n\x00]/', $value) === 1) {
                continue;
            }

            $filtered[$name] = trim($value);
        }

        return $filtered;
    }

    /**
     * @param  array<string, list<string>>  $headers
     * @return array<string, list<string>>
     */
    public static function filterResponseHeaders(array $headers): array
    {
        $filtered = [];

        foreach ($headers as $name => $values) {
            if (! self::isForwardableHeader((string) $name)) {
                continue;
            }

            $sanitised = [];

            foreach ($values as $value) {
                $rawValue = (string) $value;

                if (! mb_check_encoding($rawValue, 'UTF-8')) {
                    $converted = (string) @mb_convert_encoding($rawValue, 'UTF-8', 'ISO-8859-1');
                    $rawValue = $converted !== '' && mb_check_encoding($converted, 'UTF-8')
                        ? $converted
                        : '[non-UTF-8 header value]';
                }

                $sanitised[] = $rawValue;
            }

            $filtered[(string) $name] = $sanitised;
        }

        return $filtered;
    }

    /**
     * True when a header may cross the proxy in either direction.
     */
    public static function isForwardableHeader(string $name): bool
    {
        if (preg_match('/^[A-Za-z0-9!#$%&\'*+.^_`|~-]+$/', $name) !== 1) {
            return false;
        }

        $normalised = strtolower($name);

        if (in_array($normalised, self::FORBIDDEN_HEADERS, true)) {
            return false;
        }

        foreach (self::FORBIDDEN_HEADER_PREFIXES as $prefix) {
            if (str_starts_with($normalised, $prefix)) {
                return false;
            }
        }

        return true;
    }

    /**
     * Reject a value that could break out of the placeholder it fills, including
     * one that only becomes dangerous after percent-decoding (`%2F` is a `/`).
     */
    private static function assertVariableValueIsInert(string $name, string $value): void
    {
        $decoded = $value;

        for ($pass = 0; $pass < 5; $pass++) {
            if (preg_match(self::UNSAFE_VARIABLE_PATTERN, $decoded) === 1) {
                self::deny(sprintf('Server variable [%s] contains characters that are not allowed.', $name));
            }

            $next = rawurldecode($decoded);

            if ($next === $decoded) {
                return;
            }

            $decoded = $next;
        }

        self::deny(sprintf('Server variable [%s] is encoded too deeply to be validated.', $name));
    }

    /**
     * Match the target against the names of this very application, and collect
     * the ports those matching names were declared on.
     *
     * The match runs in ONE direction only: the target may BE a self host or a
     * subdomain of one, never its parent. The reverse form once counted
     * `example.com` as self merely because `docs.example.com` was — one
     * documented subdomain would have exempted the entire apex, siblings
     * included.
     *
     * What counts as self comes from {@see selfHosts()} — server config, never
     * the request. A port travels with the entry that declared it and is
     * returned only for a host that entry matched, so one self host never lends
     * its port to another.
     *
     * The KIND of match is what {@see inspect()} weighs at the address gate: an
     * `exact` match IS this application, while a `descendant` only carries its
     * name. `entries` therefore names the parents a descendant hung off, so the
     * exemption can be measured against their addresses instead of granted on
     * the strength of the suffix alone. An exact match anywhere in the list wins
     * over a descendant one; the ports of every matching entry still merge.
     *
     * @return array{kind: 'exact'|'descendant'|null, entries: list<string>, ports: list<int>}
     */
    private static function matchSelfHost(string $host): array
    {
        $kind = null;
        $entries = [];
        $ports = [];

        foreach (self::selfHosts() as $self) {
            if ($host === $self['host']) {
                $kind = 'exact';
            } elseif (str_ends_with($host, '.'.$self['host'])) {
                $kind ??= 'descendant';
                $entries[] = $self['host'];
            } else {
                continue;
            }

            if ($self['port'] !== null) {
                $ports[] = $self['port'];
            }
        }

        return [
            'kind' => $kind,
            'entries' => array_values(array_unique($entries)),
            'ports' => array_values(array_unique($ports)),
        ];
    }

    /**
     * True when every address the target resolved to also belongs to one of the
     * self entries it hangs off.
     *
     * This is what keeps the private-address exemption attached to THIS
     * application rather than to a name pattern. `tenant.example.com` is only
     * the app answering under another label while it answers at the app's own
     * addresses; pointed at 10.0.0.5 it is a foreign host that happens to be
     * spelled like a subdomain, and the address gate must still see it.
     *
     * An entry that resolves to nothing grants nothing: an unresolvable parent
     * would otherwise make every descendant of it exempt by vacuous truth.
     *
     * @param  list<string>  $entries
     * @param  list<string>  $addresses
     */
    private function addressesBelongToSelfEntry(array $entries, array $addresses): bool
    {
        foreach ($entries as $entry) {
            $entryAddresses = $this->resolveHost($entry);

            if ($entryAddresses !== [] && array_diff($addresses, $entryAddresses) === []) {
                return true;
            }
        }

        return false;
    }

    /**
     * The names that count as this application, from SERVER-SIDE config only.
     *
     * Two sources: the host of `app.url`, and the operator-declared
     * `api-dock.try_it.self_hosts`. The host of the request being served is
     * deliberately NOT one. It is read from the client-controlled `Host` header,
     * and a package cannot assume the consuming app enabled `TrustHosts`, so a
     * forged header would have named any host as self — and a self host skips
     * the allowlist, the internal-host list AND the post-DNS address gate, which
     * put cloud metadata one header away.
     *
     * A malformed entry is skipped silently rather than denied: this is operator
     * configuration, not user input, and one typo must not take try-it down.
     *
     * Each name carries the port it was declared on, or null when it named none.
     * That port is the one thing {@see inspect()} widens for a self host, so it
     * is read from this same server-side config and never from the request.
     *
     * @return list<array{host: string, port: int|null}>
     */
    private static function selfHosts(): array
    {
        $hosts = [];

        /** @var mixed $appUrl */
        $appUrl = config('app.url');

        if (is_string($appUrl) && $appUrl !== '') {
            $parsed = parse_url($appUrl);
            $parsed = is_array($parsed) ? $parsed : [];
            $host = isset($parsed['host']) ? strtolower(rtrim((string) $parsed['host'], '.')) : '';

            if ($host !== '') {
                // Only an EXPLICIT port counts. Inferring 80/443 from the scheme
                // would hand back the two ports an operator who narrowed
                // `allowed_ports` had just removed.
                $hosts[] = [
                    'host' => $host,
                    'port' => isset($parsed['port']) ? self::normalisedPort((int) $parsed['port']) : null,
                ];
            }
        }

        /** @var mixed $configured */
        $configured = config('api-dock.try_it.self_hosts', []);
        $entries = is_array($configured) ? $configured : [];

        foreach ($entries as $entry) {
            if (! is_string($entry)) {
                continue;
            }

            $entry = strtolower(trim(rtrim(trim($entry), '.')));
            $port = null;

            // `host:port` is the only decoration this list accepts, and the port
            // is split off BEFORE every check below rather than after, so what
            // those checks see is the bare hostname they were written against.
            // The pattern refuses a second colon on purpose: an address literal
            // (`[::1]:8000`, `::1`) or a full URL therefore never matches it,
            // reaches the checks intact, and is rejected there as it always was.
            if (preg_match('/^(?<host>[^:]+):(?<port>\d{1,5})$/', $entry, $matches) === 1) {
                $port = self::normalisedPort((int) $matches['port']);

                // An out-of-range port is not read as "no port": that would
                // promote the host of a typo'd entry to a self host, which is a
                // trust decision, and the entry is skipped entirely today.
                if ($port === null) {
                    continue;
                }

                $entry = $matches['host'];
            }

            // Same hostname shape {@see inspect()} demands of a target, plus the
            // IP check {@see inspect()} performs BEFORE that pattern — on its own
            // the pattern accepts a dotted quad (`169.254.169.254` is all
            // label-legal characters). An entry here bypasses the allowlist, the
            // internal-host list and the address-class gate at once, so a literal
            // address must not be spellable into it; a name, resolved and
            // re-resolved, is the only thing this exemption may name.
            if (filter_var($entry, FILTER_VALIDATE_IP) !== false) {
                continue;
            }

            if (preg_match('/^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*$/', $entry) !== 1) {
                continue;
            }

            // `FILTER_VALIDATE_IP` only knows the canonical dotted quad, but a
            // resolver does not: `127.1`, `2130706433` and `0x7f000001` all fail
            // that check, pass the pattern above, and resolve to loopback. The
            // last label of a real name starts with a letter and none of those
            // forms can, so this is what makes the IP rule above hold for the
            // spellings an operator could otherwise smuggle loopback in with.
            $labels = explode('.', $entry);

            if (preg_match('/^[a-z]/', (string) end($labels)) !== 1) {
                continue;
            }

            $hosts[] = ['host' => $entry, 'port' => $port];
        }

        $unique = [];

        foreach ($hosts as $self) {
            $unique[$self['host'].':'.($self['port'] ?? '')] = $self;
        }

        return array_values($unique);
    }

    /**
     * A port number, or null when the value is not one a target could carry.
     */
    private static function normalisedPort(int $port): ?int
    {
        return ($port >= 1 && $port <= 65535) ? $port : null;
    }

    private static function assertHostIsNotInternal(string $host): void
    {
        if (in_array($host, self::DENIED_HOSTS, true)) {
            self::deny(sprintf('The host [%s] names an internal service and may not be reached.', $host));
        }

        foreach (self::DENIED_HOST_SUFFIXES as $suffix) {
            if (str_ends_with($host, $suffix)) {
                self::deny(sprintf('The host [%s] names an internal service and may not be reached.', $host));
            }
        }
    }

    /**
     * An empty allowlist denies everything. "Empty means allow all" would turn this
     * package into a general purpose SSRF tool for anyone who can reach the docs.
     */
    /**
     * Ports the proxy may reach. Configurable, but never empty: an empty or
     * malformed setting falls back to the two web ports rather than opening
     * everything, so a typo cannot silently widen the boundary.
     *
     * @return list<int>
     */
    private static function allowedPorts(): array
    {
        /** @var mixed $configured */
        $configured = config('api-dock.try_it.allowed_ports', [80, 443]);
        $ports = [];

        foreach (is_array($configured) ? $configured : [] as $port) {
            if ((is_int($port) || (is_string($port) && ctype_digit($port))) && (int) $port >= 1 && (int) $port <= 65535) {
                $ports[] = (int) $port;
            }
        }

        return $ports === [] ? [80, 443] : array_values(array_unique($ports));
    }

    private function assertHostIsAllowlisted(string $host): void
    {
        /** @var mixed $configured */
        $configured = config('api-dock.try_it.allowed_hosts', []);
        $entries = is_array($configured) ? $configured : [];

        foreach ($entries as $entry) {
            if (! is_string($entry)) {
                continue;
            }

            $entry = strtolower(trim(rtrim(trim($entry), '.')));

            if ($entry === '' || $entry === '.') {
                continue;
            }

            if (str_starts_with($entry, '.')) {
                // The leading-dot form covers the apex AND its subdomains, the way a
                // cookie domain does: an operator who writes `.example.com` means that
                // site, and making them list the apex on a second line bought no safety
                // — it only produced allowlists with the obvious entry missing.
                // A bare `example.com` entry stays an exact match, so no existing
                // config widens, and `evil-example.com` still matches neither form.
                if ($host === substr($entry, 1) || str_ends_with($host, $entry)) {
                    return;
                }

                continue;
            }

            if ($host === $entry) {
                return;
            }
        }

        self::deny(sprintf('The host [%s] is not in the try-it allowlist.', $host));
    }

    /**
     * @return list<string>
     */
    private function resolveHost(string $host): array
    {
        if ($this->resolver !== null) {
            return array_values(array_unique(($this->resolver)($host)));
        }

        if (filter_var($host, FILTER_VALIDATE_IP) !== false) {
            return [$host];
        }

        $addresses = [];

        // The OPERATING SYSTEM resolver comes first, and `dns_get_record()` is only
        // the fallback — never the other way round. `dns_get_record()` speaks to the
        // nameservers in resolv.conf directly, so it sees neither /etc/hosts nor a
        // split-horizon resolver (macOS /etc/resolver, a container's embedded DNS, a
        // corporate VPN). Against a name only the OS can answer for — a `.test`
        // development host, a service name inside Docker — it does not fail fast: it
        // retries every configured nameserver until PHP's own resolver timeout, which
        // outlasts max_execution_time. The worker was killed mid-request and the panel
        // saw a bare 502 from the web server, with nothing in any application log.
        //
        // `gethostbynamel()` is also the resolver cURL itself uses, so the address
        // pinned into CURLOPT_RESOLVE is the one the request would have reached
        // anyway. It answers IPv4 only, which is why the AAAA path below still exists.
        $resolved = @gethostbynamel($host);

        if (is_array($resolved)) {
            foreach ($resolved as $address) {
                $addresses[] = $address;
            }
        }

        if ($addresses === []) {
            $records = @dns_get_record($host, DNS_A | DNS_AAAA);

            if (is_array($records)) {
                foreach ($records as $record) {
                    foreach (['ip', 'ipv6'] as $key) {
                        if (isset($record[$key]) && is_string($record[$key])) {
                            $addresses[] = $record[$key];
                        }
                    }
                }
            }
        }

        return array_values(array_unique($addresses));
    }

    private static function isDeniedAddress(string $address): bool
    {
        $binary = @inet_pton($address);

        if (! is_string($binary)) {
            return true;
        }

        if (strlen($binary) === 16) {
            $embedded = self::embeddedIpv4($binary);

            if ($embedded !== null) {
                return self::isDeniedRange($embedded, self::DENIED_IPV4_RANGES);
            }

            return self::isDeniedRange($binary, self::DENIED_IPV6_RANGES);
        }

        return self::isDeniedRange($binary, self::DENIED_IPV4_RANGES);
    }

    /**
     * Unwrap the IPv4 address hidden inside a v4-mapped, v4-compatible, NAT64 or
     * 6to4 address so `::ffff:127.0.0.1` cannot slip past the IPv4 ranges.
     */
    private static function embeddedIpv4(string $binary): ?string
    {
        $zeroes = str_repeat("\x00", 10);

        if (str_starts_with($binary, $zeroes."\xFF\xFF")) {
            return substr($binary, 12, 4);
        }

        if (str_starts_with($binary, str_repeat("\x00", 12))) {
            return substr($binary, 12, 4);
        }

        if (str_starts_with($binary, "\x00\x64\xFF\x9B".str_repeat("\x00", 8))) {
            return substr($binary, 12, 4);
        }

        if (str_starts_with($binary, "\x20\x02")) {
            return substr($binary, 2, 4);
        }

        return null;
    }

    /**
     * @param  list<string>  $ranges
     */
    private static function isDeniedRange(string $binary, array $ranges): bool
    {
        foreach ($ranges as $range) {
            [$network, $prefix] = explode('/', $range, 2);
            $networkBinary = inet_pton($network);

            if (! is_string($networkBinary) || strlen($networkBinary) !== strlen($binary)) {
                continue;
            }

            $bits = (int) $prefix;
            $wholeBytes = intdiv($bits, 8);
            $remainingBits = $bits % 8;

            if ($wholeBytes > 0 && substr($binary, 0, $wholeBytes) !== substr($networkBinary, 0, $wholeBytes)) {
                continue;
            }

            if ($remainingBits === 0) {
                return true;
            }

            $mask = chr((0xFF << (8 - $remainingBits)) & 0xFF);

            if (($binary[$wholeBytes] & $mask) === ($networkBinary[$wholeBytes] & $mask)) {
                return true;
            }
        }

        return false;
    }

    /**
     * Drops an incomplete trailing UTF-8 sequence left behind by the byte cap.
     *
     * Only a severed tail is trimmed: as soon as the last byte is ASCII the body
     * is invalid somewhere else, which means it was never text to begin with.
     */
    private static function trimPartialUtf8(string $body): string
    {
        for ($i = 0; $i < 3 && $body !== '' && ! mb_check_encoding($body, 'UTF-8'); $i++) {
            if ((ord(substr($body, -1)) & 0x80) === 0) {
                break;
            }

            $body = substr($body, 0, -1);
        }

        return $body;
    }

    /**
     * A sink that stops writing once the cap is reached, so an oversized upstream
     * body is never buffered in full — not into memory and not onto disk.
     */
    private static function boundedSink(int $maxBytes, int &$written): ?StreamInterface
    {
        if (! class_exists(FnStream::class) || ! class_exists(Psr7Utils::class)) {
            return null;
        }

        $handle = fopen('php://temp', 'w+');

        if ($handle === false) {
            return null;
        }

        $buffer = Psr7Utils::streamFor($handle);

        return FnStream::decorate($buffer, [
            'write' => static function (string $string) use ($buffer, $maxBytes, &$written): int {
                $length = strlen($string);
                $remaining = $maxBytes - $written;
                $written += $length;

                if ($remaining > 0) {
                    $buffer->write($remaining >= $length ? $string : substr($string, 0, $remaining));
                }

                // Report the full length so cURL keeps draining instead of erroring.
                return $length;
            },
        ]);
    }

    private static function positiveIntConfig(string $key, int $fallback): int
    {
        /** @var mixed $value */
        $value = config($key, $fallback);
        $value = is_numeric($value) ? (int) $value : $fallback;

        return $value > 0 ? $value : $fallback;
    }

    /**
     * The proxy this boundary uses: none, unless the operator names one.
     *
     * An ambient proxy is never inherited. The address the target resolves to is
     * pinned in {@see send()}, and a proxy would connect on this server's behalf
     * to whatever the name means to *it* — so a remotely resolving scheme
     * ('socks5h', 'socks4a', where the proxy performs the lookup) is refused
     * outright rather than allowed to reopen the window the pin closes.
     */
    private static function proxyOption(): string
    {
        /** @var mixed $configured */
        $configured = config('api-dock.try_it.proxy');

        if (! is_string($configured) || trim($configured) === '') {
            return '';
        }

        $configured = trim($configured);

        // Only a SOCKS proxy that resolves locally keeps the pin: cURL hands it the
        // address it resolved itself (the one CURLOPT_RESOLVE fixed), whereas an
        // HTTP proxy is given the hostname — in the request line or in a CONNECT —
        // and resolves it again on its own, exactly the lookup the pin exists to
        // prevent. 'socks5h'/'socks4a' delegate resolution the same way and are
        // refused with it. Scheme is mandatory: a bare 'host:port' is read by cURL
        // as http. Control characters and whitespace are refused too, since the
        // value is handed to cURL verbatim.
        if (preg_match('#^(?:socks5|socks4)://[^\s\x00-\x1f\x7f]+$#i', $configured) !== 1) {
            self::deny('The configured try-it proxy must be a socks5 or socks4 URL; an HTTP or remotely resolving proxy would undo the pinned address.');
        }

        return $configured;
    }

    /**
     * parse_url() documents its port as 0-65535, but that bound is only PHPDoc
     * in the static-analysis stubs. This is the SSRF guard: the range is enforced
     * here at runtime, against a plain int, so it never rests on that contract.
     */
    private static function isValidPort(int $port): bool
    {
        return $port >= 1 && $port <= 65535;
    }

    private static function deny(string $message): never
    {
        throw new RuntimeException($message);
    }
}
