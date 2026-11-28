<?php

declare(strict_types=1);

namespace Runlight\Tests\Core;

use PHPUnit\Framework\Attributes\DataProvider;
use Runlight\Http\Request;
use Runlight\Json;
use Runlight\Routes;
use Runlight\Store\SqlStore;
use Runlight\Tests\Store\Databases;
use Runlight\Tests\Store\WatchedDb;

/** Daily totals imported from another service, through the routes, as imports.test.ts tests them. */
final class ImportsTest extends CoreTestCase
{
    /** A day's totals as the dashboard sends them, with the numbers not given at zero. */
    private static function row(string $day, string $dim, string $value, array $numbers = []): array
    {
        return ['day' => $day, 'dim' => $dim, 'value' => $value, 'visitors' => 0, 'visits' => 0, 'pageviews' => 0, 'bounced' => 0, 'duration' => 0, 'engaged' => 0, 'views' => 0, 'scrollSum' => 0, 'scrollN' => 0, 'events' => 0, ...$numbers];
    }

    /** Three days of September as Plausible would have counted them. */
    private static function september(): array
    {
        return [
            self::row('2026-09-01', '', '', ['visitors' => 10, 'visits' => 12, 'pageviews' => 30, 'bounced' => 4, 'duration' => 600_000]),
            self::row('2026-09-01', 'source', 'Google', ['visitors' => 6, 'visits' => 7, 'pageviews' => 20, 'bounced' => 2, 'duration' => 400_000]),
            self::row('2026-09-01', 'page', '/', ['visitors' => 8, 'visits' => 9, 'pageviews' => 13, 'engaged' => 90_000, 'views' => 6]),
            self::row('2026-09-01', 'event', 'Signup', ['visitors' => 2, 'events' => 3]),
            self::row('2026-09-02', '', '', ['visitors' => 5, 'visits' => 6, 'pageviews' => 9, 'bounced' => 2, 'duration' => 120_000]),
            self::row('2026-09-02', 'source', 'Google', ['visitors' => 1, 'visits' => 1, 'pageviews' => 2, 'bounced' => 0, 'duration' => 10_000]),
            self::row('2026-10-20', '', '', ['visitors' => 99, 'visits' => 99, 'pageviews' => 99]),
        ];
    }

    private static function harness(string $kind): Harness
    {
        return new Harness($kind, ['site' => ['hostnames' => ['example.com'], 'timezone' => 'UTC']]);
    }

    /** @return array{status: int, body: mixed} */
    private static function call(Routes $routes, string $method, string $path, mixed $body = null): array
    {
        $headers = ['authorization' => 'Bearer secret'] + ($body === null ? [] : ['content-type' => 'application/json']);
        $answer = $routes->handle(new Request("https://example.com/runlight$path", $method, $headers, $body === null ? '' : Json::encode($body)));
        return ['status' => $answer->status, 'body' => Json::decode($answer->text(), true)];
    }

    private static function stats(Routes $routes, string $from, string $to): array
    {
        return self::call($routes, 'GET', "/api/stats?from=$from&to=$to&compare=off")['body']['stats'];
    }

    /** @return list<list<mixed>> */
    private static function breakdown(Routes $routes, string $dimension, array $fields): array
    {
        $rows = self::call($routes, 'GET', "/api/breakdown?from=2026-09-01&to=2026-09-30&dimension=$dimension")['body']['rows'];
        return array_map(static fn (array $r): array => array_map(static fn (string $f): mixed => $r[$f], $fields), $rows);
    }

