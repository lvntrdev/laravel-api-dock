<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Http\Controllers;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Lvntr\ApiDock\ApiDockServiceProvider;
use Lvntr\ApiDock\Support\DocumentGenerator;
use Lvntr\ApiDock\Support\SpecCache;

final class SpecController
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

        return new JsonResponse(
            SpecCache::fromConfig($api)->readOrGenerateForRequest($documentGenerator, $request, $api),
        );
    }
}
