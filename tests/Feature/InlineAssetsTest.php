<?php

declare(strict_types=1);

use Illuminate\Support\Facades\File;
use Illuminate\Support\ServiceProvider;
use Illuminate\Support\Str;
use Lvntr\ApiDock\ApiDockServiceProvider;

function apiDockDist(string $file = ''): string
{
    return dirname(__DIR__, 2).'/resources/dist'.($file === '' ? '' : '/'.$file);
}

function callApiDockPrivate(string $method, string $argument): string
{
    return (string) (new ReflectionMethod(ApiDockServiceProvider::class, $method))->invoke(null, $argument);
}

// The public directory is Testbench's shared skeleton and the nonce is static, so
// neither may leak from one test into the next.
beforeEach(fn () => File::deleteDirectory(public_path('vendor/api-dock')));

afterEach(function (): void {
    File::deleteDirectory(public_path('vendor/api-dock'));
    ApiDockServiceProvider::cspNonce(null);
});

it('serves the panel JS and CSS inside the page when nothing was published', function (): void {
    expect(public_path('vendor/api-dock'))->not->toBeDirectory();

    $html = (string) $this->get('/api-dock')->assertOk()->getContent();

    $css = Str::between($html, '<style>', '</style>');
    // The only difference from the built file is the escaping that keeps the HTML parser out.
    $js = strtr(
        Str::between($html, '<script type="module">', '</script>'),
        ['\x3C!--' => '<!--', '\x3C/script' => '</script'],
    );

    expect($css === File::get(apiDockDist('api-dock.css')))->toBeTrue()
        ->and($js === File::get(apiDockDist('api-dock.js')))->toBeTrue()
        ->and(substr_count(strtolower($html), '</script'))->toBe(1)
        ->and(substr_count(strtolower($html), '</style'))->toBe(1);
});

it('requests no asset file from the page', function (): void {
    $html = (string) $this->get('/api-dock')->assertOk()->getContent();

    expect(str_contains($html, 'vendor/api-dock'))->toBeFalse()
        ->and(preg_match('~<script[^>]*\ssrc=~i', $html))->toBe(0)
        ->and(preg_match('~<link\s~i', $html))->toBe(0);
});

it('builds to one script and one stylesheet with every font embedded as woff2', function (): void {
    $files = array_map(fn (SplFileInfo $file): string => $file->getFilename(), File::files(apiDockDist()));
    $css = File::get(apiDockDist('api-dock.css'));

    // An inlined stylesheet has no base URL of its own: a relative font URL would 404.
    expect($files)->toEqualCanonicalizing(['api-dock.css', 'api-dock.js'])
        ->and(substr_count($css, 'url(data:font/woff2;base64,'))->toBeGreaterThan(0)
        ->toBe(substr_count($css, 'url('))
        ->toBe(substr_count($css, '@font-face'));
});

it('prints the CSP nonce on the script and style elements, escaped', function (): void {
    ApiDockServiceProvider::cspNonce('r4nd"om');

    $html = (string) $this->get('/api-dock')->assertOk()->getContent();

    expect(str_contains($html, '<style nonce="r4nd&quot;om">'))->toBeTrue()
        ->and(str_contains($html, '<script type="module" nonce="r4nd&quot;om">'))->toBeTrue();

    ApiDockServiceProvider::cspNonce(null);

    expect((string) ApiDockServiceProvider::css())->toStartWith('<style>')
        ->and((string) ApiDockServiceProvider::js())->toStartWith('<script type="module">');
});

it('keeps a closing tag inside the assets from ending the element', function (): void {
    expect(callApiDockPrivate('escapeInlineJs', 'a="</script>";b="</SCRIPT >";c=/<!--/;d="</div>"'))
        ->toBe('a="\x3C/script>";b="\x3C/SCRIPT >";c=/\x3C!--/;d="</div>"')
        ->and(callApiDockPrivate('escapeInlineCss', 'a{content:"</style>"}b{content:"</STYLE"}'))
        ->toBe('a{content:"<\/style>"}b{content:"<\/STYLE"}');
});

it('names the file it cannot read', function (): void {
    callApiDockPrivate('readDist', 'missing.css');
})->throws(RuntimeException::class, 'resources/dist/missing.css');

it('still publishes the assets under api-dock-assets, and only there', function (): void {
    $this->artisan('vendor:publish', ['--tag' => 'api-dock-assets', '--force' => true])->assertSuccessful();

    foreach (['api-dock.css', 'api-dock.js'] as $file) {
        $published = public_path('vendor/api-dock/'.$file);

        expect($published)->toBeFile()
            ->and(File::hash($published))->toBe(File::hash(apiDockDist($file)))
            // What a view published before 1.0 still prints.
            ->and(ApiDockServiceProvider::assetUrl($file))
            ->toBe(asset('vendor/api-dock/'.$file).'?id='.filemtime($published));
    }

    expect(ServiceProvider::pathsToPublish(ApiDockServiceProvider::class, 'laravel-assets'))->toBeEmpty();
});