    #[DataProvider('kinds')]
    public function testImportedDailyTotalsAreReviewedThenKeptThenShownThenRolledBack(string $kind): void
    {
        $t = self::harness($kind);
        $routes = $t->rl->routes(['token' => 'secret']);
        $september = self::september();
        // The site's first visit here, on October 6th: imported days must come before it.
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/', 'i' => 'own1']);

        self::assertSame(['imports' => []], self::call($routes, 'GET', '/api/imports')['body']);
        self::assertSame('import_source', self::call($routes, 'POST', '/api/imports', ['source' => 'umami'])['body']['code']);
        $started = self::call($routes, 'POST', '/api/imports', ['source' => 'plausible']);
        self::assertSame(201, $started['status']);
        $id = $started['body']['import']['id'];
        self::assertMatchesRegularExpression('/^[a-f0-9]{24}$/', $id);
        self::assertSame(
            ['id' => $id, 'source' => 'plausible', 'state' => 'review', 'createdAt' => $t->now, 'keptAt' => null, 'from' => '', 'to' => '', 'days' => 0, 'visitors' => 0, 'visits' => 0, 'pageviews' => 0],
            $started['body']['import'],
        );

        // A bad row refuses the whole request and says which.
        $bad = self::call($routes, 'POST', "/api/imports/$id/rows", ['rows' => [$september[0], [...$september[1], 'visits' => -1]]]);
        self::assertSame([400, 'import_rows_bad', ['row' => '1']], [$bad['status'], $bad['body']['code'], $bad['body']['params']]);
        foreach ([
            self::row('2026-02-30', '', ''),
            self::row('2026-09-01', 'page', ''),
            self::row('2026-09-01', 'nonsense', 'x'),
            [...$september[0], 'visits' => 1.5],
            [...$september[0], 'visits' => true],
            [...$september[0], 'visits' => '3'],
            [...$september[0], 'visits' => 1_000_000_000_001],
        ] as $row) {
            self::assertSame('import_rows_bad', self::call($routes, 'POST', "/api/imports/$id/rows", ['rows' => [$row]])['body']['code'], Json::encode($row));
        }
        self::assertSame(0, $t->count('SELECT COUNT(*) AS n FROM rl_import_days'), 'nothing was taken from a refused request');

        // The day after the first visit here is left out, so nothing is counted twice.
        self::assertSame(['addedDays' => 2, 'skippedDays' => 1, 'rows' => 6], self::call($routes, 'POST', "/api/imports/$id/rows", ['rows' => $september])['body']);
        // Sending a day again replaces it.
        self::assertSame(['addedDays' => 1, 'skippedDays' => 0, 'rows' => 2], self::call($routes, 'POST', "/api/imports/$id/rows", ['rows' => array_slice($september, 4, 2)])['body']);

        $review = self::call($routes, 'GET', "/api/imports/$id")['body'];
        self::assertSame(['id' => $id, 'source' => 'plausible', 'state' => 'review', 'createdAt' => $t->now, 'keptAt' => null, 'from' => '2026-09-01', 'to' => '2026-09-02', 'days' => 2, 'visitors' => 15, 'visits' => 18, 'pageviews' => 39], $review['import']);
        self::assertSame([['month' => '2026-09', 'visitors' => 15, 'visits' => 18, 'pageviews' => 39]], $review['months']);
        // In review, no report shows it.
        self::assertSame(0, self::stats($routes, '2026-09-01', '2026-09-30')['visitors']);

        $kept = self::call($routes, 'POST', "/api/imports/$id/keep")['body'];
        self::assertSame('kept', $kept['import']['state']);
        self::assertSame($t->now, $kept['import']['keptAt']);
        self::assertSame(409, self::call($routes, 'POST', "/api/imports/$id/rows", ['rows' => array_slice($september, 0, 1)])['status']);
        $shown = self::stats($routes, '2026-09-01', '2026-09-30');
        self::assertSame([15, 18, 39], [$shown['visitors'], $shown['visits'], $shown['pageviews']]);
        self::assertSame([['Google', 7]], self::breakdown($routes, 'source', ['value', 'visitors']));
        // A range reaching past the import adds the site's own visits to it.
        self::assertSame(16, self::stats($routes, '2026-09-01', '2026-10-06')['visitors']);

        self::assertSame(['ok' => true], self::call($routes, 'DELETE', "/api/imports/$id")['body']);
        self::assertSame(0, self::stats($routes, '2026-09-01', '2026-09-30')['visitors']);
        self::assertSame(['imports' => []], self::call($routes, 'GET', '/api/imports')['body']);
        self::assertSame(404, self::call($routes, 'GET', "/api/imports/$id")['status']);
        self::assertSame(0, $t->count("SELECT COUNT(*) AS n FROM rl_rollups WHERE day < '2026-10-01'"), 'its rows went with it');
    }

