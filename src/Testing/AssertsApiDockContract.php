<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Testing;

use Illuminate\Testing\TestResponse;
use Symfony\Component\HttpFoundation\Response;

/**
 * Pest / PHPUnit trait for verifying feature-test HTTP responses (and `2xx`
 * JSON request payloads) against the live OpenAPI specification.
 *
 * @phpstan-ignore trait.unused
 */
trait AssertsApiDockContract
{
    /**
     * @param  TestResponse<Response>  $response
     * @return TestResponse<Response>
     */
    public function assertMatchesApiDockContract(
        TestResponse $response,
        ?string $api = null,
        ?string $method = null,
        ?string $uri = null,
        bool $validateRequest = true,
    ): TestResponse {
        return ContractAssertion::assertMatches(
            response: $response,
            api: $api,
            method: $method,
            uri: $uri,
            validateRequest: $validateRequest,
        );
    }
}
