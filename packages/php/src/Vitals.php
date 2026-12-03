<?php

declare(strict_types=1);

namespace Runlight;

use Runlight\Store\SqlStore;

/**
 * The Core Web Vitals report, as vitals.ts makes it: each vital's percentiles, grades, spread, and series over a
 * range, the share of page loads good on all three of LCP, INP, and CLS, and the pages and countries with the most
 * measured loads.
 *
 * A histogram is a list of array{value: int|float, n: int|float}: how many loads measured each value.
 */
final class Vitals
{
    /**
     * Google's bands for each vital: good at or under the first number, poor over the second, and needing
     * improvement between. Times in milliseconds, layout shift in thousandths.
     */
    public const BANDS = [
        'lcp' => [2500, 4000],
        'inp' => [200, 500],
        'cls' => [100, 250],
        'fcp' => [1800, 3000],
        'ttfb' => [800, 1800],
    ];

    /** How many pages the report lists, the most measured first. */
    private const PAGES = 10;

    /**
     * How wide each bar of a vital's spread is: steps that both of Google's lines fall on, so no bar holds loads
     * of two grades, out to half again past the poor line. LCP has 24 bars, INP, CLS, and FCP 30, and TTFB 27.
     */
    private const BIN_STEP = ['lcp' => 250, 'inp' => 25, 'cls' => 12.5, 'fcp' => 150, 'ttfb' => 100];

    /**
     * The value at a percentile of a histogram of values and counts, sorted or not.
     *
     * @param list<array{value: int|float, n: int|float}> $histogram
     */
    public static function percentile(array $histogram, float $p): int|float|null
    {
        usort($histogram, static fn (array $a, array $b): int => $a['value'] <=> $b['value']);
        $total = array_sum(array_column($histogram, 'n'));
        if (!$total) {
            return null;
        }
        // The nearest-rank percentile: the smallest value that at least p of the loads were at or under.
        $rank = max(1, ceil($p * $total));
        $seen = 0;
        foreach ($histogram as $h) {
            $seen += $h['n'];
            if ($seen >= $rank) {
                return $h['value'];
            }
        }
        return $histogram[count($histogram) - 1]['value'];
    }

    /**
     * A histogram of values and counts as equal bars up to half again past the poor line (see BIN_STEP). A bar
     * holds the loads over the bar before's bound and up to its own (the first from 0), so both of Google's lines
     * are bounds. The last bar also counts every load past the end.
     *
     * @param list<array{value: int|float, n: int|float}> $histogram
     * @return list<array{to: int|float, n: int|float}>
     */
    public static function binned(array $histogram, string $metric): array
    {
        $step = self::BIN_STEP[$metric];
        $count = (int) Js::round((self::BANDS[$metric][1] * 1.5) / $step);
        $bins = [];
        for ($i = 0; $i < $count; $i++) {
            $bins[] = ['to' => ($i + 1) * $step, 'n' => 0];
        }
        foreach ($histogram as $h) {
            $bins[(int) min($count - 1, max(0, ceil($h['value'] / $step) - 1))]['n'] += $h['n'];
        }
        return $bins;
    }

    /**
     * @param list<array{value: int|float, n: int|float}> $histogram
     * @return array{n: int|float, p50: int|float|null, p75: int|float|null, p90: int|float|null, good: int|float, improve: int|float, poor: int|float}
     */
    private static function summary(array $histogram, string $metric): array
    {
        $n = array_sum(array_column($histogram, 'n'));
        [$good, $poor] = self::BANDS[$metric];
        $goodN = 0;
        $poorN = 0;
        foreach ($histogram as $h) {
            if ($h['value'] <= $good) {
                $goodN += $h['n'];
            }
            if ($h['value'] > $poor) {
                $poorN += $h['n'];
            }
        }
        return [
            'n' => $n,
            'p50' => self::percentile($histogram, 0.5),
            'p75' => self::percentile($histogram, 0.75),
            'p90' => self::percentile($histogram, 0.9),
            'good' => $n ? $goodN / $n : 0,
            'improve' => $n ? ($n - $goodN - $poorN) / $n : 0,
            'poor' => $n ? $poorN / $n : 0,
        ];
    }

    /**
     * The rows of a histogram that match, as a histogram.
     *
     * @param list<array<string, mixed>> $rows
     * @return list<array{value: int|float, n: int|float}>
     */
    private static function where(array $rows, string $key, int|string $value): array
    {
        $out = [];
        foreach ($rows as $r) {
            if ($r[$key] === $value) {
                $out[] = ['value' => $r['value'], 'n' => $r['n']];
            }
        }
        return $out;
    }

    /**
     * The Core Web Vitals report for a range, with each vital's p75 over the compared range when there is one.
     *
     * @param array{site: string, from: int, to: int, filters: list<array{dimension: string, op: string, value: string}>} $query
     * @param list<array{start: int, end: int}> $buckets
     * @param array{site: string, from: int, to: int, filters: list<array{dimension: string, op: string, value: string}>}|null $compared
     * @return array<string, mixed>
     */
    public static function report(SqlStore $store, array $query, array $buckets, ?array $compared): array
    {
        $passed = $store->vitalsPassed($query, self::BANDS);
        $previousPassed = $compared !== null ? $store->vitalsPassed($compared, self::BANDS) : null;
        $pages = $store->vitalsPages($query, self::PAGES);
        $places = $store->vitalsCountries($query, self::PAGES);
        $paths = array_column($pages, 'path');
        $codes = array_column($places, 'country');
        $none = array_fill_keys(SqlStore::VITAL_METRICS, null);
        $byPage = [];
        foreach ($pages as $p) {
            $byPage[] = $p + $none;
        }
        $byCountry = [];
        foreach ($places as $c) {
            $byCountry[] = $c + $none;
        }
        $metrics = [];
        foreach (SqlStore::VITAL_METRICS as $metric) {
            $rows = $store->vitalsHistogram($query, $metric, $buckets);
            $earlier = $compared !== null ? $store->vitalsHistogram($compared, $metric, null) : null;
            $perPage = $store->vitalsHistogram($query, $metric, null, $paths);
            $perCountry = $store->vitalsCountryHistogram($query, $metric, $codes);
            $series = ['p50' => [], 'p75' => [], 'p90' => []];
            foreach (array_keys($buckets) as $i) {
                $at = self::where($rows, 'i', $i);
                $series['p50'][] = self::percentile($at, 0.5);
                $series['p75'][] = self::percentile($at, 0.75);
                $series['p90'][] = self::percentile($at, 0.9);
            }
            $metrics[$metric] = self::summary($rows, $metric) + ['bins' => self::binned($rows, $metric), 'series' => $series];
            if ($earlier !== null) {
                $metrics[$metric]['previous'] = self::percentile($earlier, 0.75);
            }
            foreach ($byPage as $k => $page) {
                $byPage[$k][$metric] = self::percentile(self::where($perPage, 'path', $page['path']), 0.75);
            }
            foreach ($byCountry as $k => $country) {
                $byCountry[$k][$metric] = self::percentile(self::where($perCountry, 'country', $country['country']), 0.75);
            }
        }
        $report = [
            'starts' => array_column($buckets, 'start'),
            'loads' => $passed['loads'],
            'passed' => ['measured' => $passed['measured'], 'passed' => $passed['passed']],
        ];
        if ($previousPassed !== null) {
            $report['previousPassed'] = ['measured' => $previousPassed['measured'], 'passed' => $previousPassed['passed']];
        }
        return $report + ['metrics' => $metrics, 'pages' => $byPage, 'countries' => $byCountry];
    }
}