    #[DataProvider('kinds')]
    public function testKeptDaysStayThroughWhatBuildsDaysAgainAndRetentionTakesThemAsItTakesVisits(string $kind): void
    {
        $t = self::harness($kind);
        $routes = $t->rl->routes(['token' => 'secret']);
        $t->send(['k' => 'pageview', 'u' => 'https://example.com/', 'i' => 'own1']);
        $id = self::call($routes, 'POST', '/api/imports', ['source' => 'plausible'])['body']['import']['id'];
        self::call($routes, 'POST', "/api/imports/$id/rows", ['rows' => [...array_slice(self::september(), 0, 6), self::row('2026-09-01', 'event', 'Join', ['visitors' => 1, 'events' => 1])]]);
        self::call($routes, 'POST', "/api/imports/$id/keep");

        // A new timezone and a new way of counting clear every built day, but an imported day cannot be built again.
        $t->store()->clearRollups('default');
        $t->rl->buildRollups();
        self::assertSame(15, self::stats($routes, '2026-09-01', '2026-09-30')['visitors']);

        // A click goal renamed takes its imported events along, added to any already under the new name.
        $goal = self::call($routes, 'POST', '/api/goals', ['name' => 'Signup', 'kind' => 'click', 'match' => '#signup', 'clickBy' => 'selector', 'valueMode' => 'none']);
        self::assertSame(201, $goal['status'], Json::encode($goal['body']));
        $renamed = self::call($routes, 'PATCH', "/api/goals/{$goal['body']['goal']['id']}", ['name' => 'Join', 'kind' => 'click', 'match' => '#signup', 'clickBy' => 'selector', 'valueMode' => 'none']);
        self::assertSame(200, $renamed['status'], Json::encode($renamed['body']));
        self::assertSame([['Join', 3, 4]], self::breakdown($routes, 'event', ['value', 'visitors', 'events']));

        // Keeping visits for six months deletes the September days once October 2027 comes.
        $t->advance(400 * self::DAY);
        $t->rl->updateSite('default', ['retentionMonths' => 6]);
        $t->rl->idle();
        self::assertSame(['imports' => []], self::call($routes, 'GET', '/api/imports')['body']);
        foreach (['rl_import_days', 'rl_rollup_days', 'rl_rollups'] as $table) {
            self::assertSame(0, $t->count("SELECT COUNT(*) AS n FROM $table WHERE day < '2026-10-01'"), $table);
        }
    }

    #[DataProvider('kinds')]
    public function testANewImportThrowsAwayOneStillInReviewAndAKeptDayBelongsToItsImportAlone(string $kind): void
    {
        $t = self::harness($kind);
        $routes = $t->rl->routes(['token' => 'secret']);
        $september = self::september();
        $first = self::call($routes, 'POST', '/api/imports', ['source' => 'plausible'])['body']['import']['id'];
        self::call($routes, 'POST', "/api/imports/$first/rows", ['rows' => array_slice($september, 0, 2)]);
        $t->advance(1000);
        $second = self::call($routes, 'POST', '/api/imports', ['source' => 'plausible'])['body']['import']['id'];
        self::assertSame([$second], array_column(self::call($routes, 'GET', '/api/imports')['body']['imports'], 'id'));
        self::call($routes, 'POST', "/api/imports/$second/rows", ['rows' => array_slice($september, 0, 2)]);
        self::call($routes, 'POST', "/api/imports/$second/keep");
        $t->advance(1000);
        $third = self::call($routes, 'POST', '/api/imports', ['source' => 'plausible'])['body']['import']['id'];
        self::assertSame(['addedDays' => 1, 'skippedDays' => 1, 'rows' => 2], self::call($routes, 'POST', "/api/imports/$third/rows", ['rows' => array_slice($september, 0, 6)])['body']);
        self::assertSame(
            [[$third, 'review', 1], [$second, 'kept', 1]],
            array_map(static fn (array $i): array => [$i['id'], $i['state'], $i['days']], self::call($routes, 'GET', '/api/imports')['body']['imports']),
        );
    }

