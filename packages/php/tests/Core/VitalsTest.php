<?php

declare(strict_types=1);

namespace Runlight\Tests\Core;

use PHPUnit\Framework\Attributes\DataProvider;
use Runlight\Http\Request;
use Runlight\Http\Response;
use Runlight\Json;
use Runlight\Payload;
use Runlight\Routes;
use Runlight\Vitals;

/** Core Web Vitals and the live map's cities, as vitals.test.ts tests them. */
final class VitalsTest extends CoreTestCase
{
    public function testATimeIsKeptRoundedUpSoItNeverGradesBetterThanItWas(): void
    {
        // Google's lines all fall on a step, so a value just over one stays over it.
        foreach ([[0, 0], [2500, 2500], [2501, 2510], [2509.9, 2510], [4001, 4010], [201, 210], [10_000, 10_000], [10_001, 10_100]] as [$given, $kept]) {
            self::assertSame($kept, Payload::roundVital($given), "$given ms");
        }
        // Layout shift in thousandths, worked out in whole ten-thousandths so 0.07 is 70 and not 71.
        foreach ([[0, 0], [0.07, 70], [0.1, 100], [0.1001, 101], [0.25, 250], [0.2501, 251], [1.0001, 1010], [12, 10_000]] as [$given, $kept]) {
            self::assertSame($kept, Payload::roundShift($given), "CLS $given");
        }
    }

    public function testAVitalsHitNeedsItsPageviewsIdAndAtLeastOneSaneNumber(): void
    {
        $base = ['k' => 'vitals', 'u' => 'https://example.com/', 'i' => 'pv1'];
        $parse = static fn (array $body): ?array => Payload::parsePayload(Json::encode($body));
        self::assertSame(['lcp' => 2510, 'inp' => null, 'cls' => 70, 'fcp' => null, 'ttfb' => 300], $parse([...$base, 'v' => ['l' => 2501, 'c' => 0.07, 't' => 300]])['vitals']);
        self::assertNull($parse([...$base, 'i' => '', 'v' => ['l' => 1000]]), 'no pageview');
        self::assertNull($parse([...$base, 'v' => Json::object()]), 'nothing measured');
        self::assertNull(Payload::parsePayload('{"k":"vitals","u":"https://example.com/","i":"pv1","v":{"l":"1000","c":-1,"f":1e400,"t":70000}}'), 'nothing sane: text, negative, infinite, past a minute');
        self::assertNull($parse([...$base, 'v' => [1000]]), 'not an object');
        // Vitals sent with another kind of hit are not read.
        self::assertNull($parse(['k' => 'pageview', 'u' => 'https://example.com/', 'i' => 'pv1', 'v' => ['l' => 1000]])['vitals']);
    }

    public function testPercentilesAreTheNearestRankAsGooglesAreAndBarsBreakOnGooglesLines(): void
    {
        $loads = array_map(static fn (int $value): array => ['value' => $value, 'n' => 1], [1000, 2000, 3000, 4000]);
        self::assertSame(2000, Vitals::percentile($loads, 0.5));
        self::assertSame(3000, Vitals::percentile($loads, 0.75));
        self::assertSame(4000, Vitals::percentile($loads, 0.9));
        self::assertNull(Vitals::percentile([], 0.75));
        self::assertSame(100, Vitals::percentile([['value' => 500, 'n' => 3], ['value' => 100, 'n' => 1]], 0.25), 'sorted before it is read');
        foreach (Vitals::BANDS as $metric => [$good, $poor]) {
            $bins = Vitals::binned([['value' => $good, 'n' => 1], ['value' => $poor, 'n' => 1]], $metric);
            // A load on a line is in the bar that ends on it, so no bar holds loads of two grades.
            self::assertNotEmpty(array_filter($bins, static fn (array $b): bool => $b['to'] == $good && $b['n'] === 1), "$metric: a bar ends on the good line");
            self::assertNotEmpty(array_filter($bins, static fn (array $b): bool => $b['to'] == $poor && $b['n'] === 1), "$metric: a bar ends on the poor line");
            self::assertEquals($poor * 1.5, $bins[count($bins) - 1]['to'], "$metric: bars run to half again past the poor line");
        }
        $bins = Vitals::binned([['value' => 999_999, 'n' => 2]], 'lcp');
        self::assertSame(2, $bins[count($bins) - 1]['n'], 'the last bar holds everything past the end');
    }

    public function testTheTrackerIsBuiltTwiceAndOnlyTheBuildWithVitalsMeasuresThem(): void
    {
        $plain = (string) file_get_contents(__DIR__ . '/../../assets/tracker.js');
        $vitals = (string) file_get_contents(__DIR__ . '/../../assets/tracker-vitals.js');
        self::assertStringNotContainsString('layout-shift', $plain);
        self::assertStringContainsString('layout-shift', $vitals);
        self::assertStringContainsString('largest-contentful-paint', $vitals);
    }

    /** @return array{Harness, Routes} */
    private static function make(string $kind): array
    {
        $t = new Harness($kind, ['site' => ['hostnames' => ['example.com']]]);
        return [$t, $t->rl->routes(['token' => 'secret'])];
    }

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

