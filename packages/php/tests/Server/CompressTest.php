<?php

declare(strict_types=1);

namespace Runlight\Tests\Server;

use PHPUnit\Framework\TestCase;
use Runlight\Http\Request;
use Runlight\Http\Response;
use Runlight\Http\SearchParams;
use Runlight\Server\Compress;
use Runlight\Server\Standalone;
use Runlight\Store\Stores;

/** The standalone server's gzip, as packages/server/test/compress.test.ts checks the Node one's. */
final class CompressTest extends TestCase
{
    private const ORIGIN = 'https://stats.example.com';
    private const GZ = ['accept-encoding' => 'gzip, deflate, br'];

    private int $now = 1_791_374_400_000; // 2026-10-07 12:00 UTC

    private function make(): Standalone
    {
        return new Standalone(['store' => Stores::sqlite(':memory:'), 'secret' => str_repeat('s', 64), 'now' => fn (): int => $this->now]);
    }

    /** @param array<string, string> $headers */
    private static function req(string $path, string $method = 'GET', array $headers = [], string $body = ''): Request
    {
        return new Request(self::ORIGIN . $path, $method, $headers, $body);
    }

    public function testTheTrackerIsGzippedForABrowserThatTakesItAndTheSameScriptOnceUnpacked(): void
    {
        $server = $this->make();
        $plain = $server->handle(self::req('/s.js'));
        $this->assertNull($plain->headers->get('content-encoding'));
        $this->assertSame('Accept-Encoding', $plain->headers->get('vary'), 'a cache keeps the two apart');
        $script = $plain->text();

        $packed = $server->handle(self::req('/s.js', 'GET', self::GZ));
        $this->assertSame(200, $packed->status);
        $this->assertSame('gzip', $packed->headers->get('content-encoding'));
        $this->assertSame('Accept-Encoding', $packed->headers->get('vary'));
        $this->assertSame($plain->headers->get('etag'), $packed->headers->get('etag'));
        $this->assertSame($plain->headers->get('cache-control'), $packed->headers->get('cache-control'));
        $body = $packed->text();
        $this->assertSame(strlen($body), (int) $packed->headers->get('content-length'));
        $this->assertLessThan(strlen($script) / 1.4, strlen($body), strlen($body) . ' bytes from ' . strlen($script));
        $this->assertSame($script, gzdecode($body));

        $fresh = $server->handle(self::req('/s.js', 'GET', ['accept-encoding' => 'gzip', 'if-none-match' => (string) $plain->headers->get('etag')]));
        $this->assertSame(304, $fresh->status, 'the etag still answers a recheck');
        $this->assertNull($fresh->headers->get('content-encoding'));
        $this->assertSame('Accept-Encoding', $fresh->headers->get('vary'));

        $head = $server->handle(self::req('/s.js', 'HEAD', self::GZ));
        $this->assertNull($head->headers->get('content-encoding'));
        $this->assertSame('', $head->text());
    }

    public function testTheDashboardsScriptAndStylesAreGzippedToo(): void
    {
        $server = $this->make();
        $server->accounts->setPassword('jon@example.com', 'a long password', $this->now);
        $signedIn = $server->handle(self::req('/login', 'POST', ['content-type' => 'application/x-www-form-urlencoded'], (new SearchParams(['email' => 'jon@example.com', 'password' => 'a long password']))->toString()));
        $cookie = explode(';', $signedIn->headers->get('set-cookie') ?? '')[0];
        $page = $server->handle(self::req('/', 'GET', ['cookie' => $cookie, 'accept-encoding' => 'gzip']));
        $this->assertSame(200, $page->status);
        $this->assertNull($page->headers->get('content-encoding'), 'a signed-in page is never compressed');
        preg_match_all('#/assets/app\.[a-f0-9]+\.(js|css)#', $page->text(), $assets);
        $this->assertCount(2, $assets[0]);
        foreach ($assets[0] as $asset) {
            $plain = $server->handle(self::req($asset))->text();
            $packed = $server->handle(self::req($asset, 'GET', self::GZ));
            $this->assertSame('gzip', $packed->headers->get('content-encoding'), $asset);
            $this->assertSame($plain, gzdecode($packed->text()), $asset);
        }
    }

    public function testNothingPrivateIsCompressedNorABodyTooSmallToGainNorForABrowserThatDeclines(): void
    {
        $server = $this->make();
        $server->accounts->setPassword('jon@example.com', 'a long password', $this->now);
        foreach (['/login', '/api/sites', '/healthz'] as $path) {
            $response = $server->handle(self::req($path, 'GET', self::GZ));
            $this->assertNull($response->headers->get('content-encoding'), $path);
            $this->assertStringNotContainsString('Accept-Encoding', $response->headers->get('vary') ?? '', $path);
        }
        // The PHP server has no public answer under a kilobyte, as the Node one's web app manifest is, so one is made here.
        $small = Compress::response(self::req('/small.css', 'GET', self::GZ), new Response(str_repeat('a{}', 300), 200, ['content-type' => 'text/css', 'cache-control' => 'public, max-age=60']));
        $this->assertNull($small->headers->get('content-encoding'), 'under a kilobyte stays as it is');
        $this->assertSame('Accept-Encoding', $small->headers->get('vary'));
        foreach (['gzip;q=0', 'identity', 'br', 'deflate, *;q=0'] as $encoding) {
            $response = $server->handle(self::req('/s.js', 'GET', ['accept-encoding' => $encoding]));
            $this->assertNull($response->headers->get('content-encoding'), $encoding);
        }
    }

    public function testNothingIsGzippedWherePhpCompressesItsOutputItself(): void
    {
        $script = $this->make()->handle(self::req('/s.js'));
        $response = Compress::response(self::req('/s.js', 'GET', self::GZ), $script, phpCompresses: true);
        $this->assertNull($response->headers->get('content-encoding'), 'zlib.output_compression would gzip it a second time');
        $this->assertSame('Accept-Encoding', $response->headers->get('vary'));
        $this->assertSame($script->text(), $response->text(), 'the body is the script as it was');
    }

    public function testAcceptEncodingIsReadWithItsWeights(): void
    {
        $takes = static fn (?string $value): bool => Compress::acceptsGzip(new Request(self::ORIGIN, 'GET', $value === null ? [] : ['accept-encoding' => $value]));
        $this->assertFalse($takes(null));
        $this->assertFalse($takes(''));
        $this->assertTrue($takes('gzip'));
        $this->assertTrue($takes('GZIP'));
        $this->assertTrue($takes('x-gzip'));
        $this->assertTrue($takes('br, gzip;q=0.5'));
        $this->assertFalse($takes('gzip; q=0'));
        $this->assertFalse($takes('gzip;q=0.000'));
        $this->assertTrue($takes('*'));
        $this->assertFalse($takes('*;q=0'));
        $this->assertFalse($takes('gzip;q=0, *'), 'gzip refused by name stays refused');
        $this->assertFalse($takes('deflate, br'));
        $this->assertFalse($takes('gzip;q=abc'));
    }
}