    #[DataProvider('kinds')]
    public function testDeletingASiteDeletesItsImports(string $kind): void
    {
        $t = self::harness($kind);
        $routes = $t->rl->routes(['token' => 'secret']);
        $id = self::call($routes, 'POST', '/api/imports', ['source' => 'plausible'])['body']['import']['id'];
        self::call($routes, 'POST', "/api/imports/$id/rows", ['rows' => array_slice(self::september(), 0, 2)]);
        self::assertSame(1, $t->count('SELECT COUNT(*) AS n FROM rl_import_days'));
        $t->store()->deleteSite('default');
        self::assertSame(0, $t->count('SELECT COUNT(*) AS n FROM rl_imports'));
        self::assertSame(0, $t->count('SELECT COUNT(*) AS n FROM rl_import_days'));
        self::assertSame(0, $t->count('SELECT COUNT(*) AS n FROM rl_rollups'));
    }

    public function testRowsAreWrittenSixToAStatementAndTwoForOneValueAddUp(): void
    {
        $watched = new WatchedDb(Databases::fresh('sqlite')->db);
        $t = new Harness(new SqlStore($watched), ['site' => ['hostnames' => ['example.com'], 'timezone' => 'UTC']]);
        $routes = $t->rl->routes(['token' => 'secret']);
        $id = self::call($routes, 'POST', '/api/imports', ['source' => 'plausible'])['body']['import']['id'];
        $rows = [self::row('2026-09-01', '', '', ['visitors' => 20])];
        for ($i = 0; $i < 13; $i++) {
            $rows[] = self::row('2026-09-01', 'page', "/p$i", ['visitors' => 1]);
        }
        $rows[] = self::row('2026-09-01', 'page', '/p0', ['visitors' => 2]);
        $inserts = [];
        $watched->before = static function (string $sql, array $params) use (&$inserts): void {
            if (str_starts_with($sql, 'INSERT INTO rl_rollups')) {
                $inserts[] = count($params);
            }
        };
        self::assertSame(['addedDays' => 1, 'skippedDays' => 0, 'rows' => 14], self::call($routes, 'POST', "/api/imports/$id/rows", ['rows' => $rows])['body']);
        // Cloudflare D1 binds at most 100 values a statement: 6 rows of 14 is 84.
        self::assertSame([84, 84, 28], $inserts);
        $watched->before = null;
        self::assertSame(3, $t->count("SELECT visitors AS n FROM rl_rollups WHERE dim = 'page' AND value = '/p0'"));
        self::assertSame(14, $t->count('SELECT COUNT(*) AS n FROM rl_rollups'));
        // Today and later are never taken.
        self::assertSame(['addedDays' => 0, 'skippedDays' => 2, 'rows' => 0], self::call($routes, 'POST', "/api/imports/$id/rows", ['rows' => [self::row('2026-10-06', '', ''), self::row('2026-10-07', '', '')]])['body']);
        // A whole number written as 2.0 is whole, as JavaScript reads it.
        self::assertSame(1, self::call($routes, 'POST', "/api/imports/$id/rows", ['rows' => [self::row('2026-09-02', '', '', ['visitors' => 2.0])]])['body']['addedDays']);
    }
}
