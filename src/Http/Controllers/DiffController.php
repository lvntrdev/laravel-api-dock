<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Http\Controllers;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Lvntr\ApiDock\ApiDockServiceProvider;
use Lvntr\ApiDock\Support\DocumentGenerator;
use Lvntr\ApiDock\Support\OpenApiSnapshot;
use Lvntr\ApiDock\Support\SpecCache;
use Lvntr\ApiDock\Support\SpecDiffer;
use Throwable;

final class DiffController
{
    public function __invoke(Request $request, DocumentGenerator $documentGenerator): JsonResponse
    {
        $rawApi = $request->query('api');

        if ($rawApi !== null && ! is_string($rawApi)) {
            return new JsonResponse(['message' => 'Unknown API surface.'], 422);
        }

        $api = ApiDockServiceProvider::resolveHttpApi($rawApi);

        if ($api === null) {
            return new JsonResponse(['message' => 'Unknown API surface.'], 422);
        }

        try {
            $snapshot = OpenApiSnapshot::fromConfig($api)->read();
        } catch (Throwable) {
            return new JsonResponse([
                'message' => 'The stored OpenAPI snapshot could not be read.',
            ], 422);
        }

        if ($snapshot === null) {
            return new JsonResponse([
                'has_snapshot' => false,
                'has_breaking' => false,
                'changes' => [],
            ]);
        }

        $current = SpecCache::fromConfig($api)->readOrGenerateForRequest($documentGenerator, $request, $api);
        $envOrigins = array_values(array_filter([
            rtrim($request->getSchemeAndHttpHost().$request->getBaseUrl(), '/'),
            SpecCache::configuredAppOrigin(),
        ], static fn (?string $item): bool => is_string($item) && $item !== ''));

        $alignedCurrent = SpecCache::alignRuntimeServersToSnapshot($snapshot, $current, $envOrigins);
        $result = (new SpecDiffer)->diff($snapshot, $alignedCurrent);

        return new JsonResponse([
            'has_snapshot' => true,
            ...$result->toArray(),
        ]);
    }
}