    private static function patch(Routes $routes, array $body): void
    {
        $answer = self::call($routes, 'PATCH', '/api/sites/default', $body);
        self::assertSame(200, $answer->status, $answer->text());
    }

    private static function script(Routes $routes): string
    {
        return $routes->handle(new Request('https://example.com/runlight/s.js', 'GET'))->text();
    }

    /** @return list<array{pageview: string, ts: int|float, lcp: int|float|null, inp: int|float|null, cls: int|float|null}> */
    private static function vitalsRows(Harness $t): array
    {
        $num = static fn (mixed $v): int|float|null => $v === null ? null : $v + 0;
        return array_map(static fn (array $r): array => ['pageview' => (string) $r['pageview'], 'ts' => $num($r['ts']), 'lcp' => $num($r['lcp']), 'inp' => $num($r['inp']), 'cls' => $num($r['cls'])], $t->store()->db->all('SELECT pageview, ts, lcp, inp, cls FROM rl_vitals ORDER BY pageview'));
    }

    #[DataProvider('kinds')]
    public function testCoreWebVitalsAreKeptOnlyForASiteThatMeasuresThemOncePerPageLoad(string $kind): void
    {
        [$t, $routes] = self::make($kind);
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/', 'i' => 'pv1']);
        $t->advance(3_000);
        $t->send(['k' => 'vitals', 'u' => 'https://example.com/', 'i' => 'pv1', 'v' => ['l' => 1200]]);
        self::assertSame([], self::vitalsRows($t), 'off until it is turned on');
        self::assertStringNotContainsString('layout-shift', self::script($routes), 'the plain tracker while off');
        self::assertFalse(self::get($routes, '/api/vitals?period=today')['measuring']);

        $refused = self::call($routes, 'PATCH', '/api/sites/default', ['vitals' => 'yes']);
        self::assertSame(400, $refused->status);
        self::assertSame(['error' => 'vitals is true or false', 'code' => 'vitals_bad'], Json::decode($refused->text(), true));

        self::patch($routes, ['vitals' => true]);
        $sites = self::get($routes, '/api/sites');
        self::assertTrue($sites['sites'][0]['vitals']);
        self::assertSame(['bytes', 'vitalsBytes'], array_keys($sites['tracker']));
        self::assertGreaterThan($sites['tracker']['bytes'], $sites['tracker']['vitalsBytes']);
        self::assertStringContainsString('layout-shift', self::script($routes), 'the tracker that measures them once on');

        $pageviewAt = $t->now - 3_000;
        $t->send(['k' => 'vitals', 'u' => 'https://example.com/', 'i' => 'pv1', 'v' => ['l' => 2501, 'c' => 0]]);
        $t->advance(60_000);
        // Reported again as the page goes on: the latest numbers replace the first, at the page load's own time.
        $t->send(['k' => 'vitals', 'u' => 'https://example.com/', 'i' => 'pv1', 'v' => ['l' => 2501, 'c' => 0.12, 'i' => 240]]);
        // Not for a pageview Runlight never saw.
        $t->send(['k' => 'vitals', 'u' => 'https://example.com/', 'i' => 'nopv', 'v' => ['l' => 900]]);
        self::assertSame([['pageview' => 'pv1', 'ts' => $pageviewAt, 'lcp' => 2510, 'inp' => 240, 'cls' => 120]], self::vitalsRows($t));

        self::patch($routes, ['vitals' => false]);
        self::assertStringNotContainsString('layout-shift', self::script($routes), 'the plain tracker again once off');
    }

