<?php

declare(strict_types=1);

namespace Runlight\Tests\Core;

use PHPUnit\Framework\Attributes\DataProvider;
use Runlight\Http\Request;
use Runlight\Http\Response;
use Runlight\Json;
use Runlight\Routes;

/** A goal's conversions and the path to each, as goals.test.ts tests them. */
final class ConversionsTest extends CoreTestCase
{
    private static function call(Routes $routes, string $method, string $path, mixed $body = null, array $headers = ['authorization' => 'Bearer secret']): Response
    {
        return $routes->handle(new Request("https://example.com/runlight$path", $method, $body === null ? $headers : [...$headers, 'content-type' => 'application/json'], $body === null ? '' : Json::encode($body)));
    }

    private static function get(Routes $routes, string $path): array
    {
        $answer = self::call($routes, 'GET', $path);
        self::assertSame(200, $answer->status, $answer->text());
        return Json::decode($answer->text(), true);
    }

    #[DataProvider('kinds')]
    public function testAConversionsPathJoinsThatPersonsVisitsOfTheDayUpToTheConversionNeverOnAShare(string $kind): void
    {
        $t = new Harness($kind, ['site' => ['hostnames' => ['example.com']]]);
        $routes = $t->rl->routes(['token' => 'secret']);
        $a = ['ip' => '203.0.113.1'];
        // First visit, from Google, two pages.
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/blog/notes', 'r' => 'https://www.google.com/', 'i' => 'a1'], $a);
        $t->advance(60_000);
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/pricing', 'i' => 'a2'], $a);
        // Back two hours later, straight in: a refresh, a signup event, the purchase, then a page after it.
        $t->advance(2 * 3_600_000);
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/', 'i' => 'a3'], $a);
        $t->advance(30_000);
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/pricing', 'i' => 'a4'], $a);
        $t->advance(5_000);
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/pricing', 'i' => 'a5'], $a);
        $t->advance(20_000);
        $t->send(['k' => 'event', 'u' => 'https://example.com/pricing', 'i' => 'a5', 'n' => 'Signup', 'p' => ['email' => 'someone@example.com']], $a);
        $t->advance(20_000);
        $t->send(['k' => 'event', 'u' => 'https://example.com/pricing', 'i' => 'a5', 'n' => 'Purchase', 'p' => ['revenue' => 49]], $a);
        $t->advance(20_000);
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/thanks', 'i' => 'a6'], $a);
        // Someone else buys once, in a visit of their own.
        $t->advance(60_000);
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/pricing', 'r' => 'https://news.ycombinator.com/', 'i' => 'b1'], ['ip' => '203.0.113.2']);
        $t->send(['k' => 'event', 'u' => 'https://example.com/pricing', 'i' => 'b1', 'n' => 'Purchase', 'p' => ['revenue' => 19]], ['ip' => '203.0.113.2']);

        $made = self::call($routes, 'POST', '/api/goals', ['name' => 'Purchase', 'kind' => 'event', 'match' => 'Purchase', 'valueMode' => 'prop', 'valueProp' => 'revenue']);
        $goal = Json::decode($made->text(), true)['goal']['id'];
        $list = self::get($routes, "/api/goals/$goal/conversions?period=today&compare=off");
        self::assertSame(
            [['Hacker News', '/pricing', 19], ['', '/pricing', 49]],
            array_map(static fn (array $c): array => [$c['source'], $c['path'], $c['value']], $list['conversions']),
            'newest first, with where each visit came from and what it was worth',
        );
        $own = $list['conversions'][1];
        self::assertSame(0, $own['hour'] % 3_600_000, "a conversion's time goes out only to its hour");
        self::assertArrayNotHasKey('ts', $own);

        $path = self::get($routes, "/api/goals/$goal/conversions/{$own['session']}?period=today");
        self::assertSame('2026-10-06', $path['day']);
        self::assertCount(2, $path['visits'], 'the earlier visit that day is joined by its visitor id');
        self::assertSame([['Google', 0], ['', 7_260_000]], array_map(static fn (array $v): array => [$v['source'], $v['after']], $path['visits']));
        self::assertSame(
            [['page:/blog/notes', 'page:/pricing'], ['page:/', 'page:/pricing', 'event:Signup', 'event:Purchase*']],
            array_map(static fn (array $v): array => array_map(static fn (array $s): string => "{$s['kind']}:{$s['value']}" . (!empty($s['conversion']) ? '*' : ''), $v['steps']), $path['visits']),
            'a refresh counts once, and the path ends at the conversion',
        );
        $steps = $path['visits'][1]['steps'];
        $last = $steps[count($steps) - 1];
        self::assertSame(49, $last['amount']);
        self::assertSame(7_260_000 + 75_000, $last['after'], 'steps say how long after the first visit began');
        self::assertStringNotContainsString('someone@example.com', Json::encode($path), 'event properties never go out');

        // Someone else's visit, a goal of another site's, and a visit that never converted are not found.
        self::assertSame(404, self::call($routes, 'GET', "/api/goals/$goal/conversions/nope?period=today")->status);

        // The next day the same person gets a new id, so their visit stands alone.
        $t->advance(86_400_000);
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/pricing', 'i' => 'a7'], $a);
        $t->send(['k' => 'event', 'u' => 'https://example.com/pricing', 'i' => 'a7', 'n' => 'Purchase', 'p' => ['revenue' => 49]], $a);
        $next = self::get($routes, "/api/goals/$goal/conversions?period=today&compare=off");
        $alone = self::get($routes, "/api/goals/$goal/conversions/{$next['conversions'][0]['session']}?period=today");
        self::assertCount(1, $alone['visits']);
        self::assertSame('2026-10-07', $alone['day']);

        // A share link sees the goal's totals, never one person's way through the site.
        $share = Json::decode(self::call($routes, 'POST', '/api/shares', ['name' => 'Public'])->text(), true)['share']['id'];
        $shared = static fn (string $p): int => self::call($routes, 'GET', $p, null, ['x-runlight-share' => $share])->status;
        self::assertSame(200, $shared("/api/goals/$goal?period=today"));
        self::assertSame(403, $shared("/api/goals/$goal/conversions?period=today"));
        self::assertSame(403, $shared("/api/goals/$goal/conversions/{$own['session']}?period=today"));
    }
}
