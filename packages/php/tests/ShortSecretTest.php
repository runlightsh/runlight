<?php

declare(strict_types=1);

namespace Runlight\Tests;

use PHPUnit\Framework\TestCase;
use Runlight\Http\Request;
use Runlight\Log;
use Runlight\Runlight;
use Runlight\Store\Stores;

/** Ports short-secret.test.ts: a secret or token short enough to guess is warned about, and Runlight still runs. */
final class ShortSecretTest extends TestCase
{
    protected function tearDown(): void
    {
        Log::to(null);
        self::forget();
    }

    /** Each warning is said once a process, so the test starts as a new process would. */
    private static function forget(): void
    {
        (new \ReflectionProperty(Runlight::class, 'warnedShort'))->setValue(null, []);
    }

    private static function runlight(string $secret): Runlight
    {
        // On a clock given in code, so the once a day across requests is left out and the once a process is what counts.
        return new Runlight(['store' => Stores::sqlite(':memory:'), 'site' => ['hostnames' => ['example.com']], 'secret' => $secret, 'now' => static fn (): int => 1_791_288_000_000]);
    }

    public function testASecretOrTokenShortEnoughToGuessIsWarnedAboutOnceEachAndRunlightStillRuns(): void
    {
        self::forget();
        $said = [];
        Log::to(static function (string $line) use (&$said): void {
            $said[] = $line;
        });
        self::runlight(str_repeat('s', 32))->routes(['token' => str_repeat('t', 32)]);
        $this->assertSame([], $said, '32 characters is long enough');

        $routes = self::runlight(str_repeat('s', 31))->routes(['token' => 'short']);
        self::runlight('tiny')->routes(['token' => 'tiny']);
        $this->assertCount(2, $said, 'once for the secret and once for the token, however many are made');
        $this->assertStringContainsString('the secret is only 31 characters long', $said[0]);
        $this->assertStringContainsString('the token is only 5 characters long', $said[1]);
        foreach ($said as $line) {
            $this->assertStringContainsString('openssl rand -hex 32', $line);
            $this->assertStringNotContainsString('short', $line, 'never the value itself');
            $this->assertStringNotContainsString(str_repeat('s', 31), $line);
        }
        $this->assertSame(200, $routes->handle(new Request('https://example.com/runlight/api/sites', 'GET', ['authorization' => 'Bearer short']))->status);
    }
}