    #[DataProvider('kinds')]
    public function testTheVitalsReportPercentilesGradesThePassRateBarsPagesCountriesAndDevices(string $kind): void
    {
        [$t, $routes] = self::make($kind);
        self::patch($routes, ['vitals' => true]);
        $loads = [
            ['a', '/', 'GB', ['l' => 1000, 'i' => 100, 'c' => 0.01, 'f' => 800, 't' => 200]],
            ['b', '/', 'GB', ['l' => 2000, 'c' => 0.05, 'f' => 900, 't' => 300]],
            ['c', '/slow', 'US', ['l' => 3000, 'i' => 300, 'c' => 0.2, 'f' => 2000, 't' => 900]],
            ['d', '/slow', 'US', ['l' => 5000, 'i' => 600, 'c' => 0.3, 'f' => 3500, 't' => 2000]],
        ];
        foreach ($loads as [$id, $path, $country, $v]) {
            $init = ['ip' => '203.0.113.' . ord($id), 'ua' => $id === 'd' ? Harness::SAFARI_IPHONE : Harness::CHROME_MAC];
            $t->send(['k' => 'pageview', 'u' => "https://example.com$path", 'i' => $id], [...$init, 'headers' => ['x-vercel-ip-country' => $country]]);
            $t->send(['k' => 'vitals', 'u' => "https://example.com$path", 'i' => $id, 'v' => $v], $init);
            $t->advance(1_000);
        }
        $report = self::get($routes, '/api/vitals?period=today&compare=off');
        self::assertSame(4, $report['loads']);
        $lcp = $report['metrics']['lcp'];
        self::assertSame(['p50' => 2000, 'p75' => 3000, 'p90' => 5000, 'n' => 4], ['p50' => $lcp['p50'], 'p75' => $lcp['p75'], 'p90' => $lcp['p90'], 'n' => $lcp['n']]);
        self::assertEquals([0.5, 0.25, 0.25], [$lcp['good'], $lcp['improve'], $lcp['poor']]);
        self::assertSame(3, $report['metrics']['inp']['n'], 'INP only where someone interacted');
        self::assertSame(200, $report['metrics']['cls']['p75']);
        // Good on all three: a (all good) and b (no interaction, so it counts on LCP and CLS alone).
        self::assertSame(['measured' => 4, 'passed' => 2], $report['passed']);
        self::assertSame(4, array_sum(array_column($lcp['bins'], 'n')));
        self::assertSame([['/', 2, 2000], ['/slow', 2, 5000]], array_map(static fn (array $p): array => [$p['path'], $p['loads'], $p['lcp']], $report['pages']));
        self::assertSame([['GB', 2, 2000], ['US', 2, 5000]], array_map(static fn (array $c): array => [$c['country'], $c['loads'], $c['lcp']], $report['countries']));
        $phones = self::get($routes, '/api/vitals?period=today&compare=off&filter=device:is:mobile');
        self::assertSame([1, 5000], [$phones['loads'], $phones['metrics']['lcp']['p75']]);
        $slow = self::get($routes, '/api/vitals?period=today&compare=off&filter=page:is:/slow');
        self::assertSame([2, 3000], [$slow['loads'], $slow['metrics']['lcp']['p50']]);
    }

    #[DataProvider('kinds')]
    public function testVitalsGoWithRetentionAndWithTheirSite(string $kind): void
    {
        [$t, $routes] = self::make($kind);
        self::patch($routes, ['vitals' => true]);
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/', 'i' => 'old']);
        $t->send(['k' => 'vitals', 'u' => 'https://example.com/', 'i' => 'old', 'v' => ['l' => 1000]]);
        $cutoff = $t->now + 1;
        $t->advance(self::DAY);
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/', 'i' => 'new'], ['ip' => '198.51.100.9']);
        $t->send(['k' => 'vitals', 'u' => 'https://example.com/', 'i' => 'new', 'v' => ['l' => 1000]], ['ip' => '198.51.100.9']);
        $t->store()->dropBefore('default', $cutoff);
        self::assertSame(['new'], array_column(self::vitalsRows($t), 'pageview'));
        $t->store()->deleteSite('default');
        self::assertSame([], self::vitalsRows($t));
    }

    #[DataProvider('kinds')]
    public function testRealtimeNamesCitiesOnlyWhenAskedAndNeverToAShareLink(string $kind): void
    {
        [$t, $routes] = self::make($kind);
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/', 'i' => 'rt1'], ['headers' => ['x-vercel-ip-country' => 'CA', 'x-vercel-ip-country-region' => 'ON', 'x-vercel-ip-city' => 'Toronto']]);
        self::assertArrayNotHasKey('cities', self::get($routes, '/api/realtime'));
        $live = self::get($routes, '/api/realtime?cities=1');
        self::assertSame([['country' => 'CA', 'region' => 'CA-ON', 'city' => 'Toronto', 'visitors' => 1]], $live['cities']);
        self::assertSame([['value' => 'desktop', 'visitors' => 1]], $live['devices']);
        self::assertSame('Chrome', $live['recent'][0]['browser']);
        // A share link sees how many are here and from where by country, but no feed and no cities, asked or not.
        $share = Json::decode(self::call($routes, 'POST', '/api/shares', Json::object())->text(), true)['share']['id'];
        $shared = Json::decode(self::call($routes, 'GET', '/api/realtime?cities=1', null, ['x-runlight-share' => $share])->text(), true);
        self::assertSame(1, $shared['visitors']);
        self::assertSame([], $shared['recent']);
        self::assertArrayNotHasKey('cities', $shared);
        // Vitals are a share link's to read, as the other reports are.
        self::assertSame(200, self::call($routes, 'GET', '/api/vitals?period=today', null, ['x-runlight-share' => $share])->status);
    }

    public function testTheDashboardPointsAtThePlacesForTheLiveMapAndServesThem(): void
    {
        [, $routes] = self::make('sqlite');
        $page = self::call($routes, 'GET', '/')->text();
        self::assertSame(1, preg_match('#data-places="/runlight/assets/(places\.[a-f0-9]+\.json)"#', $page, $m), $page);
        $answer = self::call($routes, 'GET', "/assets/{$m[1]}");
        self::assertSame(200, $answer->status);
        self::assertSame('public, max-age=31536000, immutable', $answer->headers->get('cache-control'));
        self::assertSame((string) file_get_contents(__DIR__ . '/../../assets/places.json'), $answer->text());
    }
}
