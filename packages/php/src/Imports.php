<?php

declare(strict_types=1);

namespace Runlight;

/**
 * Daily totals imported from another service, such as Plausible, whose exports hold totals rather than
 * visits. The dashboard turns an export into Runlight's own daily totals; here they are checked and held
 * as an import in review, then kept (when they become built days every report reads) or thrown away.
 * A kept import can be taken back later. Only days before the site's first visit here are taken, so
 * nothing is counted twice.
 *
 * An ImportRow is array{id: string, site: string, source: string, state: 'review'|'kept', createdAt: int, keptAt: ?int}.
 */
final class Imports
{
    /** Where imported totals can come from. */
    public const SOURCES = ['plausible'];

    /** Rows one request may carry. */
    public const MAX_ROWS = 50_000;

    private const DAY = '/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/D';
    private const METRICS = ['visitors', 'visits', 'pageviews', 'bounced', 'duration', 'engaged', 'views', 'scrollSum', 'scrollN', 'events'];

    /** The reports a built day keeps: its own totals (""), pages, events, and each visit dimension. */
    private static function dims(): array
    {
        return ['', 'page', 'event', ...array_keys(Query::SESSION_DIMENSIONS)];
    }

    /**
     * An import as the API shows it, with its days and totals.
     *
     * @return array{id: string, source: string, state: string, createdAt: int|float, keptAt: int|float|null, from: string, to: string, days: int, visitors: int|float, visits: int|float, pageviews: int|float}
     */
    public static function summary(Runlight $rl, array $row): array
    {
        $totals = $rl->store->importTotals($row['site'], $row['id']);
        unset($totals['months']);
        return ['id' => $row['id'], 'source' => $row['source'], 'state' => $row['state'], 'createdAt' => $row['createdAt'], 'keptAt' => $row['keptAt'], ...$totals];
    }

    /**
     * Starts an import in review. One left in review before is thrown away, since only the newest is reviewed.
     *
     * @throws ImportRowsError
     */
    public static function start(Runlight $rl, string $site, mixed $source): array
    {
        if (!is_string($source) || !in_array($source, self::SOURCES, true)) {
            $named = $source === null || $source instanceof Undefined ? '' : Js::string($source);
            throw new ImportRowsError("Runlight cannot import from $named", 'import_source', ['source' => $named]);
        }
        foreach ($rl->store->imports($site) as $old) {
            if ($old['state'] === 'review') {
                $rl->store->deleteImport($site, $old['id']);
            }
        }
        $row = ['id' => Hash::randomId(), 'site' => $site, 'source' => $source, 'state' => 'review', 'createdAt' => $rl->now(), 'keptAt' => null];
        $rl->store->createImport($row);
        return $row;
    }

    /** A row as it was sent, checked, or null when it cannot be taken. */
    private static function readRow(mixed $raw): ?array
    {
        if (!$raw instanceof \stdClass) {
            return null;
        }
        $day = Js::get($raw, 'day');
        // A real date: the shape, and a day the month has. Year 0 is a leap year, as 2000 is.
        if (!is_string($day) || !preg_match(self::DAY, $day) || !checkdate((int) substr($day, 5, 2), (int) substr($day, 8, 2), ((int) substr($day, 0, 4)) ?: 2000)) {
            return null;
        }
        $dim = Js::get($raw, 'dim');
        if (!is_string($dim) || !in_array($dim, self::dims(), true)) {
            return null;
        }
        $value = Js::get($raw, 'value');
        $value = $value === null || $value instanceof Undefined ? '' : $value;
        if (!is_string($value) || Js::length($value) > 1000 || ($dim === '') !== ($value === '')) {
            return null;
        }
        $row = ['day' => $day, 'dim' => $dim, 'value' => $value];
        foreach (self::METRICS as $k) {
            $v = Js::get($raw, $k);
            $v = $v === null || $v instanceof Undefined ? 0 : $v;
            // A whole number as JSON writes one; 2.0 is whole too, as JavaScript reads it.
            if (is_float($v) && is_finite($v) && floor($v) === $v && abs($v) <= 1e12) {
                $v = (int) $v;
            }
            if (!is_int($v) || $v < 0 || $v > 1_000_000_000_000) {
                return null;
            }
            $row[$k] = $v;
        }
        return $row;
    }

    /**
     * Adds rows to an import in review, every day sent whole. A day is taken only when it comes before the
     * site's first visit here and before today, and no other import or built day has it; rows of other days
     * are left out, and their days counted as skipped.
     *
     * @return array{addedDays: int, skippedDays: int, rows: int}
     * @throws ImportRowsError
     */
    public static function addRows(Runlight $rl, string $site, array $import, mixed $raw): array
    {
        if ($import['state'] !== 'review') {
            throw new ImportRowsError('This import is kept already', 'import_kept');
        }
        if (!is_array($raw) || !array_is_list($raw) || count($raw) > self::MAX_ROWS) {
            throw new ImportRowsError('Send 0 to ' . self::MAX_ROWS . ' rows at a time', 'import_rows_bad', ['row' => '0']);
        }
        // Two rows for one value of one day are added together, as a day's rows are one total each.
        $rows = [];
        foreach ($raw as $i => $item) {
            $r = self::readRow($item);
            if ($r === null) {
                throw new ImportRowsError("Row $i is not a day's totals", 'import_rows_bad', ['row' => (string) $i]);
            }
            $key = "{$r['day']}\0{$r['dim']}\0{$r['value']}";
            if (isset($rows[$key])) {
                foreach (self::METRICS as $k) {
                    $rows[$key][$k] += $r[$k];
                }
            } else {
                $rows[$key] = $r;
            }
        }
        $timezone = $rl->site($site)['timezone'];
        $first = $rl->store->firstSeen($site);
        $today = Time::localDate($rl->now(), $timezone);
        $since = $first === null ? $today : Time::localDate((int) $first, $timezone);
        $until = strcmp($since, $today) < 0 ? $since : $today;
        $built = $rl->store->builtDays($site);
        $taken = $rl->store->importedDays($site);
        $days = array_values(array_unique(array_map(static fn (array $r): string => $r['day'], $rows)));
        sort($days, SORT_STRING);
        $keep = array_values(array_filter($days, static fn (string $day): bool => strcmp($day, $until) < 0 && !isset($built[$day]) && ($taken[$day] ?? $import['id']) === $import['id']));
        $kept = array_flip($keep);
        $chosen = array_values(array_filter($rows, static fn (array $r): bool => isset($kept[$r['day']])));
        $rl->store->putImportDays(
            $site,
            $import['id'],
            array_map(static fn (string $day): array => ['day' => $day, 'start' => Time::startOf($day, $timezone), 'end' => Time::startOf(Time::addDays($day, 1), $timezone)], $keep),
            $chosen,
        );
        return ['addedDays' => count($keep), 'skippedDays' => count($days) - count($keep), 'rows' => count($chosen)];
    }
}
