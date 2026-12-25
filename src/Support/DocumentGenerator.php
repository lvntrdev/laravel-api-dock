<?php

declare(strict_types=1);

namespace Lvntr\ApiDock\Support;

use Dedoc\Scramble\Generator;
use Dedoc\Scramble\Scramble;
use Lvntr\ApiDock\ApiDockServiceProvider;
use Lvntr\ApiDock\DocumentTransformers\ApiDockTransformer;
use Lvntr\ApiDock\Extensions\AiMetadataOperationExtension;
use Lvntr\ApiDock\Extensions\FeatureOperationExtension;

/**
 * Single entry point for producing the package's OpenAPI document.
 *
 * Every consumer — the spec route, the console commands, the exporters — goes
 * through here so the document-level post-processing in `ApiDockTransformer`
 * is applied exactly once and identically everywhere.
 */
final readonly class DocumentGenerator
{
    public function __construct(
        private Generator $generator,
        private ApiDockTransformer $transformer,
    ) {}

    /**
     * @return array<string, mixed>
     */
    public function __invoke(?string $api = null): array
    {
        $apiName = ($api !== null && $api !== '')
            ? $api
            : ApiDockServiceProvider::scrambleApi();

        $config = Scramble::getGeneratorConfig($apiName);

        // Ensure API Dock's operation extensions run even when a named Scramble API
        // was registered after `Application::booted` (for example in a test).
        $existing = $config->operationTransformers->all();
        $missing = array_values(array_filter(
            [
                AiMetadataOperationExtension::class,
                FeatureOperationExtension::class,
            ],
            static fn (string $extension): bool => ! in_array($extension, $existing, true),
        ));

        if ($missing !== []) {
            $config->withOperationTransformers($missing);
        }

        $document = ($this->generator)($config);

        return $this->transformer->handle($document);
    }
}
