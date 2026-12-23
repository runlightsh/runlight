package runlight

import (
	"context"
	"errors"
	"fmt"
	"math"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

	"runlight.sh/go/internal/js"
)

// Store keeps Runlight's tables (all prefixed rl_, or another prefix) in a
// SQL database, so the database can be the app's own. It is the TypeScript
// SDK's SqlStore, and writes the same rows, so either can read the other's
// database.
type Store struct {
	db     Db
	prefix string

	mu    sync.Mutex
	ready bool

	// FunnelVisits is the most visits a funnel is counted over: 0 is FunnelVisits (100,000). Smaller in
	// tests, to try the cap.
	FunnelVisits int
}

// NewStore is a store over a Db: SQLite(db), Postgres(db), or MySQL(db).
// Its tables start with rl_, or with the prefix of a Db made by Prefixed.
func NewStore(db Db) *Store { return &Store{db: db, prefix: prefixOf(db)} }

// NewStoreWithPrefix is a store whose tables and indexes start with prefix
// in place of rl_, so two apps sharing one database each keep a set of
// their own: up to 32 letters, digits, and underscores, not starting with a
// digit. A Db that is already prefixed keeps its own.
func NewStoreWithPrefix(db Db, prefix string) (*Store, error) {
	if _, own := db.(*prefixedDb); !own && prefix != Prefix {
		prefixed, err := Prefixed(db, prefix)
		if err != nil {
			return nil, err
		}
		db = prefixed
	}
	return NewStore(db), nil
}

// Prefix is what the store's table and index names start with: rl_ unless
// it was given another.
func (s *Store) Prefix() string { return s.prefix }

// Tables are the store's tables as named in the database, for an app
// removing Runlight: each one by name, since another app's tables may well
// start with the same letters.
func (s *Store) Tables() []string {
	out := make([]string, len(Tables))
	for i, table := range Tables {
		out[i] = s.prefix + table
	}
	return out
}

// unnamed is a name as the database has it, under the store's prefix, as Runlight's SQL writes it, under rl_.
func (s *Store) unnamed(name string) string {
	if rest, ok := strings.CutPrefix(name, s.prefix); ok {
		return Prefix + rest
	}
	return name
}

// named is a table or index name as the database has it, under the store's prefix.
func (s *Store) named(name string) string {
	if rest, ok := strings.CutPrefix(name, Prefix); ok {
		return s.prefix + rest
	}
	return name
}

// DB is the database the store keeps its tables in.
func (s *Store) DB() Db { return s.db }

func (s *Store) dialect() string { return s.db.Dialect() }

func (s *Store) metered() bool {
	m, ok := as[Metered](s.db)
	return ok && m.Metered()
}

// Migrate creates the tables on first use. Safe to call any number of times.
func (s *Store) Migrate(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ready {
		return nil
	}
	create := func(db Db) error {
		// On Postgres an index on a big table takes a while to build, so the build may run past the
		// statement timeout, and goes CONCURRENTLY, so another process still serving keeps writing meanwhile.
		postgres := db.Dialect() == "postgres"
		if postgres {
			if err := db.Run(ctx, "SET statement_timeout = 0"); err != nil {
				return err
			}
			defer db.Run(context.WithoutCancel(ctx), "RESET statement_timeout")
		}
		return s.upgrade(ctx, db, postgres)
	}
	var err error
	if ex, ok := as[Exclusiver](s.db); ok {
		err = ex.Exclusive(ctx, create)
	} else {
		err = create(s.db)
	}
	if err == nil {
		s.ready = true
	}
	return err
}

var (
	createIndex        = regexp.MustCompile(`^CREATE (UNIQUE )?INDEX IF NOT EXISTS (\w+) ON (\w+)`)
	duplicateColumn    = regexp.MustCompile(`(?i)duplicate column|already exists`)
	createIndexIfNotEx = regexp.MustCompile(`^CREATE (UNIQUE )?INDEX IF NOT EXISTS`)
)

func (s *Store) upgrade(ctx context.Context, db Db, postgres bool) error {
	statements := schema(db.Dialect())
	if err := db.Run(ctx, statements[0]); err != nil {
		return err
	}
	found, err := db.All(ctx, `SELECT value FROM rl_meta WHERE "key" = 'schema'`)
	if err != nil {
		return err
	}
	from := float64(schemaVersion)
	if len(found) > 0 {
		from = js.Number(str(found[0]["value"]))
	}
	if postgres {
		// A concurrent build that was stopped leaves its index unusable; it goes, and is built again below.
		broken, err := db.All(ctx, `SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
           WHERE NOT i.indisvalid AND c.relname LIKE '`+strings.ReplaceAll(s.prefix, "_", `\_`)+`%' AND c.relnamespace = current_schema()::regnamespace`)
		if err != nil {
			return err
		}
		// The name comes back as the database has it, so it goes back under rl_ before the prefix is put on
		// again, which would otherwise be put on twice for a prefix that itself starts rl_, such as rl_wp_.
		for _, b := range broken {
			if err := db.Run(ctx, `DROP INDEX IF EXISTS "`+strings.ReplaceAll(s.unnamed(str(b["name"])), `"`, "")+`"`); err != nil {
				return err
			}
		}
	}
	for _, statement := range statements {
		index := createIndex.FindStringSubmatch(statement)
		if index != nil && db.Dialect() == "mysql" {
			// MySQL has no CREATE INDEX IF NOT EXISTS, so it is looked for first.
			there, err := db.All(ctx, `SELECT 1 AS there FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ? LIMIT 1`, s.named(index[3]), s.named(index[2]))
			if err != nil {
				return err
			}
			if len(there) == 0 {
				if err := db.Run(ctx, createIndexIfNotEx.ReplaceAllString(statement, "CREATE ${1}INDEX")); err != nil {
					return err
				}
			}
			continue
		}
		if postgres {
			statement = createIndexIfNotEx.ReplaceAllString(statement, "CREATE ${1}INDEX CONCURRENTLY IF NOT EXISTS")
		}
		if err := db.Run(ctx, statement); err != nil {
			return err
		}
	}
	// A column added by an upgrade that stopped before it recorded the new version is already there.
	addColumn := func(sql string) error {
		if err := db.Run(ctx, sql); err != nil && !duplicateColumn.MatchString(err.Error()) {
			return err
		}
		return nil
	}
	// Version 2: settings changed in the dashboard, kept apart from the ones in code.
	if from < 2 {
		if err := addColumn(`ALTER TABLE rl_sites ADD COLUMN overrides TEXT NOT NULL DEFAULT '{}'`); err != nil {
			return err
		}
	}
	if from < 4 {
		if err := db.Run(ctx, `DROP INDEX IF EXISTS rl_links_slug`); err != nil {
			return err
		}
	}
	// Version 10: tokens that may change one site's settings, for a hub.
	if from >= 8 && from < 10 {
		if err := addColumn(`ALTER TABLE rl_tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'read'`); err != nil {
			return err
		}
	}
	// Version 14: a primary key for the daily totals on MySQL and MariaDB, which some clusters and Drupal
	// ask of every table. MySQL can make one of its own (sql_generate_invisible_primary_key), so it is looked for.
	if db.Dialect() == "mysql" && from < 14 {
		there, err := db.All(ctx, `SELECT 1 AS there FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = 'PRIMARY' LIMIT 1`, s.named("rl_rollups"))
		if err != nil {
			return err
		}
		if len(there) == 0 {
			if err := db.Run(ctx, `ALTER TABLE rl_rollups ADD COLUMN id BIGINT AUTO_INCREMENT PRIMARY KEY`); err != nil {
				return err
			}
		}
	}
	// Written only when it changes, so a database opened read-only can still be read.
	if len(found) == 0 || str(found[0]["value"]) != strconv.Itoa(schemaVersion) {
		return db.Run(ctx, upsert(db.Dialect(), "rl_meta", []string{`"key"`, "value"}, []string{`"key"`}, []string{"value"}), "schema", strconv.Itoa(schemaVersion))
	}
	return nil
}

// Optimize keeps SQLite's planner statistics current, which it never
// gathers by itself. A sample of each index is enough, so this takes a few
// seconds at most even on a large database. Postgres gathers its own.
//
// With onlyWhenStale, only when there are none, or the events have more than
// doubled since they were gathered. Statistics gathered on a new, empty
// database say every table is empty, and a goal over a million visits then
// took a minute rather than milliseconds.
func (s *Store) Optimize(ctx context.Context, onlyWhenStale bool) {
	if s.dialect() != "sqlite" {
		return
	}
	// Statistics only help; a failure here never stops the app.
	top, err := s.db.All(ctx, `SELECT MAX(id) AS n FROM rl_events`)
	if err != nil {
		return
	}
	events := int64(0)
	if len(top) > 0 {
		events = numInt(top[0]["n"])
	}
	if onlyWhenStale {
		seen, err := s.db.All(ctx, `SELECT value FROM rl_meta WHERE "key" = 'statistics_events'`)
		if err != nil {
			return
		}
		gathered, err := s.db.All(ctx, `SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'`)
		if err != nil {
			return
		}
		if len(seen) > 0 && len(gathered) > 0 {
			then, err := strconv.ParseFloat(strings.TrimSpace(str(seen[0]["value"])), 64)
			if err == nil && !math.IsInf(then, 0) && !math.IsNaN(then) && !(float64(events) > 2*then && float64(events)-then >= 1000) {
				return
			}
		}
	}
	// Some hosted SQLite services refuse these, and gather statistics themselves.
	if s.db.Run(ctx, "PRAGMA analysis_limit = 1000") == nil {
		_ = s.db.Run(ctx, "ANALYZE")
	}
	// Noted even when refused, so a service that refuses is not asked again until the events double.
	_ = s.db.Run(ctx, upsert(s.dialect(), "rl_meta", []string{`"key"`, "value"}, []string{`"key"`}, []string{"value"}), "statistics_events", strconv.FormatInt(events, 10))
}

// Close closes the database, when it has a Close.
func (s *Store) Close() error {
	if c, ok := s.db.(interface{ Close() error }); ok {
		return c.Close()
	}
	return nil
}

// changed is how many rows an UPDATE or DELETE of rows with an id matched.
func (s *Store) changed(ctx context.Context, sql string, params ...any) (int64, error) {
	if a, ok := as[Affecter](s.db); ok {
		return a.Affected(ctx, sql, params...)
	}
	rows, err := s.db.All(ctx, sql+" RETURNING id", params...)
	return int64(len(rows)), err
}

// Transaction runs fn with a store whose every query is in one transaction.
func (s *Store) Transaction(ctx context.Context, fn func(*Store) error) error {
	if t, ok := as[Transactor](s.db); ok {
		return t.Transaction(ctx, func(db Db) error { return fn(&Store{db: db, prefix: s.prefix, ready: true}) })
	}
	if err := s.db.Run(ctx, "BEGIN"); err != nil {
		return err
	}
	// Rolled back whichever way fn ends: an error, a panic, a COMMIT that failed, or a request that went away.
	committed := false
	defer func() {
		if !committed {
			_ = s.db.Run(context.WithoutCancel(ctx), "ROLLBACK")
		}
	}()
	if err := fn(s); err != nil {
		return err
	}
	if err := s.db.Run(ctx, "COMMIT"); err != nil {
		return err
	}
	committed = true
	return nil
}

// Sites

// UpsertSite records a site set in code. Unchanged sites are left alone, so
// starting needs no write and a read-only database still opens.
func (s *Store) UpsertSite(ctx context.Context, site SiteRow, now int64) error {
	rows, err := s.db.All(ctx, `SELECT name, hostnames, timezone FROM rl_sites WHERE id = ?`, site.ID)
	if err != nil {
		return err
	}
	hostnames := js.Stringify(site.Hostnames)
	if len(rows) > 0 && str(rows[0]["name"]) == site.Name && str(rows[0]["hostnames"]) == hostnames && str(rows[0]["timezone"]) == site.Timezone {
		return nil
	}
	return s.db.Run(ctx, upsert(s.dialect(), "rl_sites", []string{"id", "name", "hostnames", "timezone", "created_at"}, []string{"id"}, []string{"name", "hostnames", "timezone"}),
		site.ID, site.Name, hostnames, site.Timezone, now)
}

// SiteOverrides are the settings changed in the dashboard, by site. They win
// over the ones in code.
func (s *Store) SiteOverrides(ctx context.Context) (map[string]*js.Object, []string, error) {
	rows, err := s.db.All(ctx, `SELECT id, overrides FROM rl_sites`)
	if err != nil {
		return nil, nil, err
	}
	out := map[string]*js.Object{}
	order := []string{}
	for _, row := range rows {
		id := str(row["id"])
		parsed, err := js.Parse(str(row["overrides"]))
		o, ok := parsed.(*js.Object)
		if err != nil || !ok {
			o = &js.Object{}
		}
		if _, seen := out[id]; !seen {
			order = append(order, id)
		}
		out[id] = o
	}
	return out, order, nil
}

// DeleteSite deletes a site and everything recorded for it. Its events and
// visits go a day at a time first, so a big site does not hold the database
// for minutes, and what is left goes in one transaction.
func (s *Store) DeleteSite(ctx context.Context, id string) error {
	piece := int64(pieceMs)
	if s.metered() {
		piece = 30 * pieceMs
	}
	for _, t := range [][2]string{{"rl_events", "ts"}, {"rl_sessions", "started_at"}} {
		// A piece at a time from the oldest row, skipping straight over stretches with none.
		from, err := s.oldest(ctx, t[0], t[1], id, nil)
		for ; err == nil && from != nil; from, err = s.oldest(ctx, t[0], t[1], id, i64(*from+piece)) {
			if err := s.db.Run(ctx, fmt.Sprintf(`DELETE FROM %s WHERE site = ? AND %s < ?`, t[0], t[1]), id, *from+piece); err != nil {
				return err
			}
			runtime.Gosched()
		}
		if err != nil {
			return err
		}
	}
	return s.Transaction(ctx, func(store *Store) error {
		for _, table := range []string{"rl_events", "rl_sessions", "rl_vitals", "rl_links", "rl_link_domains", "rl_shares", "rl_goals", "rl_funnels", "rl_reports", "rl_tokens", "rl_rollups", "rl_rollup_days", "rl_import_days", "rl_imports", "rl_sites"} {
			col := "site"
			if table == "rl_sites" {
				col = "id"
			}
			if err := store.db.Run(ctx, fmt.Sprintf(`DELETE FROM %s WHERE %s = ?`, table, col), id); err != nil {
				return err
			}
		}
		return nil
	})
}

// oldest is when a site's oldest row at or after from is (nil from: any), or nil when there is none.
func (s *Store) oldest(ctx context.Context, table, col, site string, from *int64) (*int64, error) {
	var rows []Row
	var err error
	if from == nil {
		rows, err = s.db.All(ctx, fmt.Sprintf(`SELECT MIN(%s) AS t FROM %s WHERE site = ?`, col, table), site)
	} else {
		rows, err = s.db.All(ctx, fmt.Sprintf(`SELECT MIN(%s) AS t FROM %s WHERE site = ? AND %s >= ?`, col, table, col), site, *from)
	}
	if err != nil || len(rows) == 0 || rows[0]["t"] == nil {
		return nil, err
	}
	return i64(numInt(rows[0]["t"])), nil
}

// DropBefore deletes a site's visits and events from before a time, for its retention setting.
func (s *Store) DropBefore(ctx context.Context, site string, ts int64) error {
	// A day at a time from the oldest, each its own short transaction, so a long history goes without
	// holding the database for minutes. Stretches with nothing in them are skipped, so one stray old row
	// does not cost a piece for every day since.
	piece := int64(pieceMs)
	if s.metered() {
		piece = 30 * pieceMs
	}
	next := func(at *int64) (*int64, error) {
		a, err := s.oldest(ctx, "rl_sessions", "started_at", site, at)
		if err != nil {
			return nil, err
		}
		b, err := s.oldest(ctx, "rl_events", "ts", site, at)
		if err != nil {
			return nil, err
		}
		var found *int64
		for _, t := range []*int64{a, b} {
			if t != nil && (found == nil || *t < *found) {
				found = t
			}
		}
		if found == nil {
			return nil, nil
		}
		if at != nil && *at > *found {
			return at, nil
		}
		return found, nil
	}
	from, err := next(nil)
	for ; err == nil && from != nil && *from < ts; from, err = next(i64(min(*from+piece, ts))) {
		to := min(*from+piece, ts)
		f := *from
		err = s.Transaction(ctx, func(store *Store) error {
			// A visit's events go with it, even ones after the cutoff, so nothing is left without its visit.
			// They come after it starts and within EventTailMs, so the time bounds let the (site, ts) index find them.
			if err := store.db.Run(ctx, `DELETE FROM rl_events WHERE site = ? AND ts >= ? AND ts < ? AND session IN (SELECT id FROM rl_sessions WHERE site = ? AND started_at >= ? AND started_at < ?)`,
				site, f, to+EventTailMs, site, f, to); err != nil {
				return err
			}
			if err := store.db.Run(ctx, `DELETE FROM rl_events WHERE site = ? AND ts < ?`, site, to); err != nil {
				return err
			}
			if err := store.db.Run(ctx, `DELETE FROM rl_vitals WHERE site = ? AND ts < ?`, site, to); err != nil {
				return err
			}
			return store.db.Run(ctx, `DELETE FROM rl_sessions WHERE site = ? AND started_at < ?`, site, to)
		})
		if err != nil {
			return err
		}
		runtime.Gosched()
	}
	if err != nil {
		return err
	}
	// Vitals go by their own time, whether or not a visit that old was left to find above.
	if err := s.db.Run(ctx, `DELETE FROM rl_vitals WHERE site = ? AND ts < ?`, site, ts); err != nil {
		return err
	}
	// A day that lost any of its visits is built again later, from what is left.
	if err := s.ClearRollups(ctx, site, RollupRange{Before: &ts}); err != nil {
		return err
	}
	// Imported days go as visits do, and an import left with none goes too.
	old, err := s.db.All(ctx, `SELECT day, import_id FROM rl_import_days WHERE site = ? AND start_at < ?`, site, ts)
	if err != nil {
		return err
	}
	for _, row := range old {
		day := str(row["day"])
		if err := s.Transaction(ctx, func(store *Store) error {
			for _, table := range []string{"rl_rollups", "rl_rollup_days", "rl_import_days"} {
				if err := store.db.Run(ctx, `DELETE FROM `+table+` WHERE site = ? AND day = ?`, site, day); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return err
		}
	}
	return s.db.Run(ctx, `DELETE FROM rl_imports WHERE site = ? AND id NOT IN (SELECT import_id FROM rl_import_days WHERE site = ?)`, site, site)
}

// DropOrphans deletes a site's events from from on whose visit no longer exists, a day at a time.
func (s *Store) DropOrphans(ctx context.Context, site string, from, until int64) error {
	piece := int64(pieceMs)
	if s.metered() {
		piece = 30 * pieceMs
	}
	at, err := s.oldest(ctx, "rl_events", "ts", site, &from)
	for ; err == nil && at != nil && *at < until; at, err = s.oldest(ctx, "rl_events", "ts", site, i64(*at+piece)) {
		if err := s.db.Run(ctx, `DELETE FROM rl_events WHERE site = ? AND ts >= ? AND ts < ? AND session <> '' AND NOT EXISTS (SELECT 1 FROM rl_sessions s WHERE s.id = rl_events.session)`,
			site, *at, *at+piece); err != nil {
			return err
		}
		runtime.Gosched()
	}
	if err != nil {
		return err
	}
	// Vitals whose visit is gone go too, a piece at a time like the events.
	at, err = s.oldest(ctx, "rl_vitals", "ts", site, &from)
	for ; err == nil && at != nil && *at < until; at, err = s.oldest(ctx, "rl_vitals", "ts", site, i64(*at+piece)) {
		if err := s.db.Run(ctx, `DELETE FROM rl_vitals WHERE site = ? AND ts >= ? AND ts < ? AND session <> '' AND NOT EXISTS (SELECT 1 FROM rl_sessions s WHERE s.id = rl_vitals.session)`,
			site, *at, *at+piece); err != nil {
			return err
		}
		runtime.Gosched()
	}
	return err
}

// Imported daily totals

func importRow(r Row) ImportRow {
	row := ImportRow{ID: str(r["id"]), Site: str(r["site"]), Source: str(r["source"]), State: "review", CreatedAt: numInt(r["created_at"])}
	if str(r["state"]) == "kept" {
		row.State = "kept"
	}
	if r["kept_at"] != nil {
		row.KeptAt = i64(numInt(r["kept_at"]))
	}
	return row
}

// CreateImport records a new import.
func (s *Store) CreateImport(ctx context.Context, row ImportRow) error {
	var kept any
	if row.KeptAt != nil {
		kept = *row.KeptAt
	}
	return s.db.Run(ctx, `INSERT INTO rl_imports (id, site, source, state, created_at, kept_at) VALUES (?, ?, ?, ?, ?, ?)`,
		row.ID, row.Site, row.Source, row.State, row.CreatedAt, kept)
}

// Imports are a site's imports, newest first.
func (s *Store) Imports(ctx context.Context, site string) ([]ImportRow, error) {
	rows, err := s.db.All(ctx, `SELECT * FROM rl_imports WHERE site = ? ORDER BY created_at DESC, id DESC`, site)
	if err != nil {
		return nil, err
	}
	out := make([]ImportRow, len(rows))
	for i, r := range rows {
		out[i] = importRow(r)
	}
	return out, nil
}

// ImportByID is one of a site's imports, or nil.
func (s *Store) ImportByID(ctx context.Context, site, id string) (*ImportRow, error) {
	rows, err := s.db.All(ctx, `SELECT * FROM rl_imports WHERE site = ? AND id = ?`, site, id)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	row := importRow(rows[0])
	return &row, nil
}

// BuiltDays are the days of a site marked built, from its visits or a kept import.
func (s *Store) BuiltDays(ctx context.Context, site string) (map[string]bool, error) {
	rows, err := s.db.All(ctx, `SELECT day FROM rl_rollup_days WHERE site = ?`, site)
	if err != nil {
		return nil, err
	}
	out := map[string]bool{}
	for _, r := range rows {
		out[str(r["day"])] = true
	}
	return out, nil
}

// ImportedDays are the days each import of a site holds, so a new one takes none of them.
func (s *Store) ImportedDays(ctx context.Context, site string) (map[string]string, error) {
	rows, err := s.db.All(ctx, `SELECT day, import_id FROM rl_import_days WHERE site = ?`, site)
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, r := range rows {
		out[str(r["day"])] = str(r["import_id"])
	}
	return out, nil
}

// ImportDay is a day an import holds, and when it begins and ends.
type ImportDay struct {
	Day        string
	Start, End int64
}

// PutImportDays writes the days of an import, each whole: what the import had
// for a day before is replaced, so sending a day again does no harm. The rows
// wait without a built mark until the import is kept.
func (s *Store) PutImportDays(ctx context.Context, site, id string, days []ImportDay, rows []ImportedRollup) error {
	return s.Transaction(ctx, func(store *Store) error {
		db := store.db
		for _, d := range days {
			if err := db.Run(ctx, `DELETE FROM rl_rollups WHERE site = ? AND day = ?`, site, d.Day); err != nil {
				return err
			}
			if err := db.Run(ctx, `DELETE FROM rl_import_days WHERE site = ? AND day = ?`, site, d.Day); err != nil {
				return err
			}
			if err := db.Run(ctx, `INSERT INTO rl_import_days (site, day, import_id, start_at, end_at) VALUES (?, ?, ?, ?, ?)`, site, d.Day, id, d.Start, d.End); err != nil {
				return err
			}
		}
		const cols = "(site, day, dim, value, visitors, visits, pageviews, bounced, duration, engaged, views, scroll_sum, scroll_n, events)"
		each := maxParams / 14
		for i := 0; i < len(rows); i += each {
			piece := rows[i:min(i+each, len(rows))]
			marks := make([]string, len(piece))
			params := make([]any, 0, len(piece)*14)
			for j, r := range piece {
				marks[j] = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
				params = append(params, site, r.Day, r.Dim, r.Value, r.Visitors, r.Visits, r.Pageviews, r.Bounced, r.Duration, r.Engaged, r.Views, r.ScrollSum, r.ScrollN, r.Events)
			}
			if err := db.Run(ctx, `INSERT INTO rl_rollups `+cols+` VALUES `+strings.Join(marks, ", "), params...); err != nil {
				return err
			}
		}
		return nil
	})
}

// KeepImport marks an import's days built, so every report reads them from now on.
func (s *Store) KeepImport(ctx context.Context, site, id string, now int64) error {
	return s.Transaction(ctx, func(store *Store) error {
		db := store.db
		if err := db.Run(ctx, `DELETE FROM rl_rollup_days WHERE site = ? AND day IN (SELECT day FROM rl_import_days WHERE site = ? AND import_id = ?)`, site, site, id); err != nil {
			return err
		}
		if err := db.Run(ctx, `INSERT INTO rl_rollup_days (site, day, start_at, end_at) SELECT site, day, start_at, end_at FROM rl_import_days WHERE site = ? AND import_id = ?`, site, id); err != nil {
			return err
		}
		return db.Run(ctx, `UPDATE rl_imports SET state = 'kept', kept_at = ? WHERE site = ? AND id = ?`, now, site, id)
	})
}

// DeleteImport takes an import away, in review or kept: its rows, its built
// marks, its days, and itself.
func (s *Store) DeleteImport(ctx context.Context, site, id string) error {
	rows, err := s.db.All(ctx, `SELECT day FROM rl_import_days WHERE site = ? AND import_id = ?`, site, id)
	if err != nil {
		return err
	}
	// The days stop counting as built first, so a stop part way never leaves a day marked built without its rows.
	if err := s.db.Run(ctx, `DELETE FROM rl_rollup_days WHERE site = ? AND day IN (SELECT day FROM rl_import_days WHERE site = ? AND import_id = ?)`, site, site, id); err != nil {
		return err
	}
	for i := 0; i < len(rows); i += 20 {
		piece := rows[i:min(i+20, len(rows))]
		if err := s.Transaction(ctx, func(store *Store) error {
			for _, r := range piece {
				day := str(r["day"])
				if err := store.db.Run(ctx, `DELETE FROM rl_rollups WHERE site = ? AND day = ?`, site, day); err != nil {
					return err
				}
				if err := store.db.Run(ctx, `DELETE FROM rl_import_days WHERE site = ? AND day = ?`, site, day); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return err
		}
		runtime.Gosched()
	}
	return s.db.Run(ctx, `DELETE FROM rl_imports WHERE site = ? AND id = ?`, site, id)
}

// ImportTotals are an import's first and last day, how many days, and its
// visitors, visits, and pageviews, by month too.
func (s *Store) ImportTotals(ctx context.Context, site, id string) (ImportTotals, error) {
	rows, err := s.db.All(ctx, `SELECT d.day AS day, r.visitors AS visitors, r.visits AS visits, r.pageviews AS pageviews
       FROM rl_import_days d LEFT JOIN rl_rollups r ON r.site = d.site AND r.day = d.day AND r.dim = '' AND r.value = ''
       WHERE d.site = ? AND d.import_id = ? ORDER BY d.day`, site, id)
	out := ImportTotals{Months: []ImportMonth{}}
	if err != nil {
		return out, err
	}
	for _, row := range rows {
		day := str(row["day"])
		month := day[:min(7, len(day))]
		if n := len(out.Months); n == 0 || out.Months[n-1].Month != month {
			out.Months = append(out.Months, ImportMonth{Month: month})
		}
		m := &out.Months[len(out.Months)-1]
		visitors, visits, pageviews := numInt(row["visitors"]), numInt(row["visits"]), numInt(row["pageviews"])
		m.Visitors += visitors
		m.Visits += visits
		m.Pageviews += pageviews
		out.Visitors += visitors
		out.Visits += visits
		out.Pageviews += pageviews
	}
	if len(rows) > 0 {
		out.From, out.To = str(rows[0]["day"]), str(rows[len(rows)-1]["day"])
	}
	out.Days = int64(len(rows))
	return out, nil
}

// Daily rollups

// BuildRollupDay adds up one local day of a site: totals, each visit
// dimension, and pages. A visit belongs to the day it started. Visitor ids
// change every day, so the days of a range add up to exactly what counting
// the range would give.
func (s *Store) BuildRollupDay(ctx context.Context, site, day string, start, end int64) error {
	// A day with no visits still gets its row of zeros, so it counts as built.
	sums := "COUNT(DISTINCT s.visitor), COUNT(*), COALESCE(SUM(s.pageviews), 0), COALESCE(SUM(CASE WHEN " + bounce + " THEN 1 ELSE 0 END), 0), COALESCE(SUM(" + duration + "), 0)"
	cols := "(site, day, dim, value, visitors, visits, pageviews, bounced, duration)"
	// Each piece names its own site and day, as text, so Postgres knows their type inside a UNION.
	dialect := s.dialect()
	head := asText(dialect, "?") + ", " + asText(dialect, "?")
	quarter := div(dialect, "s.started_at", 900000)
	// The day's totals, each visit dimension, and the heatmap's quarter hours (counted as hourly() counts
	// them: every visit that started), in one statement over the day's visits.
	pieces := []string{"SELECT " + head + ", '', '', " + sums + " FROM v s"}
	for _, d := range sessionDimensions {
		pieces = append(pieces, fmt.Sprintf("SELECT %s, '%s', s.%s, %s FROM v s WHERE s.%s <> '' GROUP BY s.%s", head, d[0], d[1], sums, d[1], d[1]))
	}
	pieces = append(pieces, "SELECT "+head+", 'quarter', "+asText(dialect, quarter)+", COUNT(DISTINCT s.visitor), COUNT(*), COALESCE(SUM(s.pageviews), 0), COALESCE(SUM(CASE WHEN "+bounce+" THEN 1 ELSE 0 END), 0), 0 FROM v s GROUP BY "+asText(dialect, quarter))
	// Pages and events, from the rows of the day's visits. The time bounds let the (site, kind, ts) index
	// find them; a visit's last row comes at most EventTailMs after it starts.
	ofDay := func(kind string) string {
		return `FROM rl_events e JOIN rl_sessions s ON s.id = e.session
       WHERE e.site = ? AND e.kind = '` + kind + `' AND e.ts >= ? AND e.ts < ? AND s.started_at >= ? AND s.started_at < ? AND ` + isVisit
	}
	window := []any{site, start, end + EventTailMs, start, end}
	return s.Transaction(ctx, func(store *Store) error {
		db := store.db
		// MySQL keys a day's rows by no unique key, since a path is longer than its keys allow, so two processes
		// building one day could each add its rows. There the day is marked first: the second waits on that
		// mark until the first commits, then fails, and the day counts as built elsewhere. Elsewhere the rows'
		// own key refuses a second set, and a database without transactions (D1) must not mark a day first.
		if dialect == "mysql" {
			if err := db.Run(ctx, `DELETE FROM rl_rollup_days WHERE site = ? AND day = ?`, site, day); err != nil {
				return err
			}
			if err := db.Run(ctx, `INSERT INTO rl_rollup_days (site, day, start_at, end_at) VALUES (?, ?, ?, ?)`, site, day, start, end); err != nil {
				return err
			}
		}
		if err := db.Run(ctx, `DELETE FROM rl_rollups WHERE site = ? AND day = ?`, site, day); err != nil {
			return err
		}
		params := []any{site, start, end}
		for range pieces {
			params = append(params, site, day)
		}
		// The WITH goes after INSERT INTO, the one place every database takes it.
		if err := db.Run(ctx, `INSERT INTO rl_rollups `+cols+`
         WITH v AS (SELECT * FROM rl_sessions s WHERE s.site = ? AND s.started_at >= ? AND s.started_at < ? AND `+isVisit+`)
         `+strings.Join(pieces, " UNION ALL "), params...); err != nil {
			return err
		}
		// A page's engaged time and scroll come per pageview first (its time added up, its deepest scroll),
		// as the raw report counts them.
		if err := db.Run(ctx, `INSERT INTO rl_rollups (site, day, dim, value, visitors, visits, pageviews, views, engaged, scroll_sum, scroll_n)
         SELECT ?, ?, 'page', p.value, p.visitors, p.visits, p.pageviews, p.views, COALESCE(t.engaged, 0), COALESCE(t.scroll_sum, 0), COALESCE(t.scroll_n, 0)
         FROM (SELECT e.path AS value, COUNT(DISTINCT e.visitor) AS visitors, COUNT(DISTINCT e.session) AS visits, COUNT(*) AS pageviews, `+liveViews+` AS views
               `+ofDay("pageview")+` GROUP BY e.path) p
         LEFT JOIN (SELECT value, SUM(total) AS engaged, SUM(deepest) AS scroll_sum, COUNT(deepest) AS scroll_n FROM (
               SELECT e.path AS value, SUM(e.engaged_ms) AS total, MAX(e.scroll) AS deepest `+ofDay("engagement")+` GROUP BY e.path, e.pageview) x
               GROUP BY value) t ON t.value = p.value`,
			append(append([]any{site, day}, window...), window...)...); err != nil {
			return err
		}
		if err := db.Run(ctx, `INSERT INTO rl_rollups (site, day, dim, value, visitors, events)
         SELECT ?, ?, 'event', e.name, COUNT(DISTINCT e.visitor), COUNT(*) `+ofDay("event")+` GROUP BY e.name`,
			append([]any{site, day}, window...)...); err != nil {
			return err
		}
		if dialect == "mysql" {
			return nil
		}
		if err := db.Run(ctx, `DELETE FROM rl_rollup_days WHERE site = ? AND day = ?`, site, day); err != nil {
			return err
		}
		return db.Run(ctx, `INSERT INTO rl_rollup_days (site, day, start_at, end_at) VALUES (?, ?, ?, ?)`, site, day, start, end)
	})
}

// RollupDays are the days of a site already built.
func (s *Store) RollupDays(ctx context.Context, site string) (map[string]bool, error) {
	// An imported day, kept or in review, is never built from visits, which would replace its totals.
	rows, err := s.db.All(ctx, `SELECT day FROM rl_rollup_days WHERE site = ? UNION SELECT day FROM rl_import_days WHERE site = ?`, site, site)
	if err != nil {
		return nil, err
	}
	out := map[string]bool{}
	for _, r := range rows {
		out[str(r["day"])] = true
	}
	return out, nil
}

// RollupRange picks the built days to forget: before a time, or touching a
// stretch from From to To. Neither is every day.
type RollupRange struct {
	Before *int64
	From   *int64
	To     *int64
}

// ClearRollups forgets built days, all of a site's or those touching a
// stretch of time, so they are built again.
func (s *Store) ClearRollups(ctx context.Context, site string, r RollupRange) error {
	where := "site = ?"
	params := []any{site}
	if r.Before != nil {
		where += " AND start_at < ?"
		params = append(params, *r.Before)
	} else if r.From != nil && r.To != nil {
		where += " AND start_at < ? AND end_at > ?"
		params = append(params, *r.To, *r.From)
	}
	// Imported days have no visits to be built again from, so they stay; retention deletes them (DropBefore).
	where += " AND day NOT IN (SELECT day FROM rl_import_days WHERE site = ?)"
	params = append(params, site)
	rows, err := s.db.All(ctx, `SELECT day FROM rl_rollup_days WHERE `+where, params...)
	if err != nil {
		return err
	}
	// The days stop counting as built first, so if this stops part way, no day is left marked built
	// without its rows. Another process may build a day between the two deletes, so its mark goes again
	// after its rows: the day is then simply built once more.
	if err := s.db.Run(ctx, `DELETE FROM rl_rollup_days WHERE `+where, params...); err != nil {
		return err
	}
	for _, r := range rows {
		day := str(r["day"])
		if err := s.db.Run(ctx, `DELETE FROM rl_rollups WHERE site = ? AND day = ?`, site, day); err != nil {
			return err
		}
		if err := s.db.Run(ctx, `DELETE FROM rl_rollup_days WHERE site = ? AND day = ?`, site, day); err != nil {
			return err
		}
	}
	return nil
}

type builtDay struct {
	day        string
	start, end int64
}

type rollupPlan struct {
	days []builtDay
	rest [][2]int64
}

// rollupPlan is how to answer a range from rollups: the built days that lie
// wholly inside it, and the stretches left over, which are read from the
// visits as usual. Nil when no built day helps.
func (s *Store) rollupPlan(ctx context.Context, site string, filters []Filter, from, to int64) (*rollupPlan, error) {
	if len(filters) > 0 {
		return nil, nil
	}
	rows, err := s.db.All(ctx, `SELECT day, start_at, end_at FROM rl_rollup_days WHERE site = ? AND start_at >= ? AND end_at <= ? ORDER BY start_at`, site, from, to)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	plan := &rollupPlan{}
	for _, r := range rows {
		plan.days = append(plan.days, builtDay{str(r["day"]), numInt(r["start_at"]), numInt(r["end_at"])})
	}
	at := from
	for _, d := range plan.days {
		if d.start > at {
			plan.rest = append(plan.rest, [2]int64{at, d.start})
		}
		at = max(at, d.end)
	}
	if at < to {
		plan.rest = append(plan.rest, [2]int64{at, to})
	}
	return plan, nil
}

// within is SQL for "a visit that started in one of these stretches".
func within(rest [][2]int64) sqlPart {
	if len(rest) == 0 {
		return sqlPart{"1 = 0", nil}
	}
	parts := make([]string, len(rest))
	params := []any{}
	for i, r := range rest {
		parts[i] = "(s.started_at >= ? AND s.started_at < ?)"
		params = append(params, r[0], r[1])
	}
	return sqlPart{"(" + strings.Join(parts, " OR ") + ")", params}
}

// jsRound is Math.round of a ratio, as a whole number.
func jsRound(x float64) int64 { return int64(js.Round(x)) }

// round2 is Math.round(x * 100) / 100.
func round2(x float64) float64 { return js.Round(x*100) / 100 }

// rolledBreakdown is a breakdown of a visit dimension or of pages from
// rollups and the visits left over, merged, sorted, and cut to the page
// asked for by the database.
func (s *Store) rolledBreakdown(ctx context.Context, query Query, dimension string, limit, offset int) ([]BreakdownRow, bool, error) {
	page := dimension == "page"
	event := dimension == "event"
	if !page && !event && !IsSessionDimension(dimension) {
		return nil, false, nil
	}
	if len(query.Filters) > 0 {
		return nil, false, nil
	}
	// Pages and events always go this way without filters, so a range gives the same answer whether its days are built or not.
	plan, err := s.rollupPlan(ctx, query.Site, query.Filters, query.From, query.To)
	if err != nil {
		return nil, false, err
	}
	if plan == nil {
		if !page && !event {
			return nil, false, nil
		}
		plan = &rollupPlan{rest: [][2]int64{{query.From, query.To}}}
	}
	// Each source adds up its own rows by value, and the database adds the sources together, sorts them,
	// and cuts them to the page asked for, so no more than that page is ever read into memory.
	part := func(value string, counted map[string]string) string {
		cols := make([]string, len(rollColumns))
		for i, c := range rollColumns {
			sum := counted[c]
			if sum == "" {
				sum = "0"
			}
			cols[i] = sum + " AS " + c
		}
		return value + " AS value, " + strings.Join(cols, ", ")
	}
	parts := []string{}
	params := []any{}
	if len(plan.days) > 0 {
		parts = append(parts, `SELECT value, `+strings.Join(rollColumns, ", ")+` FROM rl_rollups WHERE site = ? AND dim = ? AND day IN (`+builtDays+`)`)
		params = append(params, query.Site, dimension, query.Site, query.From, query.To)
	}
	w := within(plan.rest)
	// A visit's pageviews and events belong to the day it started, as in the rollups.
	// Bounded by time as well, so the events index finds them (see BuildRollupDay).
	var lo, hi int64
	for i, r := range plan.rest {
		if i == 0 {
			lo, hi = r[0], r[1]
		}
		lo, hi = min(lo, r[0]), max(hi, r[1])
	}
	hi += EventTailMs
	ofRest := func(kind string) string {
		return `FROM ` + eventKindTable(s.dialect()) + ` CROSS JOIN rl_sessions s WHERE s.id = e.session AND e.site = ? AND e.kind = '` + kind + `' AND e.ts >= ? AND e.ts < ? AND ` + isVisit + ` AND ` + w.sql
	}
	at := append([]any{query.Site, lo, hi}, w.params...)
	if len(plan.rest) > 0 {
		switch {
		case page:
			parts = append(parts, `SELECT `+part("e.path", map[string]string{"visitors": "COUNT(DISTINCT e.visitor)", "pageviews": "COUNT(*)", "views": liveViews})+` `+ofRest("pageview")+` GROUP BY e.path`)
			params = append(params, at...)
		case event:
			parts = append(parts, `SELECT `+part("e.name", map[string]string{"visitors": "COUNT(DISTINCT e.visitor)", "events": "COUNT(*)"})+` `+ofRest("event")+` GROUP BY e.name`)
			params = append(params, at...)
		default:
			col := "s." + sessionColumn(dimension)
			counted := map[string]string{"visitors": "COUNT(DISTINCT s.visitor)", "visits": "COUNT(*)", "pageviews": "SUM(s.pageviews)",
				"bounced": "SUM(CASE WHEN " + bounce + " THEN 1 ELSE 0 END)", "duration": "SUM(" + duration + ")"}
			parts = append(parts, `SELECT `+part(col, counted)+` FROM rl_sessions s WHERE s.site = ? AND `+isVisit+` AND `+w.sql+` AND `+col+` <> '' GROUP BY `+col)
			params = append(append(params, query.Site), w.params...)
		}
	}
	entryExit := dimension == "entry" || dimension == "exit"
	order := "n_visitors DESC, n_visits DESC"
	switch {
	case entryExit:
		order = "n_visits DESC"
	case event:
		order = "n_visitors DESC, n_events DESC"
	case page:
		order = "n_visitors DESC, n_pageviews DESC"
	}
	sums := make([]string, len(rollColumns))
	for i, c := range rollColumns {
		sums[i] = "SUM(" + c + ") AS n_" + c
	}
	named := "WHERE value <> ''"
	if event {
		named = ""
	}
	rows, err := s.db.All(ctx, `SELECT value, `+strings.Join(sums, ", ")+` FROM (`+strings.Join(parts, " UNION ALL ")+`) t
       `+named+` GROUP BY value ORDER BY `+order+`, value`+s.textOrder()+` LIMIT ? OFFSET ?`,
		append(params, int64(limit), int64(offset))...)
	if err != nil {
		return nil, false, err
	}
	// The engaged time and scroll of the pages on this page of the report, from the visits no built day holds.
	type more struct{ engaged, scrollSum, scrollN float64 }
	rest := map[string]*more{}
	if page && len(plan.rest) > 0 && len(rows) > 0 {
		// Engaged time is added up per pageview first.
		size := max(1, min(valuesPerQuery, maxParams-len(at)-4))
		for i := 0; i < len(rows); i += size {
			piece := rows[i:min(i+size, len(rows))]
			p := append([]any{}, at...)
			for _, row := range piece {
				p = append(p, str(row["value"]))
			}
			found, err := s.db.All(ctx, `SELECT value, SUM(total) AS engaged, SUM(deepest) AS scroll_sum, COUNT(deepest) AS scroll_n FROM (
                 SELECT e.path AS value, SUM(e.engaged_ms) AS total, MAX(e.scroll) AS deepest `+ofRest("engagement")+` AND e.path IN (`+placeholders(len(piece))+`)
                 GROUP BY e.path, e.pageview) t GROUP BY value`, p...)
			if err != nil {
				return nil, false, err
			}
			for _, row := range found {
				key := str(row["value"])
				into := rest[key]
				if into == nil {
					into = &more{}
					rest[key] = into
				}
				into.engaged += num(row["engaged"])
				into.scrollSum += num(row["scroll_sum"])
				into.scrollN += num(row["scroll_n"])
			}
		}
	}
	out := []BreakdownRow{}
	for _, row := range rows {
		value := str(row["value"])
		x := func(column string) float64 { return num(row["n_"+column]) }
		switch {
		case event:
			out = append(out, BreakdownRow{Value: value, Visitors: int64(x("visitors")), Events: i64(int64(x("events")))})
		case page:
			engaged, scrollSum, scrollN := x("engaged"), x("scroll_sum"), x("scroll_n")
			if m := rest[value]; m != nil {
				engaged, scrollSum, scrollN = engaged+m.engaged, scrollSum+m.scrollSum, scrollN+m.scrollN
			}
			// Over every pageview that could report its time, counting those that sent none (under a second) as none.
			r := BreakdownRow{Value: value, Visitors: int64(x("visitors")), Pageviews: i64(int64(x("pageviews"))), TimeOnPage: i64(0), ScrollDepth: i64(0)}
			if x("views") > 0 {
				r.TimeOnPage = i64(jsRound(engaged / x("views")))
			}
			if scrollN > 0 {
				r.ScrollDepth = i64(jsRound(scrollSum / scrollN))
			}
			out = append(out, r)
		default:
			visits := x("visits")
			r := BreakdownRow{Value: value, Visitors: int64(x("visitors")), Visits: i64(int64(visits)), BounceRate: f64(0)}
			if visits > 0 {
				r.BounceRate = f64(x("bounced") / visits)
			}
			if !entryExit {
				r.Pageviews = i64(int64(x("pageviews")))
				r.VisitDuration = i64(0)
				if visits > 0 {
					r.VisitDuration = i64(jsRound(x("duration") / visits))
				}
			}
			out = append(out, r)
		}
	}
	return out, true, nil
}

// rollColumns are the sums a rolled-up breakdown adds, in the order every part of it selects them.
var rollColumns = []string{"visitors", "visits", "pageviews", "bounced", "duration", "engaged", "views", "scroll_sum", "scroll_n", "events"}

func (s *Store) rolledStats(ctx context.Context, query Query) (*Stats, error) {
	plan, err := s.rollupPlan(ctx, query.Site, query.Filters, query.From, query.To)
	if err != nil || plan == nil {
		return nil, err
	}
	rolled, err := s.db.All(ctx, `SELECT SUM(visitors) AS visitors, SUM(visits) AS visits, SUM(pageviews) AS pageviews, SUM(bounced) AS bounced, SUM(duration) AS duration
       FROM rl_rollups WHERE site = ? AND dim = '' AND day IN (`+builtDays+`)`, query.Site, query.Site, query.From, query.To)
	if err != nil {
		return nil, err
	}
	w := within(plan.rest)
	raw, err := s.db.All(ctx, `SELECT COUNT(DISTINCT s.visitor) AS visitors, COUNT(*) AS visits, SUM(s.pageviews) AS pageviews,
         SUM(CASE WHEN `+bounce+` THEN 1 ELSE 0 END) AS bounced, SUM(`+duration+`) AS duration
       FROM rl_sessions s WHERE s.site = ? AND `+isVisit+` AND `+w.sql, append([]any{query.Site}, w.params...)...)
	if err != nil {
		return nil, err
	}
	add := func(k string) float64 {
		n := 0.0
		if len(rolled) > 0 {
			n += num(rolled[0][k])
		}
		if len(raw) > 0 {
			n += num(raw[0][k])
		}
		return n
	}
	return statsOf(add("visitors"), add("visits"), add("pageviews"), add("bounced"), add("duration")), nil
}

func statsOf(visitors, visits, pageviews, bounced, dur float64) *Stats {
	out := &Stats{Visitors: int64(visitors), Visits: int64(visits), Pageviews: int64(pageviews)}
	if visits > 0 {
		out.ViewsPerVisit = round2(pageviews / visits)
		out.BounceRate = bounced / visits
		out.VisitDuration = jsRound(dur / visits)
	}
	return out
}

// SetSiteOverrides records the settings changed in the dashboard for a site.
func (s *Store) SetSiteOverrides(ctx context.Context, id string, overrides *js.Object) error {
	return s.db.Run(ctx, `UPDATE rl_sites SET overrides = ? WHERE id = ?`, js.Stringify(overrides), id)
}

func nullableTime(rows []Row) *int64 {
	if len(rows) == 0 || rows[0]["t"] == nil {
		return nil
	}
	return i64(numInt(rows[0]["t"]))
}

// LastSeen is when the site last recorded a visit, or nil if it never has.
func (s *Store) LastSeen(ctx context.Context, site string) (*int64, error) {
	// One MAX for each kind, which every database reads from the end of its
	// (site, kind, ts) index. Asked for both kinds at once, MySQL read every
	// pageview and event of the site: 2 s on a million visits.
	rows, err := s.db.All(ctx, `SELECT MAX(t) AS t FROM (SELECT MAX(ts) AS t FROM rl_events WHERE site = ? AND kind = 'pageview'
       UNION ALL SELECT MAX(ts) AS t FROM rl_events WHERE site = ? AND kind = 'event') x`, site, site)
	return nullableTime(rows), err
}

// Sites are every site the store holds, by name then id.
func (s *Store) Sites(ctx context.Context) ([]SiteRow, error) {
	rows, err := s.db.All(ctx, `SELECT id, name, hostnames, timezone FROM rl_sites ORDER BY name, id`)
	if err != nil {
		return nil, err
	}
	out := []SiteRow{}
	for _, row := range rows {
		hostnames := []string{}
		if parsed, err := js.Parse(str(row["hostnames"])); err == nil {
			for _, h := range js.Arr(parsed) {
				hostnames = append(hostnames, js.String(h))
			}
		} else {
			return nil, err
		}
		out = append(out, SiteRow{ID: str(row["id"]), Name: str(row["name"]), Hostnames: hostnames, Timezone: str(row["timezone"])})
	}
	return out, nil
}

// Salts

// Salt is the salt for a day, made on first ask. Two racing callers agree on one.
func (s *Store) Salt(ctx context.Context, day, fresh string) (string, error) {
	if err := s.db.Run(ctx, upsert(s.dialect(), "rl_salts", []string{"day", "salt"}, []string{"day"}, nil), day, fresh); err != nil {
		return "", err
	}
	rows, err := s.db.All(ctx, `SELECT salt FROM rl_salts WHERE day = ?`, day)
	if err != nil {
		return "", err
	}
	if len(rows) == 0 || rows[0]["salt"] == nil {
		return fresh, nil
	}
	return str(rows[0]["salt"]), nil
}

// SaltIfExists is the salt for a day, or "" and false when there is none.
func (s *Store) SaltIfExists(ctx context.Context, day string) (string, bool, error) {
	rows, err := s.db.All(ctx, `SELECT salt FROM rl_salts WHERE day = ?`, day)
	if err != nil || len(rows) == 0 || rows[0]["salt"] == nil {
		return "", false, err
	}
	return str(rows[0]["salt"]), true, nil
}

// DropSaltsExcept deletes every salt but those of these days, so the hashes made with them can never be made again.
func (s *Store) DropSaltsExcept(ctx context.Context, days []string) error {
	// Never a day after the newest of these: a process whose clock is a moment behind must not delete the
	// salt another has just made for the day that began.
	params := make([]any, len(days), len(days)+1)
	newest := ""
	for i, d := range days {
		params[i] = d
		if d > newest {
			newest = d
		}
	}
	return s.db.Run(ctx, `DELETE FROM rl_salts WHERE day NOT IN (`+placeholders(len(days))+`) AND day < ?`, append(params, newest)...)
}

// VisitOpen is whether a visit to one of these sites that started in a stretch of time was still going at since.
func (s *Store) VisitOpen(ctx context.Context, sites []string, from, to, since int64) (bool, error) {
	// As many sites a statement as keep it under D1's 100.
	size := max(1, maxParams-3)
	for i := 0; i < len(sites); i += size {
		piece := sites[i:min(i+size, len(sites))]
		params := []any{}
		for _, site := range piece {
			params = append(params, site)
		}
		params = append(params, from, to, since)
		rows, err := s.db.All(ctx, `SELECT 1 AS open FROM rl_sessions WHERE site IN (`+placeholders(len(piece))+`) AND started_at >= ? AND started_at < ? AND last_at >= ? LIMIT 1`, params...)
		if err != nil {
			return false, err
		}
		if len(rows) > 0 {
			return true, nil
		}
	}
	return false, nil
}

// Ingest

// fitColumn is text cut to at most max characters, as a VARCHAR(max) holds it, never through the middle of one.
func fitColumn(text string, max int) string {
	if utf8.RuneCountInString(text) <= max {
		return text
	}
	n := 0
	for i := range text {
		if n == max {
			return text[:i]
		}
		n++
	}
	return text
}

// OpenSession is the visitor's open session: any of their hashes, active since since.
func (s *Store) OpenSession(ctx context.Context, site string, visitors []string, since int64) (*OpenSession, error) {
	if len(visitors) == 0 {
		return nil, nil
	}
	params := []any{site}
	for _, v := range visitors {
		params = append(params, v)
	}
	params = append(params, since)
	rows, err := s.db.All(ctx, `SELECT id, visitor FROM rl_sessions WHERE site = ? AND visitor IN (`+placeholders(len(visitors))+`) AND last_at >= ?
       ORDER BY last_at DESC, id LIMIT 1`, params...)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return &OpenSession{ID: str(rows[0]["id"]), Visitor: str(rows[0]["visitor"])}, nil
}

// InsertSession records a visit as it starts.
func (s *Store) InsertSession(ctx context.Context, row SessionRow) error {
	return s.db.Run(ctx, `INSERT INTO rl_sessions (id, site, visitor, started_at, last_at, engaged_ms, hostname, referrer_host, referrer_path,
        source, channel, utm_source, utm_medium, utm_campaign, utm_term, utm_content, country, region, city,
        browser, browser_version, os, os_version, device, screen, language)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		// Each text cut to its column's width, as MySQL's columns would hold it, so every database keeps the
		// same, and no header, however long, can make a row Postgres's indexes refuse.
		row.ID, row.Site, row.Visitor, row.StartedAt, row.StartedAt, fitColumn(row.Hostname, 255), fitColumn(row.ReferrerHost, 255), fitColumn(row.ReferrerPath, 500),
		fitColumn(row.Source, 200), fitColumn(row.Channel, 100), fitColumn(row.UtmSource, 200), fitColumn(row.UtmMedium, 200), fitColumn(row.UtmCampaign, 200), fitColumn(row.UtmTerm, 200), fitColumn(row.UtmContent, 200),
		fitColumn(row.Country, 16), fitColumn(row.Region, 100), fitColumn(row.City, 100), fitColumn(row.Browser, 100), fitColumn(row.BrowserVersion, 100), fitColumn(row.OS, 100), fitColumn(row.OSVersion, 100), fitColumn(row.Device, 50),
		fitColumn(row.Screen, 50), fitColumn(row.Language, 50))
}

// SettleOpenSession is, after opening a visit, the visitor's earliest visit still going, which is this one
// unless another process opened one for the same visitor at the same moment. Then both settle on the earliest,
// and the one that is not drops its own, before anything is counted into it.
func (s *Store) SettleOpenSession(ctx context.Context, site string, visitors []string, since int64, opened OpenSession) (*OpenSession, error) {
	params := []any{site}
	for _, v := range visitors {
		params = append(params, v)
	}
	params = append(params, since)
	// One already counting a hit first: the other process went on with it.
	rows, err := s.db.All(ctx, `SELECT id, visitor FROM rl_sessions WHERE site = ? AND visitor IN (`+placeholders(len(visitors))+`) AND last_at >= ?
       ORDER BY CASE WHEN pageviews > 0 OR events > 0 THEN 0 ELSE 1 END, started_at, id LIMIT 1`, params...)
	if err != nil {
		return nil, err
	}
	first := opened
	if len(rows) > 0 {
		first = OpenSession{ID: str(rows[0]["id"]), Visitor: str(rows[0]["visitor"])}
	}
	if first.ID != opened.ID {
		if err := s.db.Run(ctx, `DELETE FROM rl_sessions WHERE id = ? AND pageviews = 0 AND events = 0`, opened.ID); err != nil {
			return nil, err
		}
	}
	return &first, nil
}

// TouchSession counts a row into its session. An event with reopen false,
// one that joins a visit already ended, counts without moving the session's
// last activity.
func (s *Store) TouchSession(ctx context.Context, id string, ts int64, kind, path string, reopen bool) error {
	switch {
	case kind == "click":
		return s.db.Run(ctx, `UPDATE rl_sessions SET last_at = ? WHERE id = ?`, ts, id)
	case kind == "pageview":
		return s.db.Run(ctx, `UPDATE rl_sessions SET pageviews = pageviews + 1, last_at = ?, exit_path = ?,
           entry_path = CASE WHEN entry_path = '' THEN ? ELSE entry_path END WHERE id = ?`, ts, fitColumn(path, 1000), fitColumn(path, 1000), id)
	case reopen:
		return s.db.Run(ctx, `UPDATE rl_sessions SET events = events + 1, last_at = ? WHERE id = ?`, ts, id)
	}
	return s.db.Run(ctx, `UPDATE rl_sessions SET events = events + 1 WHERE id = ?`, id)
}

// AddEngagement adds engaged time to a session.
func (s *Store) AddEngagement(ctx context.Context, id string, ms int64) error {
	return s.db.Run(ctx, `UPDATE rl_sessions SET engaged_ms = COALESCE(engaged_ms, 0) + ? WHERE id = ?`, ms, id)
}

// Pageview is the pageview an engagement ping or event belongs to, with when
// its visit started and was last active.
func (s *Store) Pageview(ctx context.Context, site, pageview string) (*PageviewRef, error) {
	rows, err := s.db.All(ctx, `SELECT e.session AS session, e.visitor AS visitor, e.path AS path, e.hostname AS hostname, e.ts AS ts, s.started_at AS started_at, s.last_at AS last_at
       FROM rl_events e JOIN rl_sessions s ON s.id = e.session WHERE e.site = ? AND e.pageview = ? AND e.kind = 'pageview' LIMIT 1`, site, pageview)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	r := rows[0]
	return &PageviewRef{Session: str(r["session"]), Visitor: str(r["visitor"]), Path: str(r["path"]), Hostname: str(r["hostname"]),
		Ts: numInt(r["ts"]), StartedAt: numInt(r["started_at"]), LastAt: numInt(r["last_at"])}, nil
}

// TouchedOldVisit forgets the day an old visit started, after a late event
// or engagement ping joins it (a tab left open overnight), so the next check
// builds it again.
func (s *Store) TouchedOldVisit(ctx context.Context, site string, started, before int64) error {
	if started < before {
		return s.ClearRollups(ctx, site, RollupRange{From: &started, To: i64(started + 1)})
	}
	return nil
}

// InsertEvent records one row.
func (s *Store) InsertEvent(ctx context.Context, row EventRow) error {
	var props any
	if row.Props != nil {
		props = js.Stringify(row.Props)
	}
	var scroll any
	if row.Scroll != nil {
		scroll = int64(*row.Scroll)
	}
	return s.db.Run(ctx, `INSERT INTO rl_events (site, ts, kind, visitor, session, pageview, path, hostname, title, name, props, engaged_ms, scroll, link)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		row.Site, row.Ts, row.Kind, row.Visitor, row.Session, row.Pageview, fitColumn(row.Path, 1000), fitColumn(row.Hostname, 255), fitColumn(row.Title, 500),
		fitColumn(row.Name, 255), props, row.EngagedMs, scroll, row.Link)
}

// VitalMetrics are the Core Web Vitals Runlight keeps, as their columns are named.
var VitalMetrics = []string{"lcp", "inp", "cls", "fcp", "ttfb"}

// checkMetric: a vital's name goes into SQL as a column, so it is only ever one of VitalMetrics.
func checkMetric(metric string) error {
	if slices.Contains(VitalMetrics, metric) {
		return nil
	}
	return fmt.Errorf(`unknown vital "%s"`, metric)
}

// anys is strings as statement parameters.
func anys(values []string) []any {
	out := make([]any, len(values))
	for i, v := range values {
		out[i] = v
	}
	return out
}

// nullable is a measurement as a statement takes it: nil, or the number.
func nullable(v *int64) any {
	if v == nil {
		return nil
	}
	return *v
}

// InsertVitals records a page load's Core Web Vitals. A later report for the same page load, sent when the
// page is hidden again, replaces the measurements and keeps the first's time, so a page load is one row and
// counts once.
func (s *Store) InsertVitals(ctx context.Context, row VitalsRow) error {
	return s.db.Run(ctx, upsert(s.dialect(), "rl_vitals", []string{"site", "ts", "session", "pageview", "path", "lcp", "inp", "cls", "fcp", "ttfb"}, []string{"site", "pageview"}, []string{"lcp", "inp", "cls", "fcp", "ttfb"}),
		row.Site, row.Ts, row.Session, row.Pageview, fitColumn(row.Path, 1000), nullable(row.LCP), nullable(row.INP), nullable(row.CLS), nullable(row.FCP), nullable(row.TTFB))
}

// vitalsScope is where a vitals report reads from: the site's rows in the range, and with filters, only
// those of the visits they pick (see visitScope). A page filter narrows to that page's loads, as it narrows
// pageviews.
func (s *Store) vitalsScope(query Query) sqlPart {
	sql := "e.site = ? AND e.ts >= ? AND e.ts < ?"
	params := []any{query.Site, query.From, query.To}
	if len(query.Filters) == 0 {
		return sqlPart{sql, params}
	}
	scope := visitScope(query.Filters, query.Site, query.From-EventTailMs, query.To, s.dialect())
	rows := rowScope(query.Filters, []string{"page"}, s.dialect())
	sql += " AND e.session IN (SELECT s.id FROM rl_sessions s WHERE s.site = ? AND s.started_at >= ? AND s.started_at < ? AND " + isVisit + scope.sql + ")" + rows.sql
	params = append(params, query.Site, query.From-EventTailMs, query.To)
	params = append(params, scope.params...)
	params = append(params, rows.params...)
	return sqlPart{sql, params}
}

// VitalCount is how many page loads measured one value of a vital: in bucket I, or on the page or in the
// country Key.
type VitalCount struct {
	I     int
	Key   string
	Value float64
	N     int64
}

// VitalsHistogram is how many page loads in the range measured each value of one vital, in each bucket, as
// the report needs to find percentiles: the values are rounded when they are stored, so there are few. With
// paths (not nil), for those pages only, by page instead of by bucket.
func (s *Store) VitalsHistogram(ctx context.Context, query Query, metric string, buckets []Bucket, paths []string) ([]VitalCount, error) {
	if err := checkMetric(metric); err != nil {
		return nil, err
	}
	w := s.vitalsScope(query)
	// The bucket bounds are numbers the code made, so they go into the statement.
	bucket := "0"
	if len(buckets) > 1 {
		var b strings.Builder
		b.WriteString("CASE")
		for i, k := range buckets {
			fmt.Fprintf(&b, " WHEN e.ts < %d THEN %d", k.End, i)
		}
		fmt.Fprintf(&b, " ELSE %d END", len(buckets)-1)
		bucket = b.String()
	}
	byPath := paths != nil
	if byPath && len(paths) == 0 {
		return []VitalCount{}, nil
	}
	group, by, in := bucket, "", ""
	params := w.params
	if byPath {
		group, by = "e.path", "e.path, "
		in = " AND e.path IN (" + placeholders(len(paths)) + ")"
		params = append(append([]any{}, params...), anys(paths)...)
	} else if bucket != "0" {
		by = bucket + ", "
	}
	rows, err := s.db.All(ctx, `SELECT `+group+` AS g, e.`+metric+` AS value, COUNT(*) AS n FROM rl_vitals e
       WHERE `+w.sql+` AND e.`+metric+` IS NOT NULL`+in+`
       GROUP BY `+by+`e.`+metric, params...)
	if err != nil {
		return nil, err
	}
	out := make([]VitalCount, 0, len(rows))
	for _, r := range rows {
		c := VitalCount{Value: num(r["value"]), N: numInt(r["n"])}
		if byPath {
			c.Key = str(r["g"])
		} else {
			c.I = int(numInt(r["g"]))
		}
		out = append(out, c)
	}
	return out, nil
}

// VitalsPassed is the page loads measured in the range, and how many had a good LCP, INP, and CLS all at
// once. Only loads whose LCP and CLS were both measured count, since other browsers measure neither; one
// nobody interacted with has no INP, and passes on it.
func (s *Store) VitalsPassed(ctx context.Context, query Query, bands map[string][2]float64) (loads, measured, passed int64, err error) {
	w := s.vitalsScope(query)
	rows, err := s.db.All(ctx, `SELECT COUNT(*) AS loads,
         SUM(CASE WHEN e.lcp IS NOT NULL AND e.cls IS NOT NULL THEN 1 ELSE 0 END) AS measured,
         SUM(CASE WHEN e.lcp <= `+js.FormatNumber(bands["lcp"][0])+` AND e.cls <= `+js.FormatNumber(bands["cls"][0])+` AND (e.inp IS NULL OR e.inp <= `+js.FormatNumber(bands["inp"][0])+`) THEN 1 ELSE 0 END) AS passed
       FROM rl_vitals e WHERE `+w.sql, w.params...)
	if err != nil || len(rows) == 0 {
		return 0, 0, 0, err
	}
	return numInt(rows[0]["loads"]), numInt(rows[0]["measured"]), numInt(rows[0]["passed"]), nil
}

// LoadCount is a page or a country and how many page loads it measured.
type LoadCount struct {
	Value string
	Loads int64
}

// VitalsCountries is the countries with the most measured loads in the range, most first. A load's country
// is its visit's.
func (s *Store) VitalsCountries(ctx context.Context, query Query, limit int) ([]LoadCount, error) {
	w := s.vitalsScope(query)
	rows, err := s.db.All(ctx, `SELECT s.country AS country, COUNT(*) AS loads FROM rl_vitals e JOIN rl_sessions s ON s.id = e.session
       WHERE `+w.sql+` AND s.country <> '' GROUP BY s.country ORDER BY loads DESC, s.country`+s.textOrder()+` LIMIT ?`, append(w.params, int64(limit))...)
	if err != nil {
		return nil, err
	}
	out := make([]LoadCount, 0, len(rows))
	for _, r := range rows {
		out = append(out, LoadCount{Value: str(r["country"]), Loads: numInt(r["loads"])})
	}
	return out, nil
}

// VitalsCountryHistogram is how many loads in each of the countries measured each value of a vital, for
// their percentiles.
func (s *Store) VitalsCountryHistogram(ctx context.Context, query Query, metric string, countries []string) ([]VitalCount, error) {
	if err := checkMetric(metric); err != nil {
		return nil, err
	}
	if len(countries) == 0 {
		return []VitalCount{}, nil
	}
	w := s.vitalsScope(query)
	rows, err := s.db.All(ctx, `SELECT s.country AS country, e.`+metric+` AS value, COUNT(*) AS n FROM rl_vitals e JOIN rl_sessions s ON s.id = e.session
       WHERE `+w.sql+` AND e.`+metric+` IS NOT NULL AND s.country IN (`+placeholders(len(countries))+`)
       GROUP BY s.country, e.`+metric, append(append([]any{}, w.params...), anys(countries)...)...)
	if err != nil {
		return nil, err
	}
	out := make([]VitalCount, 0, len(rows))
	for _, r := range rows {
		out = append(out, VitalCount{Key: str(r["country"]), Value: num(r["value"]), N: numInt(r["n"])})
	}
	return out, nil
}

// VitalsPages is the pages with the most measured loads in the range, most first.
func (s *Store) VitalsPages(ctx context.Context, query Query, limit int) ([]LoadCount, error) {
	w := s.vitalsScope(query)
	rows, err := s.db.All(ctx, `SELECT e.path AS path, COUNT(*) AS loads FROM rl_vitals e WHERE `+w.sql+` GROUP BY e.path ORDER BY loads DESC, e.path`+s.textOrder()+` LIMIT ?`,
		append(w.params, int64(limit))...)
	if err != nil {
		return nil, err
	}
	out := make([]LoadCount, 0, len(rows))
	for _, r := range rows {
		out = append(out, LoadCount{Value: str(r["path"]), Loads: numInt(r["loads"])})
	}
	return out, nil
}

// Links

func linkRow(row Row) LinkRow {
	return LinkRow{ID: str(row["id"]), Site: str(row["site"]), Domain: strOr(row["domain"], ""), Slug: str(row["slug"]), Name: strOr(row["name"], ""),
		URL: str(row["url"]), CreatedAt: numInt(row["created_at"]), UpdatedAt: numInt(row["updated_at"])}
}

// LinkBySlug is the live link with a slug. Slugs are unique across every domain.
func (s *Store) LinkBySlug(ctx context.Context, slug string) (*LinkRow, error) {
	rows, err := s.db.All(ctx, `SELECT * FROM rl_links WHERE slug = ? AND deleted_at IS NULL LIMIT 1`, slug)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	l := linkRow(rows[0])
	return &l, nil
}

// LinkByID is the live link with an id.
func (s *Store) LinkByID(ctx context.Context, id string) (*LinkRow, error) {
	rows, err := s.db.All(ctx, `SELECT * FROM rl_links WHERE id = ? AND deleted_at IS NULL LIMIT 1`, id)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	l := linkRow(rows[0])
	return &l, nil
}

// LinkExists is whether a link with this id was ever made, a deleted one included: its row stays, hidden, with
// its id and its clicks. An import asks this, so a link it brought in once and that was deleted since is left deleted.
func (s *Store) LinkExists(ctx context.Context, id string) (bool, error) {
	rows, err := s.db.All(ctx, `SELECT 1 AS x FROM rl_links WHERE id = ? LIMIT 1`, id)
	return len(rows) > 0, err
}

// InsertLink records a new link.
func (s *Store) InsertLink(ctx context.Context, l LinkRow) error {
	return s.db.Run(ctx, `INSERT INTO rl_links (id, site, domain, slug, name, url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		l.ID, l.Site, l.Domain, l.Slug, l.Name, l.URL, l.CreatedAt, l.UpdatedAt)
}

// UpdateLink changes a link.
func (s *Store) UpdateLink(ctx context.Context, l LinkRow) error {
	return s.db.Run(ctx, `UPDATE rl_links SET domain = ?, slug = ?, name = ?, url = ?, updated_at = ? WHERE id = ?`, l.Domain, l.Slug, l.Name, l.URL, l.UpdatedAt, l.ID)
}

// DeleteLink hides a link and frees its slug; its clicks stay in the history.
func (s *Store) DeleteLink(ctx context.Context, id string, now int64) error {
	return s.db.Run(ctx, `UPDATE rl_links SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL`, now, id)
}

// Shares

func shareRow(r Row) ShareRow {
	return ShareRow{ID: str(r["id"]), Site: str(r["site"]), Name: strOr(r["name"], ""), CreatedAt: numInt(r["created_at"])}
}

// Shares are a site's share links, newest first.
func (s *Store) Shares(ctx context.Context, site string) ([]ShareRow, error) {
	rows, err := s.db.All(ctx, `SELECT id, site, name, created_at FROM rl_shares WHERE site = ? ORDER BY created_at DESC, id`, site)
	if err != nil {
		return nil, err
	}
	out := []ShareRow{}
	for _, r := range rows {
		out = append(out, shareRow(r))
	}
	return out, nil
}

// ShareByID is a share link by its id.
func (s *Store) ShareByID(ctx context.Context, id string) (*ShareRow, error) {
	rows, err := s.db.All(ctx, `SELECT id, site, name, created_at FROM rl_shares WHERE id = ?`, id)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	r := shareRow(rows[0])
	return &r, nil
}

// InsertShare records a share link.
func (s *Store) InsertShare(ctx context.Context, share ShareRow) error {
	return s.db.Run(ctx, `INSERT INTO rl_shares (id, site, name, created_at) VALUES (?, ?, ?, ?)`, share.ID, share.Site, share.Name, share.CreatedAt)
}

// RenameShare renames a share link.
func (s *Store) RenameShare(ctx context.Context, id, name string) error {
	return s.db.Run(ctx, `UPDATE rl_shares SET name = ? WHERE id = ?`, name, id)
}

// DeleteShare is how a share is revoked: the link stops working at once.
func (s *Store) DeleteShare(ctx context.Context, id string) error {
	return s.db.Run(ctx, `DELETE FROM rl_shares WHERE id = ?`, id)
}

// Funnels

// Funnels are a site's funnels, oldest first.
func (s *Store) Funnels(ctx context.Context, site string) ([]FunnelRow, error) {
	rows, err := s.db.All(ctx, `SELECT * FROM rl_funnels WHERE site = ? ORDER BY created_at, id`, site)
	if err != nil {
		return nil, err
	}
	out := []FunnelRow{}
	for _, r := range rows {
		parsed, err := js.Parse(str(r["steps"]))
		if err != nil {
			return nil, err
		}
		steps := []FunnelStep{}
		for _, step := range js.Arr(parsed) {
			steps = append(steps, FunnelStep{Kind: js.String(js.Dig(step, "kind")), Match: js.String(js.Dig(step, "match"))})
		}
		out = append(out, FunnelRow{ID: str(r["id"]), Site: str(r["site"]), Name: str(r["name"]), Steps: steps, CreatedAt: numInt(r["created_at"])})
	}
	return out, nil
}

// SaveFunnel records a funnel, new or changed.
func (s *Store) SaveFunnel(ctx context.Context, f FunnelRow) error {
	return s.db.Run(ctx, upsert(s.dialect(), "rl_funnels", []string{"id", "site", "name", "steps", "created_at"}, []string{"id"}, []string{"name", "steps"}),
		f.ID, f.Site, f.Name, js.Stringify(f.Steps), f.CreatedAt)
}

// DeleteFunnel deletes a funnel.
func (s *Store) DeleteFunnel(ctx context.Context, id string) error {
	return s.db.Run(ctx, `DELETE FROM rl_funnels WHERE id = ?`, id)
}

// FunnelCounts is how many visits reached each step, in order, within the
// same visit. Step one is the first matching row in the range; each later
// step must come after the step before it. Filters choose which visits
// enter the funnel. Past FunnelVisits visits in the range, only the newest
// are counted, and sampled is true.
func (s *Store) FunnelCounts(ctx context.Context, query Query, funnel FunnelRow) (counts []int64, sampled bool, err error) {
	// Past the cap, only the newest visits are counted: the range starts where the oldest of them began.
	most := s.FunnelCap()
	scope := visitScope(query.Filters, query.Site, query.From, query.To, s.dialect())
	first, err := s.db.All(ctx, `SELECT COUNT(*) AS n, MIN(started_at) AS t FROM (SELECT s.started_at AS started_at FROM rl_sessions s WHERE s.site = ? AND s.started_at >= ? AND s.started_at < ? AND `+isVisit+scope.sql+`
         ORDER BY s.started_at DESC, s.id LIMIT `+strconv.Itoa(most+1)+`) x`, append([]any{query.Site, query.From, query.To}, scope.params...)...)
	if err != nil {
		return nil, false, err
	}
	if len(first) > 0 && numInt(first[0]["n"]) > int64(most) {
		sampled = true
		query.From = max(query.From, numInt(first[0]["t"])+1)
	}
	// The rows of the picked visits that match any step, in order, read once and walked here: a join from
	// each step to the next is planned badly by Postgres, which cannot guess how many visits go on.
	v := visitRows(query.Filters, query.Site, query.From, query.To, s.dialect())
	scopes := make([]sqlPart, len(funnel.Steps))
	cases := make([]string, len(funnel.Steps))
	anys := make([]string, len(funnel.Steps))
	params := []any{}
	anyParams := []any{}
	for i, step := range funnel.Steps {
		scopes[i] = s.goalScope(GoalRow{Kind: step.Kind, Match: step.Match, Name: step.Match})
		cases[i] = fmt.Sprintf("CASE WHEN %s THEN 1 ELSE 0 END AS m%d", scopes[i].sql, i)
		anys[i] = "(" + scopes[i].sql + ")"
		params = append(params, scopes[i].params...)
		anyParams = append(anyParams, scopes[i].params...)
	}
	params = append(append(params, v.params...), anyParams...)
	rows, err := s.db.All(ctx, `SELECT e.session AS session, `+strings.Join(cases, ", ")+`
       FROM `+v.from+` WHERE `+v.sql+` AND (`+strings.Join(anys, " OR ")+`)
       ORDER BY e.session, e.ts, e.id`, params...)
	if err != nil {
		return nil, false, err
	}
	counts = make([]int64, len(funnel.Steps))
	session := ""
	started := false
	reached := 0
	closeVisit := func() {
		for i := 0; i < reached; i++ {
			counts[i]++
		}
	}
	for _, row := range rows {
		if !started || str(row["session"]) != session {
			closeVisit()
			session = str(row["session"])
			started = true
			reached = 0
		}
		// Each step is the first matching row after the step before, so two steps in the same millisecond
		// both count, and one row never counts as two steps.
		if reached < len(counts) && num(row[fmt.Sprintf("m%d", reached)]) == 1 {
			reached++
		}
	}
	closeVisit()
	return counts, sampled, nil
}

// FunnelCap is the most visits a funnel is counted over.
func (s *Store) FunnelCap() int {
	if s.FunnelVisits > 0 {
		return s.FunnelVisits
	}
	return FunnelVisits
}

// JourneyPages are each visit's pageviews in order, at most perVisit of
// them, for journeys, and whether the visits were sampled. A window
// function keeps the first ones of each visit, so a long visit cannot crowd
// the rest out. Visits belong to the range they started in.
func (s *Store) JourneyPages(ctx context.Context, query Query, perVisit int) ([]JourneyRow, bool, error) {
	scope := visitScope(query.Filters, query.Site, query.From, query.To, s.dialect())
	// The newest visits the filters pick, JourneyVisits at most, so a long range stays quick and small in memory.
	newest := func(columns string, limit int) string {
		return `SELECT ` + columns + ` FROM rl_sessions s WHERE s.site = ? AND s.started_at >= ? AND s.started_at < ? AND ` + isVisit + scope.sql + `
         ORDER BY s.started_at DESC, s.id LIMIT ` + strconv.Itoa(limit)
	}
	visitParams := append([]any{query.Site, query.From, query.To}, scope.params...)
	// How many there are, one past the cap telling whether it was reached, and when the oldest of them began,
	// so the rows are read from there on rather than from the start of a long range.
	first, err := s.db.All(ctx, `SELECT COUNT(*) AS n, MIN(started_at) AS t FROM (`+newest("s.started_at AS started_at", JourneyVisits+1)+`) x`, visitParams...)
	if err != nil {
		return nil, false, err
	}
	if len(first) == 0 || num(first[0]["n"]) == 0 {
		return []JourneyRow{}, false, nil
	}
	from := max(query.From, numInt(first[0]["t"]))
	// MySQL takes no LIMIT in an IN list, but does in a table inside one.
	visits := newest("s.id", JourneyVisits)
	if s.dialect() == "mysql" {
		visits = `SELECT id FROM (` + newest("s.id AS id", JourneyVisits) + `) x`
	}
	params := append([]any{query.Site, from, query.To + EventTailMs}, visitParams...)
	params = append(params, int64(perVisit))
	// The visits are read as an IN list, which every database probes from the events side, so the
	// plan does not depend on the planner's statistics. Refreshes (the same page twice in a row) are
	// dropped before counting, so they never use up the steps.
	rows, err := s.db.All(ctx, `WITH raw AS (
         SELECT e.session AS session, e.path AS path, e.ts AS ts, e.id AS id,
           LAG(e.path) OVER (PARTITION BY e.session ORDER BY e.ts, e.id) AS prev
         FROM rl_events e
         WHERE e.site = ? AND e.kind = 'pageview' AND e.ts >= ? AND e.ts < ? AND e.session IN (`+visits+`)),
       v AS (
         SELECT session, path, ROW_NUMBER() OVER (PARTITION BY session ORDER BY ts, id) AS n
         FROM raw WHERE prev IS NULL OR prev <> path)
       SELECT session, path FROM v WHERE n <= ? ORDER BY session, n`, params...)
	if err != nil {
		return nil, false, err
	}
	out := make([]JourneyRow, len(rows))
	for i, r := range rows {
		out[i] = JourneyRow{Session: str(r["session"]), Path: str(r["path"])}
	}
	return out, num(first[0]["n"]) > JourneyVisits, nil
}

// API tokens

func tokenRow(r Row) TokenRow {
	scope := "read"
	if v := str(r["scope"]); v == "manage" || v == "embed" || v == "account" {
		scope = v
	}
	return TokenRow{ID: str(r["id"]), Name: str(r["name"]), Site: strOr(r["site"], ""), Scope: scope, Hash: str(r["hash"]), Hint: strOr(r["hint"], ""),
		CreatedAt: numInt(r["created_at"]), LastUsedAt: nullableInt(r["last_used_at"])}
}

// Tokens are every API token, newest first.
func (s *Store) Tokens(ctx context.Context) ([]TokenRow, error) {
	rows, err := s.db.All(ctx, `SELECT * FROM rl_tokens ORDER BY created_at DESC, id`)
	if err != nil {
		return nil, err
	}
	out := []TokenRow{}
	for _, r := range rows {
		out = append(out, tokenRow(r))
	}
	return out, nil
}

// TokenByHash is the token with a hash.
func (s *Store) TokenByHash(ctx context.Context, hash string) (*TokenRow, error) {
	rows, err := s.db.All(ctx, `SELECT * FROM rl_tokens WHERE hash = ?`, hash)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	t := tokenRow(rows[0])
	return &t, nil
}

// InsertToken records a token.
func (s *Store) InsertToken(ctx context.Context, t TokenRow) error {
	return s.db.Run(ctx, `INSERT INTO rl_tokens (id, name, site, scope, hash, hint, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		t.ID, t.Name, t.Site, t.Scope, t.Hash, t.Hint, t.CreatedAt, t.LastUsedAt)
}

// TouchToken records when a token was last used.
func (s *Store) TouchToken(ctx context.Context, id string, now int64) error {
	return s.db.Run(ctx, `UPDATE rl_tokens SET last_used_at = ? WHERE id = ?`, now, id)
}

// DeleteToken is how a token is revoked: it stops working at once.
func (s *Store) DeleteToken(ctx context.Context, id string) (bool, error) {
	n, err := s.changed(ctx, `DELETE FROM rl_tokens WHERE id = ?`, id)
	return n == 1, err
}

// Settings

// Setting is an install-wide setting, and whether there is one.
func (s *Store) Setting(ctx context.Context, key string) (string, bool, error) {
	rows, err := s.db.All(ctx, `SELECT value FROM rl_settings WHERE "key" = ?`, key)
	if err != nil || len(rows) == 0 {
		return "", false, err
	}
	return str(rows[0]["value"]), true, nil
}

// SettingsStartingWith are every setting whose key starts with a prefix,
// such as each connected install's.
func (s *Store) SettingsStartingWith(ctx context.Context, prefix string) ([]Setting, error) {
	rows, err := s.db.All(ctx, `SELECT "key", value FROM rl_settings WHERE "key" LIKE ? ESCAPE '\'`, escapeLike(prefix)+"%")
	if err != nil {
		return nil, err
	}
	out := []Setting{}
	for _, r := range rows {
		out = append(out, Setting{Key: str(r["key"]), Value: str(r["value"])})
	}
	return out, nil
}

// TakeSetting reads a setting and deletes it. Of two callers at once, only
// the one whose delete took the row gets its value.
func (s *Store) TakeSetting(ctx context.Context, key string) (string, bool, error) {
	value, has, err := s.Setting(ctx, key)
	if err != nil || !has {
		return "", false, err
	}
	n, err := s.settingChanged(ctx, `DELETE FROM rl_settings WHERE "key" = ?`, key)
	if err != nil || n != 1 {
		return "", false, err
	}
	return value, true, nil
}

// AddSetting writes a setting only if it is not there yet. Of two callers at
// once, only one gets true.
func (s *Store) AddSetting(ctx context.Context, key, value string) (bool, error) {
	// A driver that counts a row a duplicate key found as written would call both
	// callers winners, so MySQL ignores the insert instead.
	sql := upsert(s.dialect(), "rl_settings", []string{`"key"`, "value"}, []string{`"key"`}, nil)
	if s.dialect() == "mysql" {
		sql = `INSERT IGNORE INTO rl_settings ("key", value) VALUES (?, ?)`
	}
	n, err := s.settingChanged(ctx, sql, key, value)
	return n == 1, err
}

// SwapSetting changes a setting only if it still holds from. Of two callers
// at once, only one gets true.
func (s *Store) SwapSetting(ctx context.Context, key, from, to string) (bool, error) {
	n, err := s.settingChanged(ctx, `UPDATE rl_settings SET value = ? WHERE "key" = ? AND value = ?`, to, key, from)
	return n == 1, err
}

// SettingOrAdd reads a setting, or writes create() if it is missing (or
// empty), so every caller at once gets the value the first one wrote.
func (s *Store) SettingOrAdd(ctx context.Context, key string, create func() string) (string, error) {
	for range 5 {
		value, has, err := s.Setting(ctx, key)
		if err != nil || (has && value != "") {
			return value, err
		}
		fresh := create()
		var won bool
		if has {
			// An empty row is no key, but it is not replaced out from under another caller that already did.
			won, err = s.SwapSetting(ctx, key, "", fresh)
		} else {
			won, err = s.AddSetting(ctx, key, fresh)
		}
		if err != nil {
			return "", err
		}
		if won {
			return fresh, nil
		}
	}
	return "", errors.New("Runlight: could not save " + key)
}

// settingChanged says how many settings a statement wrote. There may be no
// lock to lean on, so this is how a write knows it won.
func (s *Store) settingChanged(ctx context.Context, sql string, params ...any) (int64, error) {
	if a, ok := as[Affecter](s.db); ok {
		return a.Affected(ctx, sql, params...)
	}
	rows, err := s.db.All(ctx, sql+` RETURNING "key"`, params...)
	return int64(len(rows)), err
}

// SetSetting changes an install-wide setting; nil deletes it.
func (s *Store) SetSetting(ctx context.Context, key string, value *string) error {
	if value == nil {
		return s.db.Run(ctx, `DELETE FROM rl_settings WHERE "key" = ?`, key)
	}
	return s.db.Run(ctx, upsert(s.dialect(), "rl_settings", []string{`"key"`, "value"}, []string{`"key"`}, []string{"value"}), key, *value)
}

// Email reports

func reportRow(r Row) ReportRow {
	return ReportRow{ID: str(r["id"]), Site: str(r["site"]), Email: str(r["email"]), Frequency: str(r["frequency"]), Lang: strOr(r["lang"], "en"),
		Token: str(r["token"]), Origin: strOr(r["origin"], ""), LastPeriod: strOr(r["last_period"], ""), LastSentAt: nullableInt(r["last_sent_at"]),
		CreatedAt: numInt(r["created_at"])}
}

// Reports are the email report subscriptions, of one site or ("") all.
func (s *Store) Reports(ctx context.Context, site string) ([]ReportRow, error) {
	var rows []Row
	var err error
	if site != "" {
		rows, err = s.db.All(ctx, `SELECT * FROM rl_reports WHERE site = ? ORDER BY created_at, id`, site)
	} else {
		rows, err = s.db.All(ctx, `SELECT * FROM rl_reports ORDER BY created_at, id`)
	}
	if err != nil {
		return nil, err
	}
	out := []ReportRow{}
	for _, r := range rows {
		out = append(out, reportRow(r))
	}
	return out, nil
}

// ReportBy is the subscription with an id or (field "token") an unsubscribe key.
func (s *Store) ReportBy(ctx context.Context, field, value string) (*ReportRow, error) {
	col := "id"
	if field == "token" {
		col = "token"
	}
	rows, err := s.db.All(ctx, `SELECT * FROM rl_reports WHERE `+col+` = ?`, value)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	r := reportRow(rows[0])
	return &r, nil
}

// InsertReport records a subscription.
func (s *Store) InsertReport(ctx context.Context, r ReportRow) error {
	return s.db.Run(ctx, `INSERT INTO rl_reports (id, site, email, frequency, lang, token, origin, last_period, last_sent_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		r.ID, r.Site, r.Email, r.Frequency, r.Lang, r.Token, r.Origin, r.LastPeriod, r.LastSentAt, r.CreatedAt)
}

// ClaimReport records a period as sent. Only one caller wins, so two cron
// runs at once cannot both send it.
func (s *Store) ClaimReport(ctx context.Context, id, period string, now int64) (bool, error) {
	// One statement, so of two cron runs at once only one gets the row back.
	n, err := s.changed(ctx, `UPDATE rl_reports SET last_period = ?, last_sent_at = ? WHERE id = ? AND last_period <> ?`, period, now, id, period)
	return n == 1, err
}

// ReleaseReport puts a period back when its email failed, so the next run tries again.
func (s *Store) ReleaseReport(ctx context.Context, id, period, previous string) error {
	return s.db.Run(ctx, `UPDATE rl_reports SET last_period = ? WHERE id = ? AND last_period = ?`, previous, id, period)
}

// DeleteReport deletes a subscription.
func (s *Store) DeleteReport(ctx context.Context, id string) error {
	return s.db.Run(ctx, `DELETE FROM rl_reports WHERE id = ?`, id)
}

// Goals

func goalRow(r Row) GoalRow {
	return GoalRow{ID: str(r["id"]), Site: str(r["site"]), Name: str(r["name"]), Kind: str(r["kind"]), Match: str(r["match"]), ClickBy: strOr(r["click_by"], ""),
		ValueMode: str(r["value_mode"]), Value: num(r["value"]), ValueProp: strOr(r["value_prop"], ""), Currency: strOr(r["currency"], "USD"), CreatedAt: numInt(r["created_at"])}
}

// Goals are the goals of one site or ("") all, oldest first.
func (s *Store) Goals(ctx context.Context, site string) ([]GoalRow, error) {
	var rows []Row
	var err error
	if site != "" {
		rows, err = s.db.All(ctx, `SELECT * FROM rl_goals WHERE site = ? ORDER BY created_at, id`, site)
	} else {
		rows, err = s.db.All(ctx, `SELECT * FROM rl_goals ORDER BY created_at, id`)
	}
	if err != nil {
		return nil, err
	}
	out := []GoalRow{}
	for _, r := range rows {
		out = append(out, goalRow(r))
	}
	return out, nil
}

// GoalByID is a goal by its id.
func (s *Store) GoalByID(ctx context.Context, id string) (*GoalRow, error) {
	rows, err := s.db.All(ctx, `SELECT * FROM rl_goals WHERE id = ?`, id)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	g := goalRow(rows[0])
	return &g, nil
}

// SaveGoal records a goal, new or changed (before is what it was).
func (s *Store) SaveGoal(ctx context.Context, g GoalRow, before *GoalRow) error {
	write := func(db Db) error {
		return db.Run(ctx, upsert(db.Dialect(), "rl_goals",
			[]string{"id", "site", "name", "kind", `"match"`, "click_by", "value_mode", "value", "value_prop", "currency", "created_at"},
			[]string{"id"},
			[]string{"name", "kind", `"match"`, "click_by", "value_mode", "value", "value_prop", "currency"}),
			g.ID, g.Site, g.Name, g.Kind, g.Match, g.ClickBy, g.ValueMode, g.Value, g.ValueProp, g.Currency, g.CreatedAt)
	}
	// A click goal is counted by its name, which the tracker sends as the event
	// name. Renaming one renames its past clicks too, so its history stays.
	if before == nil || before.Kind != "click" || g.Kind != "click" || before.Name == g.Name {
		return write(s.db)
	}
	return s.Transaction(ctx, func(store *Store) error {
		db := store.db
		if err := db.Run(ctx, `UPDATE rl_events SET name = ? WHERE site = ? AND kind = 'event' AND name = ?`, g.Name, g.Site, before.Name); err != nil {
			return err
		}
		// The daily rollups count events by name too, and goals read them, so they take the new name as well.
		// A day that already has events under the new name counts both together now, so it is built again.
		both, err := db.All(ctx, `SELECT day FROM rl_rollups WHERE site = ? AND dim = 'event' AND value = ?
         AND day IN (SELECT day FROM rl_rollups WHERE site = ? AND dim = 'event' AND value = ?)`, g.Site, before.Name, g.Site, g.Name)
		if err != nil {
			return err
		}
		importedRows, err := db.All(ctx, `SELECT day FROM rl_import_days WHERE site = ?`, g.Site)
		if err != nil {
			return err
		}
		imported := map[string]bool{}
		for _, row := range importedRows {
			imported[str(row["day"])] = true
		}
		for _, row := range both {
			day := str(row["day"])
			if imported[day] {
				// An imported day cannot be built again, so the old name's counts join the new name's.
				old, err := db.All(ctx, `SELECT visitors, events FROM rl_rollups WHERE site = ? AND day = ? AND dim = 'event' AND value = ?`, g.Site, day, before.Name)
				if err != nil {
					return err
				}
				var visitors, events int64
				if len(old) > 0 {
					visitors, events = numInt(old[0]["visitors"]), numInt(old[0]["events"])
				}
				if err := db.Run(ctx, `UPDATE rl_rollups SET visitors = visitors + ?, events = events + ? WHERE site = ? AND day = ? AND dim = 'event' AND value = ?`,
					visitors, events, g.Site, day, g.Name); err != nil {
					return err
				}
				if err := db.Run(ctx, `DELETE FROM rl_rollups WHERE site = ? AND day = ? AND dim = 'event' AND value = ?`, g.Site, day, before.Name); err != nil {
					return err
				}
				continue
			}
			if err := db.Run(ctx, `DELETE FROM rl_rollup_days WHERE site = ? AND day = ?`, g.Site, day); err != nil {
				return err
			}
			if err := db.Run(ctx, `DELETE FROM rl_rollups WHERE site = ? AND day = ?`, g.Site, day); err != nil {
				return err
			}
		}
		if err := db.Run(ctx, `UPDATE rl_rollups SET value = ? WHERE site = ? AND dim = 'event' AND value = ?`, g.Name, g.Site, before.Name); err != nil {
			return err
		}
		return write(db)
	})
}

// DeleteGoal deletes a goal.
func (s *Store) DeleteGoal(ctx context.Context, id string) error {
	return s.db.Run(ctx, `DELETE FROM rl_goals WHERE id = ?`, id)
}

// goalScope is the events a goal counts, as a WHERE fragment over rl_events e.
func (s *Store) goalScope(goal GoalRow) sqlPart {
	if goal.Kind == "page" {
		if !strings.Contains(goal.Match, "*") {
			return sqlPart{"e.kind = 'pageview' AND e.path = ?", []any{goal.Match}}
		}
		if s.dialect() != "sqlite" {
			// Postgres's LIKE heeds case, and so does MySQL's under Runlight's binary collation.
			return sqlPart{`e.kind = 'pageview' AND e.path LIKE ? ESCAPE '\'`, []any{likePattern(goal.Match)}}
		}
		// SQLite's LIKE ignores case; GLOB does not, so every database agrees with the others and with exact matches.
		return sqlPart{"e.kind = 'pageview' AND e.path GLOB ?", []any{globPattern(goal.Match)}}
	}
	// Event goals count the named event; click goals count the event the tracker sends for them.
	name := goal.Match
	if goal.Kind == "click" {
		name = goal.Name
	}
	return sqlPart{"e.kind = 'event' AND e.name = ?", []any{name}}
}

// maxAmount is what a goal's amount stays under, a fixed one as it is saved and one sent with an event as it is summed.
const maxAmount = "1000000000"

// propValue is a goal's amount from an event property for one row, as SQL:
// a number from 0 up to, but not including, a billion, and 0 for anything
// else. Any visitor can send any amount, so a negative one, or one past
// what a fixed amount may be, is left out of the sum at read time, which
// covers what was stored before too. Property names are checked before they
// get here.
func (s *Store) propValue(prop string) sqlPart {
	if s.dialect() == "postgres" {
		// Digits with one optional decimal point: no sign, so nothing below 0. The cast waits for the pattern,
		// since Postgres may read the two sides of an AND in either order.
		value := `(` + readableProps("postgres") + ` ->> ?)`
		return sqlPart{`(CASE WHEN ` + value + ` ~ '^[0-9]+(\.[0-9]+)?$' THEN (CASE WHEN ` + value + `::numeric < ` + maxAmount + ` THEN ` + value + `::numeric ELSE 0 END) ELSE 0 END)`, []any{prop, prop, prop}}
	}
	path := `$."` + prop + `"`
	repeat := func(n int) []any {
		out := make([]any, n)
		for i := range out {
			out[i] = path
		}
		return out
	}
	if s.dialect() == "mysql" {
		// As SQLite: a JSON number in range, or text of digits with one optional decimal point.
		value := "JSON_EXTRACT(" + readableProps("mysql") + ", ?)"
		return sqlPart{`(CASE
          WHEN JSON_TYPE(` + value + `) IN ('INTEGER', 'UNSIGNED INTEGER', 'DOUBLE', 'DECIMAL') AND CAST(` + value + ` AS DOUBLE) >= 0 AND CAST(` + value + ` AS DOUBLE) < ` + maxAmount + ` THEN CAST(` + value + ` AS DOUBLE)
          WHEN JSON_TYPE(` + value + `) = 'STRING' AND JSON_UNQUOTE(` + value + `) REGEXP '^[0-9]+([.][0-9]+)?$' AND CAST(JSON_UNQUOTE(` + value + `) AS DOUBLE) < ` + maxAmount + ` THEN CAST(JSON_UNQUOTE(` + value + `) AS DOUBLE)
          ELSE 0 END)`, repeat(8)}
	}
	// As Postgres: a JSON number in range, or text of digits with one optional decimal point. D1 takes at most
	// 100 parameters a query, so each is spent with care.
	text := "CAST(json_extract(e.props, ?) AS TEXT)"
	return sqlPart{`(CASE
        WHEN json_type(e.props, ?) IN ('integer', 'real') AND json_extract(e.props, ?) >= 0 AND json_extract(e.props, ?) < ` + maxAmount + ` THEN json_extract(e.props, ?)
        WHEN json_type(e.props, ?) = 'text' AND ` + text + ` GLOB '[0-9]*' AND ` + text + ` NOT GLOB '*[^0-9.]*' AND ` + text + ` NOT GLOB '*.*.*' AND ` + text + ` NOT GLOB '*.' AND CAST(` + text + ` AS REAL) < ` + maxAmount + ` THEN CAST(` + text + ` AS REAL)
        ELSE 0 END)`, repeat(11)}
}

// textOrder breaks ties by the value in code point order, the order the
// rolled-up path sorts in, so a report reads the same before and after its
// days are built.
func (s *Store) textOrder() string {
	switch s.dialect() {
	case "postgres":
		return ` COLLATE "C"`
	case "mysql":
		return " COLLATE " + MySQLCollation
	}
	return ""
}

// EventPropKeys are the property names sent with an event in a query's range, most used first.
func (s *Store) EventPropKeys(ctx context.Context, query Query, event string) ([]PropKey, error) {
	v := visitRows(query.Filters, query.Site, query.From, query.To, s.dialect())
	where := v.sql + " AND e.kind = 'event' AND e.name = ? AND e.props IS NOT NULL"
	params := append(append([]any{}, v.params...), event)
	var sql string
	switch s.dialect() {
	case "mysql":
		// Each key as a row of its own, compared and sorted by code point like every other value.
		sql = `SELECT j.k AS "key", COUNT(*) AS events FROM ` + v.from + `
             CROSS JOIN JSON_TABLE(JSON_KEYS(CASE WHEN JSON_TYPE(` + readableProps("mysql") + `) = 'OBJECT' THEN e.props ELSE '{}' END), '$[*]' COLUMNS (k VARCHAR(255) COLLATE ` + MySQLCollation + ` PATH '$')) j
             WHERE ` + where + ` GROUP BY j.k ORDER BY events DESC, j.k LIMIT 30`
	case "postgres":
		sql = `SELECT k AS "key", COUNT(*) AS events FROM ` + v.from + ` CROSS JOIN LATERAL jsonb_object_keys(CASE WHEN jsonb_typeof(` + readableProps("postgres") + `) = 'object' THEN ` + readableProps("postgres") + ` ELSE '{}'::jsonb END) AS k
             WHERE ` + where + ` GROUP BY k ORDER BY events DESC, k` + s.textOrder() + ` LIMIT 30`
	default:
		sql = `SELECT j.key AS "key", COUNT(*) AS events FROM ` + v.from + `, json_each(e.props) j
             WHERE ` + where + ` AND json_type(e.props) = 'object' GROUP BY j.key ORDER BY events DESC, key` + s.textOrder() + ` LIMIT 30`
	}
	rows, err := s.db.All(ctx, sql, params...)
	if err != nil {
		return nil, err
	}
	out := []PropKey{}
	for _, r := range rows {
		out = append(out, PropKey{Key: str(r["key"]), Events: numInt(r["events"])})
	}
	return out, nil
}

// EventPropValues are the values one property of an event took, with how
// often and by how many visitors.
func (s *Store) EventPropValues(ctx context.Context, query Query, event, key string, limit int) ([]PropValue, error) {
	v := visitRows(query.Filters, query.Site, query.From, query.To, s.dialect())
	value := "CAST(json_extract(e.props, ?) AS TEXT)"
	path := `$."` + key + `"`
	switch s.dialect() {
	case "postgres":
		value = "(" + readableProps("postgres") + " ->> ?)"
		path = key
	case "mysql":
		value = "(JSON_UNQUOTE(JSON_EXTRACT(" + readableProps("mysql") + ", ?)) COLLATE " + MySQLCollation + ")"
	}
	params := append([]any{path}, v.params...)
	params = append(params, event, path, int64(limit))
	rows, err := s.db.All(ctx, `SELECT * FROM (SELECT `+value+` AS value, COUNT(*) AS events, COUNT(DISTINCT e.visitor) AS visitors FROM `+v.from+`
         WHERE `+v.sql+` AND e.kind = 'event' AND e.name = ? AND `+value+` IS NOT NULL GROUP BY 1) t
       ORDER BY events DESC, value`+s.textOrder()+` LIMIT ?`, params...)
	if err != nil {
		return nil, err
	}
	out := []PropValue{}
	for _, r := range rows {
		out = append(out, PropValue{Value: str(r["value"]), Events: numInt(r["events"]), Visitors: numInt(r["visitors"])})
	}
	return out, nil
}

// double is the floating point type to cast to, which MySQL names in one word.
func (s *Store) double() string {
	if s.dialect() == "mysql" {
		return "DOUBLE"
	}
	return "DOUBLE PRECISION"
}

// revenueValue is a goal's worth for one converting row, as SQL.
func (s *Store) revenueValue(goal GoalRow) sqlPart {
	if goal.ValueMode == "prop" && goal.ValueProp != "" {
		return s.propValue(goal.ValueProp)
	}
	if goal.ValueMode == "fixed" {
		return sqlPart{"CAST(? AS " + s.double() + ")", []any{goal.Value}}
	}
	return sqlPart{"0", nil}
}

// GoalTotalsAll is every goal's totals in one pass over the range's events,
// instead of a query per goal: each goal adds a conditional count, distinct
// count, and sum.
func (s *Store) GoalTotalsAll(ctx context.Context, query Query, goals []GoalRow) (map[string]GoalTotals, error) {
	// A goal the daily rollups count exactly comes from the built days and the visits of the rest: a page
	// by its whole path, or an event or click by name, worth nothing or a fixed amount. Visitor ids last a
	// day, so each day's visitors add up, as they do for every other report. A pattern or a value sent with
	// each event needs the events themselves.
	rollable := func(goal GoalRow) bool {
		return goal.ValueMode != "prop" && !(goal.Kind == "page" && strings.Contains(goal.Match, "*"))
	}
	var rolled, others []GoalRow
	for _, goal := range goals {
		if rollable(goal) {
			rolled = append(rolled, goal)
		} else {
			others = append(others, goal)
		}
	}
	var plan *rollupPlan
	if len(rolled) > 0 {
		var err error
		if plan, err = s.rollupPlan(ctx, query.Site, query.Filters, query.From, query.To); err != nil {
			return nil, err
		}
	}
	if plan == nil || len(plan.days) == 0 {
		return s.rawGoalTotalsAll(ctx, query, goals)
	}
	out, err := s.rawGoalTotalsAll(ctx, query, others)
	if err != nil {
		return nil, err
	}
	type counted struct{ visitors, n int64 }
	counts := map[string]counted{}
	for _, read := range []struct{ dim, column string }{{"page", "pageviews"}, {"event", "events"}} {
		var values []string
		seen := map[string]bool{}
		for _, goal := range rolled {
			if (goal.Kind == "page") != (read.dim == "page") {
				continue
			}
			value := goal.Match
			if goal.Kind == "click" {
				value = goal.Name
			}
			if !seen[value] {
				seen[value] = true
				values = append(values, value)
			}
		}
		for i := 0; i < len(values); i += valuesPerQuery {
			piece := values[i:min(i+valuesPerQuery, len(values))]
			params := []any{query.Site, query.Site, query.From, query.To}
			for _, value := range piece {
				params = append(params, value)
			}
			rows, err := s.db.All(ctx, `SELECT value, SUM(visitors) AS visitors, SUM(`+read.column+`) AS n FROM rl_rollups
           WHERE site = ? AND dim = '`+read.dim+`' AND day IN (`+builtDays+`) AND value IN (`+placeholders(len(piece))+`) GROUP BY value`, params...)
			if err != nil {
				return nil, err
			}
			for _, row := range rows {
				counts[read.dim+":"+str(row["value"])] = counted{numInt(row["visitors"]), numInt(row["n"])}
			}
		}
	}
	rest := make([]map[string]GoalTotals, len(plan.rest))
	reads := make([]func() error, len(plan.rest))
	for i, stretch := range plan.rest {
		reads[i] = func() (err error) {
			rest[i], err = s.rawGoalTotalsAll(ctx, Query{Site: query.Site, From: stretch[0], To: stretch[1], Filters: query.Filters}, rolled)
			return
		}
	}
	if err := sideBySide(reads...); err != nil {
		return nil, err
	}
	for _, goal := range rolled {
		key := "page:" + goal.Match
		if goal.Kind == "click" {
			key = "event:" + goal.Name
		} else if goal.Kind != "page" {
			key = "event:" + goal.Match
		}
		sum := GoalTotals{Conversions: counts[key].n, Visitors: counts[key].visitors}
		for _, part := range rest {
			sum.Visitors += part[goal.ID].Visitors
			sum.Conversions += part[goal.ID].Conversions
		}
		if goal.ValueMode == "fixed" {
			sum.Revenue = round2(float64(sum.Conversions) * goal.Value)
		}
		out[goal.ID] = sum
	}
	return out, nil
}

// rawGoalTotalsAll is every goal's totals read from the events of the range's visits.
func (s *Store) rawGoalTotalsAll(ctx context.Context, query Query, goals []GoalRow) (map[string]GoalTotals, error) {
	out := map[string]GoalTotals{}
	if len(goals) == 0 {
		return out, nil
	}
	v := visitRows(query.Filters, query.Site, query.From, query.To, s.dialect())
	// As many goals per query as keep it under D1's parameter limit.
	chunks := [][]GoalRow{{}}
	count := len(v.params)
	for _, goal := range goals {
		cost := len(s.goalScope(goal).params)*4 + len(s.revenueValue(goal).params)
		if len(chunks[len(chunks)-1]) > 0 && count+cost > maxParams {
			chunks = append(chunks, []GoalRow{})
			count = len(v.params)
		}
		chunks[len(chunks)-1] = append(chunks[len(chunks)-1], goal)
		count += cost
	}
	for _, chunk := range chunks {
		if len(chunk) == 0 {
			continue
		}
		columns := []string{}
		params := []any{}
		// Only rows some goal of the chunk counts are read.
		anys := []string{}
		anyParams := []any{}
		for i, goal := range chunk {
			scope := s.goalScope(goal)
			value := s.revenueValue(goal)
			columns = append(columns,
				fmt.Sprintf("SUM(CASE WHEN %s THEN 1 ELSE 0 END) AS c%d", scope.sql, i),
				fmt.Sprintf("COUNT(DISTINCT CASE WHEN %s THEN e.visitor END) AS v%d", scope.sql, i),
				fmt.Sprintf("SUM(CASE WHEN %s THEN %s ELSE 0 END) AS r%d", scope.sql, value.sql, i))
			params = append(params, scope.params...)
			params = append(params, scope.params...)
			params = append(params, scope.params...)
			params = append(params, value.params...)
			anys = append(anys, "("+scope.sql+")")
			anyParams = append(anyParams, scope.params...)
		}
		params = append(append(params, v.params...), anyParams...)
		rows, err := s.db.All(ctx, `SELECT `+strings.Join(columns, ", ")+` FROM `+v.from+`
         WHERE `+v.sql+` AND e.kind IN ('pageview', 'event') AND (`+strings.Join(anys, " OR ")+`)`, params...)
		if err != nil {
			return nil, err
		}
		row := Row{}
		if len(rows) > 0 {
			row = rows[0]
		}
		for i, goal := range chunk {
			out[goal.ID] = GoalTotals{Conversions: numInt(row[fmt.Sprintf("c%d", i)]), Visitors: numInt(row[fmt.Sprintf("v%d", i)]), Revenue: round2(num(row[fmt.Sprintf("r%d", i)]))}
		}
	}
	return out, nil
}

func (s *Store) revenueSQL(goal GoalRow) sqlPart {
	if goal.ValueMode == "prop" && goal.ValueProp != "" {
		value := s.propValue(goal.ValueProp)
		return sqlPart{"SUM(" + value.sql + ")", value.params}
	}
	// Cast, so Postgres does not read the bound value as a bigint and refuse 9.99.
	if goal.ValueMode == "fixed" {
		return sqlPart{"COUNT(*) * CAST(? AS " + s.double() + ")", []any{goal.Value}}
	}
	return sqlPart{"0", nil}
}

// GoalTotals is one goal's conversions, converting visitors, and revenue for a query's range and filters.
func (s *Store) GoalTotals(ctx context.Context, query Query, goal GoalRow) (GoalTotals, error) {
	v := visitRows(query.Filters, query.Site, query.From, query.To, s.dialect())
	scope := s.goalScope(goal)
	revenue := s.revenueSQL(goal)
	params := append(append(append([]any{}, revenue.params...), v.params...), scope.params...)
	rows, err := s.db.All(ctx, `SELECT COUNT(*) AS conversions, COUNT(DISTINCT e.visitor) AS visitors, `+revenue.sql+` AS revenue
       FROM `+v.from+` WHERE `+v.sql+` AND `+scope.sql, params...)
	if err != nil {
		return GoalTotals{}, err
	}
	row := Row{}
	if len(rows) > 0 {
		row = rows[0]
	}
	return GoalTotals{Conversions: numInt(row["conversions"]), Visitors: numInt(row["visitors"]), Revenue: round2(num(row["revenue"]))}, nil
}

// GoalBreakdown is a goal's conversions split by where the visit came from
// (source, channel), or by the page it happened on (path).
func (s *Store) GoalBreakdown(ctx context.Context, query Query, goal GoalRow, by string, limit int) ([]GoalBreakdownRow, error) {
	v := visitRows(query.Filters, query.Site, query.From, query.To, s.dialect())
	col := "s." + by
	if by == "path" {
		col = "e.path"
	}
	scope := s.goalScope(goal)
	revenue := s.revenueSQL(goal)
	params := append(append(append([]any{}, revenue.params...), v.params...), scope.params...)
	params = append(params, int64(limit))
	rows, err := s.db.All(ctx, `SELECT `+col+` AS value, COUNT(*) AS conversions, COUNT(DISTINCT e.visitor) AS visitors, `+revenue.sql+` AS revenue
       FROM `+v.from+` WHERE `+v.sql+` AND `+scope.sql+`
       GROUP BY `+col+` ORDER BY conversions DESC, `+col+s.textOrder()+` LIMIT ?`, params...)
	if err != nil {
		return nil, err
	}
	out := []GoalBreakdownRow{}
	for _, r := range rows {
		out = append(out, GoalBreakdownRow{Value: strOr(r["value"], ""), GoalTotals: GoalTotals{Conversions: numInt(r["conversions"]), Visitors: numInt(r["visitors"]), Revenue: round2(num(r["revenue"]))}})
	}
	return out, nil
}

// GoalSeries is a goal's conversions and revenue in each bucket, by when each visit started.
func (s *Store) GoalSeries(ctx context.Context, site string, filters []Filter, goal GoalRow, buckets []Bucket) ([]GoalSeriesPoint, error) {
	if len(buckets) == 0 {
		return []GoalSeriesPoint{}, nil
	}
	scope := s.goalScope(goal)
	revenue := s.revenueSQL(goal)
	// Each bucket binds three values; the rest are fixed. As many buckets a statement as keep it under D1's 100.
	fixed := len(revenue.params) + len(scope.params) + len(visitRows(filters, site, 0, 0, s.dialect()).params)
	size := max(1, min(bucketsPerQuery, (maxParams-fixed)/3))
	if len(buckets) > size {
		out := []GoalSeriesPoint{}
		for i := 0; i < len(buckets); i += size {
			piece, err := s.GoalSeries(ctx, site, filters, goal, buckets[i:min(i+size, len(buckets))])
			if err != nil {
				return nil, err
			}
			out = append(out, piece...)
		}
		return out, nil
	}
	v := visitRows(filters, site, buckets[0].Start, buckets[len(buckets)-1].End, s.dialect())
	params := append(bucketParams(buckets), revenue.params...)
	params = append(append(params, v.params...), scope.params...)
	rows, err := s.db.All(ctx, `WITH b (i, bs, be) AS (`+bucketTable(s.dialect(), buckets)+`)
       SELECT b.i AS i, COUNT(*) AS conversions, `+revenue.sql+` AS revenue
       FROM `+v.from+` CROSS JOIN b
       WHERE `+v.sql+` AND s.started_at >= b.bs AND s.started_at < b.be AND `+scope.sql+`
       GROUP BY b.i`, params...)
	if err != nil {
		return nil, err
	}
	found := map[int64]Row{}
	for _, r := range rows {
		found[numInt(r["i"])] = r
	}
	out := make([]GoalSeriesPoint, len(buckets))
	for i, b := range buckets {
		r := found[int64(i)]
		out[i] = GoalSeriesPoint{Start: b.Start, Conversions: numInt(r["conversions"]), Revenue: round2(num(r["revenue"]))}
	}
	return out, nil
}

// GoalConversions are a goal's newest conversions in a query's range, newest first, each with where its visit came from.
func (s *Store) GoalConversions(ctx context.Context, query Query, goal GoalRow, limit int) ([]GoalConversion, error) {
	v := visitRows(query.Filters, query.Site, query.From, query.To, s.dialect())
	scope := s.goalScope(goal)
	value := s.revenueValue(goal)
	params := append(append(append([]any{}, value.params...), v.params...), scope.params...)
	params = append(params, int64(limit))
	rows, err := s.db.All(ctx, `SELECT e.session AS session, e.ts AS ts, e.path AS path, `+value.sql+` AS value,
         s.source AS source, s.channel AS channel, s.country AS country, s.device AS device
       FROM `+v.from+` WHERE `+v.sql+` AND `+scope.sql+`
       ORDER BY e.ts DESC, e.session LIMIT ?`, params...)
	if err != nil {
		return nil, err
	}
	out := []GoalConversion{}
	for _, r := range rows {
		out = append(out, GoalConversion{Session: strOr(r["session"], ""), Ts: numInt(r["ts"]), Path: strOr(r["path"], ""), Value: round2(num(r["value"])),
			Source: strOr(r["source"], ""), Channel: strOr(r["channel"], ""), Country: strOr(r["country"], ""), Device: strOr(r["device"], "")})
	}
	return out, nil
}

// ConversionPath is the way to a conversion: the visit it happened in, up to its last conversion of the goal,
// after the same person's earlier visits that day. Visits are joined only by the visitor id, which lasts one
// day, so anything before that day, or on another browser or device, is not here. Imported visits stand
// alone, as their ids came from another tool. Nil when the visit is not the site's or never converted.
func (s *Store) ConversionPath(ctx context.Context, site, session string, goal GoalRow) ([]PathVisit, error) {
	const columns = `id, visitor, started_at, imported, source, channel, referrer_host, utm_campaign, country, device, browser`
	found, err := s.db.All(ctx, `SELECT `+columns+` FROM rl_sessions s WHERE s.site = ? AND s.id = ? AND `+isVisit, site, session)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	own := found[0]
	startedAt := numInt(own["started_at"])
	visitor := strOr(own["visitor"], "")
	visits := []Row{own}
	if visitor != "" && num(own["imported"]) == 0 {
		visits, err = s.db.All(ctx, `SELECT `+columns+` FROM rl_sessions s WHERE s.site = ? AND s.visitor = ? AND s.started_at >= ? AND s.started_at <= ? AND `+isVisit+`
         ORDER BY s.started_at DESC, s.id LIMIT ?`, site, visitor, startedAt-EventTailMs, startedAt, int64(PathVisits))
		if err != nil {
			return nil, err
		}
		slices.Reverse(visits)
	}
	// The visit itself always ends the path, even beside another that started in the same millisecond.
	kept := []Row{}
	for _, v := range visits {
		if str(v["id"]) != session {
			kept = append(kept, v)
		}
	}
	kept = append(kept, own)
	ids := make([]any, len(kept))
	for i, v := range kept {
		ids[i] = str(v["id"])
	}
	scope := s.goalScope(goal)
	value := s.revenueValue(goal)
	marks := `e.site = ? AND e.ts >= ? AND e.ts < ? AND e.session IN (` + placeholders(len(ids)) + `)`
	markParams := append([]any{site, numInt(kept[0]["started_at"]), startedAt + EventTailMs}, ids...)
	steps, err := s.db.All(ctx, `SELECT e.session AS session, e.ts AS ts, e.kind AS kind, e.path AS path, e.name AS name FROM rl_events e
       WHERE `+marks+` AND e.kind IN ('pageview', 'event') ORDER BY e.ts DESC LIMIT ?`, append(slices.Clone(markParams), int64(pathRows))...)
	if err != nil {
		return nil, err
	}
	params := append(append(append([]any{}, value.params...), markParams...), scope.params...)
	conversions, err := s.db.All(ctx, `SELECT e.session AS session, e.ts AS ts, e.kind AS kind, e.path AS path, e.name AS name, `+value.sql+` AS value FROM rl_events e
       WHERE `+marks+` AND `+scope.sql+` ORDER BY e.ts DESC LIMIT ?`, append(params, int64(pathRows))...)
	if err != nil {
		return nil, err
	}
	if !slices.ContainsFunc(conversions, func(c Row) bool { return str(c["session"]) == session }) {
		return nil, nil
	}
	key := func(r Row) string {
		named := r["path"]
		if str(r["kind"]) == "event" {
			named = r["name"]
		}
		return fmt.Sprintf("%s\x00%d\x00%s\x00%s", str(r["session"]), numInt(r["ts"]), str(r["kind"]), str(named))
	}
	worth := map[string]float64{}
	for _, c := range conversions {
		worth[key(c)] = round2(num(c["value"]))
	}
	// Read newest first, so a long day keeps the visit that converted; a page and the event it sent in the
	// same millisecond read page first.
	slices.SortStableFunc(steps, func(a, b Row) int {
		if d := numInt(a["ts"]) - numInt(b["ts"]); d != 0 {
			return int(min(max(d, -1), 1))
		}
		if str(a["kind"]) == str(b["kind"]) {
			return 0
		}
		if str(a["kind"]) == "pageview" {
			return -1
		}
		return 1
	})
	out := make([]PathVisit, 0, len(kept))
	for _, v := range kept {
		id := str(v["id"])
		list := []PathStep{}
		for _, row := range steps {
			if str(row["session"]) != id {
				continue
			}
			step := PathStep{Kind: "page", Value: strOr(row["path"], ""), Ts: numInt(row["ts"])}
			if str(row["kind"]) == "event" {
				step = PathStep{Kind: "event", Value: strOr(row["name"], ""), Ts: numInt(row["ts"])}
			}
			if amount, ok := worth[key(row)]; ok {
				step.Conversion, step.Amount = true, amount
			}
			// A page seen again straight after itself is a refresh, unless the second view is the one that converted.
			if n := len(list); step.Kind == "page" && n > 0 && list[n-1].Kind == "page" && list[n-1].Value == step.Value && !step.Conversion {
				continue
			}
			list = append(list, step)
		}
		// The converting visit ends at its last conversion: what came after is not on the way to it.
		if id == session {
			end := 0
			for i, step := range list {
				if step.Conversion {
					end = i + 1
				}
			}
			list = list[:end]
		}
		skipped, skippedAt := 0, 0
		if len(list) > pathSteps {
			// The start of a long visit says how it began, and its end how it got to the goal.
			skipped, skippedAt = len(list)-pathSteps, pathHead
			list = append(list[:pathHead:pathHead], list[len(list)-(pathSteps-pathHead):]...)
		}
		out = append(out, PathVisit{Session: id, StartedAt: numInt(v["started_at"]), Source: strOr(v["source"], ""), Channel: strOr(v["channel"], ""),
			ReferrerHost: strOr(v["referrer_host"], ""), UtmCampaign: strOr(v["utm_campaign"], ""), Country: strOr(v["country"], ""),
			Device: strOr(v["device"], ""), Browser: strOr(v["browser"], ""), Steps: list, Skipped: skipped, SkippedAt: skippedAt})
	}
	return out, nil
}

// LinkDomains are the custom link domains, by name.
func (s *Store) LinkDomains(ctx context.Context) ([]LinkDomain, error) {
	rows, err := s.db.All(ctx, `SELECT domain, site FROM rl_link_domains ORDER BY domain`)
	if err != nil {
		return nil, err
	}
	out := []LinkDomain{}
	for _, r := range rows {
		out = append(out, LinkDomain{Domain: str(r["domain"]), Site: str(r["site"])})
	}
	return out, nil
}

// AddLinkDomain records a link domain for a site.
func (s *Store) AddLinkDomain(ctx context.Context, domain, site string, now int64) error {
	return s.db.Run(ctx, upsert(s.dialect(), "rl_link_domains", []string{"domain", "site", "created_at"}, []string{"domain"}, nil), domain, site, now)
}

// RemoveLinkDomain removes a domain. Its links keep it as their home and
// fall back to the app's own link path until the domain is added again.
func (s *Store) RemoveLinkDomain(ctx context.Context, domain string) error {
	return s.db.Run(ctx, `DELETE FROM rl_link_domains WHERE domain = ?`, domain)
}

// Links are a site's links, newest first, with their clicks in a range.
// Clicks imported as daily counts have no visitor, so they add to clicks only.
func (s *Store) Links(ctx context.Context, site string, from, to int64) ([]LinkWithStats, error) {
	rows, err := s.db.All(ctx, `SELECT l.*, COALESCE(c.clicks, 0) AS clicks, COALESCE(c.visitors, 0) AS visitors
       FROM rl_links l LEFT JOIN (
         SELECT link, COUNT(*) AS clicks, COUNT(DISTINCT NULLIF(visitor, '')) AS visitors FROM rl_events
         WHERE site = ? AND kind = 'click' AND ts >= ? AND ts < ? GROUP BY link
       ) c ON c.link = l.id
       WHERE l.site = ? AND l.deleted_at IS NULL
       ORDER BY l.created_at DESC, l.id`, site, from, to, site)
	if err != nil {
		return nil, err
	}
	out := []LinkWithStats{}
	for _, r := range rows {
		out = append(out, LinkWithStats{LinkRow: linkRow(r), Clicks: numInt(r["clicks"]), Visitors: numInt(r["visitors"])})
	}
	return out, nil
}

// LinkSeries is one link's clicks per bucket.
func (s *Store) LinkSeries(ctx context.Context, site, link string, buckets []Bucket) ([]LinkSeriesPoint, error) {
	if len(buckets) == 0 {
		return []LinkSeriesPoint{}, nil
	}
	if len(buckets) > bucketsPerQuery {
		out := []LinkSeriesPoint{}
		for i := 0; i < len(buckets); i += bucketsPerQuery {
			piece, err := s.LinkSeries(ctx, site, link, buckets[i:min(i+bucketsPerQuery, len(buckets))])
			if err != nil {
				return nil, err
			}
			out = append(out, piece...)
		}
		return out, nil
	}
	params := append(bucketParams(buckets), link, site)
	rows, err := s.db.All(ctx, `WITH b (i, bs, be) AS (`+bucketTable(s.dialect(), buckets)+`)
       SELECT b.i AS i, COUNT(*) AS clicks, COUNT(DISTINCT NULLIF(e.visitor, '')) AS visitors
       FROM b JOIN rl_events e ON e.link = ? AND e.ts >= b.bs AND e.ts < b.be
       WHERE e.site = ? AND e.kind = 'click' GROUP BY b.i`, params...)
	if err != nil {
		return nil, err
	}
	found := map[int64]Row{}
	for _, r := range rows {
		found[numInt(r["i"])] = r
	}
	out := make([]LinkSeriesPoint, len(buckets))
	for i, b := range buckets {
		r := found[int64(i)]
		out[i] = LinkSeriesPoint{Start: b.Start, Clicks: numInt(r["clicks"]), Visitors: numInt(r["visitors"])}
	}
	return out, nil
}

// LinkBreakdown is one link's clicks by a visit dimension: where they came
// from, where they were, what they used.
func (s *Store) LinkBreakdown(ctx context.Context, site, link string, from, to int64, dimension string, limit int) ([]BreakdownRow, error) {
	col := "s." + sessionColumn(dimension)
	rows, err := s.db.All(ctx, `SELECT `+col+` AS value, COUNT(*) AS clicks, COUNT(DISTINCT e.visitor) AS visitors
       FROM rl_events e JOIN rl_sessions s ON s.id = e.session
       WHERE e.site = ? AND e.link = ? AND e.kind = 'click' AND e.ts >= ? AND e.ts < ? AND `+col+` <> ''
       GROUP BY `+col+` ORDER BY clicks DESC, `+col+s.textOrder()+` LIMIT ?`, site, link, from, to, int64(limit))
	if err != nil {
		return nil, err
	}
	out := []BreakdownRow{}
	for _, r := range rows {
		out = append(out, BreakdownRow{Value: str(r["value"]), Visitors: numInt(r["visitors"]), Events: i64(numInt(r["clicks"]))})
	}
	return out, nil
}

// Reports

// FirstOwnVisit is when Runlight itself first counted a visit, leaving out imported history.
func (s *Store) FirstOwnVisit(ctx context.Context, site string) (*int64, error) {
	// A session opened only by a short link click is not a visit, so it does not count as the first.
	rows, err := s.db.All(ctx, `SELECT MIN(started_at) AS t FROM rl_sessions s WHERE s.site = ? AND s.imported = 0 AND `+isVisit, site)
	return nullableTime(rows), err
}

// FirstClick is when the site's oldest short link click was, or nil with none: a click imported as a daily
// count belongs to no visit, so it may be older than any.
func (s *Store) FirstClick(ctx context.Context, site string) (*int64, error) {
	rows, err := s.db.All(ctx, `SELECT MIN(ts) AS t FROM rl_events WHERE site = ? AND kind = 'click'`, site)
	return nullableTime(rows), err
}

// FirstSeen is when the site's first visit was recorded, or nil with no data yet.
func (s *Store) FirstSeen(ctx context.Context, site string) (*int64, error) {
	rows, err := s.db.All(ctx, `SELECT MIN(started_at) AS t FROM rl_sessions WHERE site = ?`, site)
	return nullableTime(rows), err
}

// Visitors is just the visitor count from Stats, in one query, for conversion rates.
func (s *Store) Visitors(ctx context.Context, query Query) (int64, error) {
	// Built days add up their visitors, as the stats do.
	rolled, err := s.rolledStats(ctx, query)
	if err != nil {
		return 0, err
	}
	if rolled != nil {
		return rolled.Visitors, nil
	}
	scope := visitScope(query.Filters, query.Site, query.From, query.To, s.dialect())
	rows, err := s.db.All(ctx, `SELECT COUNT(DISTINCT s.visitor) AS visitors FROM rl_sessions s WHERE s.site = ? AND s.started_at >= ? AND s.started_at < ? AND `+isVisit+scope.sql,
		append([]any{query.Site, query.From, query.To}, scope.params...)...)
	if err != nil || len(rows) == 0 {
		return 0, err
	}
	return numInt(rows[0]["visitors"]), nil
}

func pvColumn(pv *sqlPart) string {
	if pv != nil {
		return "COALESCE(pv.n, 0)"
	}
	return "s.pageviews"
}

func pvJoin(pv *sqlPart) string {
	if pv != nil {
		return "LEFT JOIN " + pv.sql + " pv ON pv.session = s.id"
	}
	return ""
}

func pvParams(pv *sqlPart) []any {
	if pv != nil {
		return pv.params
	}
	return nil
}

// Stats are a range's headline numbers.
func (s *Store) Stats(ctx context.Context, query Query) (Stats, error) {
	rolled, err := s.rolledStats(ctx, query)
	if err != nil {
		return Stats{}, err
	}
	if rolled != nil {
		return *rolled, nil
	}
	// Filtered or not, the numbers describe visits that started in the range (see visitScope).
	scope := visitScope(query.Filters, query.Site, query.From, query.To, s.dialect())
	pv := pageviewsOf(query.Filters, query.Site, query.From, query.To, s.dialect())
	params := append(append([]any{}, pvParams(pv)...), query.Site, query.From, query.To)
	params = append(params, scope.params...)
	rows, err := s.db.All(ctx, `SELECT COUNT(DISTINCT s.visitor) AS visitors, COUNT(*) AS visits, SUM(`+pvColumn(pv)+`) AS pageviews,
         SUM(CASE WHEN `+bounce+` THEN 1 ELSE 0 END) AS bounced, SUM(`+duration+`) AS duration
       FROM rl_sessions s `+pvJoin(pv)+`
       WHERE s.site = ? AND s.started_at >= ? AND s.started_at < ? AND `+isVisit+scope.sql, params...)
	if err != nil {
		return Stats{}, err
	}
	row := Row{}
	if len(rows) > 0 {
		row = rows[0]
	}
	return *statsOf(num(row["visitors"]), num(row["visits"]), num(row["pageviews"]), num(row["bounced"]), num(row["duration"])), nil
}

// Series is the chart: each bucket's numbers.
func (s *Store) Series(ctx context.Context, site string, filters []Filter, buckets []Bucket) ([]SeriesPoint, error) {
	if len(buckets) == 0 {
		return []SeriesPoint{}, nil
	}
	if len(buckets) > bucketsPerQuery {
		out := []SeriesPoint{}
		for i := 0; i < len(buckets); i += bucketsPerQuery {
			piece, err := s.Series(ctx, site, filters, buckets[i:min(i+bucketsPerQuery, len(buckets))])
			if err != nil {
				return nil, err
			}
			out = append(out, piece...)
		}
		return out, nil
	}
	first, last := buckets[0].Start, buckets[len(buckets)-1].End
	params := bucketParams(buckets)
	// Filtered or not, each bucket counts the visits that started in it (see visitScope).
	scope := visitScope(filters, site, first, last, s.dialect())
	pv := pageviewsOf(filters, site, first, last, s.dialect())
	// Built days that fit inside one bucket come from rollups; the rest from the visits.
	plan, err := s.rollupPlan(ctx, site, filters, first, last)
	if err != nil {
		return nil, err
	}
	inBucket := func(d builtDay) int {
		for i, b := range buckets {
			if b.Start <= d.start && d.end <= b.End {
				return i
			}
		}
		return -1
	}
	used := []builtDay{}
	if plan != nil {
		for _, d := range plan.days {
			if inBucket(d) >= 0 {
				used = append(used, d)
			}
		}
	}
	var rest [][2]int64
	if len(used) > 0 {
		rest = [][2]int64{}
		from := first
		for _, d := range used {
			if d.start > from {
				rest = append(rest, [2]int64{from, d.start})
			}
			from = max(from, d.end)
		}
		if from < last {
			rest = append(rest, [2]int64{from, last})
		}
	}
	// MySQL joins the buckets to every visit of the site unless told the whole range as well.
	w := sqlPart{"1 = 1", nil}
	if rest != nil {
		w = within(rest)
	} else if s.dialect() == "mysql" {
		w = within([][2]int64{{first, last}})
	}
	// Filters and scattered unbuilt days add values of their own; when they would pass D1's 100, the
	// buckets go in halves.
	if len(params)+1+len(w.params)+len(scope.params)+len(pvParams(pv)) > maxParams && len(buckets) > 1 {
		half := (len(buckets) + 1) / 2
		a, err := s.Series(ctx, site, filters, buckets[:half])
		if err != nil {
			return nil, err
		}
		b, err := s.Series(ctx, site, filters, buckets[half:])
		if err != nil {
			return nil, err
		}
		return append(a, b...), nil
	}
	type sum struct{ visitors, n, views, bounced, duration float64 }
	sums := map[int]*sum{}
	bump := func(i int, row Row) {
		into, ok := sums[i]
		if !ok {
			into = &sum{}
			sums[i] = into
		}
		into.visitors += num(row["visitors"])
		into.n += num(row["n"])
		into.views += num(row["views"])
		into.bounced += num(row["bounced"])
		into.duration += num(row["duration"])
	}
	if len(used) > 0 {
		rolled, err := s.db.All(ctx, `SELECT day, visitors, visits AS n, pageviews AS views, bounced, duration FROM rl_rollups WHERE site = ? AND dim = '' AND day IN (`+builtDays+`)`,
			site, site, first, last)
		if err != nil {
			return nil, err
		}
		at := map[string]int{}
		for _, d := range used {
			at[d.day] = inBucket(d)
		}
		for _, row := range rolled {
			if i, ok := at[str(row["day"])]; ok {
				bump(i, row)
			}
		}
	}
	params = append(params, site)
	params = append(params, pvParams(pv)...)
	params = append(params, scope.params...)
	params = append(params, w.params...)
	rows, err := s.db.All(ctx, `WITH b (i, bs, be) AS (`+bucketTable(s.dialect(), buckets)+`)
       SELECT b.i AS i, COUNT(DISTINCT s.visitor) AS visitors, COUNT(*) AS n, SUM(`+pvColumn(pv)+`) AS views,
         SUM(CASE WHEN `+bounce+` THEN 1 ELSE 0 END) AS bounced, SUM(`+duration+`) AS duration
       FROM b JOIN rl_sessions s ON s.site = ? AND s.started_at >= b.bs AND s.started_at < b.be
       `+pvJoin(pv)+`
       WHERE `+isVisit+scope.sql+` AND `+w.sql+`
       GROUP BY b.i`, params...)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		bump(int(numInt(row["i"])), row)
	}
	out := make([]SeriesPoint, len(buckets))
	for i, b := range buckets {
		row := sums[i]
		if row == nil {
			row = &sum{}
		}
		p := SeriesPoint{Start: b.Start, Visitors: int64(row.visitors), Visits: int64(row.n), Pageviews: int64(row.views)}
		if row.n > 0 {
			p.ViewsPerVisit = round2(row.views / row.n)
			p.BounceRate = row.bounced / row.n
			p.VisitDuration = jsRound(row.duration / row.n)
		}
		out[i] = p
	}
	return out, nil
}

// HostnameSuggestions seeks one matching pageview's hostname at a time, in byte order, skipping the rest of
// a hostname's rows before the next seek, so it never counts totals.
func (s *Store) HostnameSuggestions(ctx context.Context, query Query, limit int) ([]HostnameSuggestion, error) {
	v := visitRows(query.Filters, query.Site, query.From, query.To, s.dialect())
	within := rowScope(query.Filters, []string{"page", "hostname"}, s.dialect())
	table := "rl_events e"
	if s.dialect() == "sqlite" {
		table = "rl_events e INDEXED BY rl_events_hostname_suggest"
	}
	rows := []HostnameSuggestion{}
	var after *string
	for len(rows) < limit {
		seek := ""
		params := append(append([]any{}, v.params...), within.params...)
		if after != nil {
			seek = " AND e.hostname" + s.textOrder() + " > ?"
			params = append(params, *after)
		}
		found, err := s.db.All(ctx, `SELECT e.hostname AS value FROM `+table+` CROSS JOIN rl_sessions s
         WHERE `+v.sql+` AND e.kind = 'pageview'`+within.sql+seek+`
         ORDER BY e.hostname`+s.textOrder()+` LIMIT 1`, params...)
		if err != nil {
			return nil, err
		}
		if len(found) == 0 {
			break
		}
		value := str(found[0]["value"])
		after = &value
		rows = append(rows, HostnameSuggestion{Value: value})
	}
	return rows, nil
}

// Breakdown is a dimension's values for a range, most visited first.
func (s *Store) Breakdown(ctx context.Context, query Query, dimension string, limit, offset int) ([]BreakdownRow, error) {
	page := []any{int64(limit), int64(offset)}
	if dimension == "ai_agent" {
		// A fetch's title holds its address check (see Runlight.Observe); only "verified" is not claimed.
		claimed := "CASE WHEN e.title = 'verified' THEN 0 ELSE 1 END"
		rows, err := s.db.All(ctx, `SELECT e.name AS value, `+claimed+` AS claimed, COUNT(*) AS fetches FROM rl_events e
         WHERE e.site = ? AND e.ts >= ? AND e.ts < ? AND e.kind = 'fetch'
         GROUP BY e.name, `+claimed+` ORDER BY fetches DESC, e.name`+s.textOrder()+`, claimed LIMIT ? OFFSET ?`, append([]any{query.Site, query.From, query.To}, page...)...)
		if err != nil {
			return nil, err
		}
		out := []BreakdownRow{}
		for _, r := range rows {
			claimed := numInt(r["claimed"]) == 1
			out = append(out, BreakdownRow{Value: str(r["value"]), Visitors: 0, Fetches: i64(numInt(r["fetches"])), Claimed: &claimed})
		}
		return out, nil
	}
	if dimension == "ai_page" {
		rows, err := s.db.All(ctx, `SELECT e.path AS value, COUNT(*) AS fetches FROM rl_events e
         WHERE e.site = ? AND e.ts >= ? AND e.ts < ? AND e.kind = 'fetch'
         GROUP BY e.path ORDER BY fetches DESC, e.path`+s.textOrder()+` LIMIT ? OFFSET ?`, append([]any{query.Site, query.From, query.To}, page...)...)
		if err != nil {
			return nil, err
		}
		out := []BreakdownRow{}
		for _, r := range rows {
			out = append(out, BreakdownRow{Value: str(r["value"]), Visitors: 0, Fetches: i64(numInt(r["fetches"]))})
		}
		return out, nil
	}

	rolled, ok, err := s.rolledBreakdown(ctx, query, dimension, limit, offset)
	if err != nil {
		return nil, err
	}
	if ok {
		return rolled, nil
	}

	// Filtered or not, the visits are those that started in the range (see visitScope).
	scope := visitScope(query.Filters, query.Site, query.From, query.To, s.dialect())
	if IsSessionDimension(dimension) {
		pv := pageviewsOf(query.Filters, query.Site, query.From, query.To, s.dialect())
		col := "s." + sessionColumn(dimension)
		entryExit := dimension == "entry" || dimension == "exit"
		order := "visitors DESC, visits DESC"
		if entryExit {
			order = "visits DESC"
		}
		params := append(append([]any{}, pvParams(pv)...), query.Site, query.From, query.To)
		params = append(append(params, scope.params...), page...)
		rows, err := s.db.All(ctx, `SELECT `+col+` AS value, COUNT(DISTINCT s.visitor) AS visitors, COUNT(*) AS visits, SUM(`+pvColumn(pv)+`) AS pageviews,
           SUM(CASE WHEN `+bounce+` THEN 1 ELSE 0 END) AS bounced, SUM(`+duration+`) AS duration
         FROM rl_sessions s `+pvJoin(pv)+`
         WHERE s.site = ? AND s.started_at >= ? AND s.started_at < ? AND `+isVisit+scope.sql+` AND `+col+` <> ''
         GROUP BY `+col+` ORDER BY `+order+`, `+col+s.textOrder()+` LIMIT ? OFFSET ?`, params...)
		if err != nil {
			return nil, err
		}
		out := []BreakdownRow{}
		for _, r := range rows {
			visits := num(r["visits"])
			row := BreakdownRow{Value: str(r["value"]), Visitors: numInt(r["visitors"]), Visits: i64(int64(visits)), BounceRate: f64(0)}
			if visits > 0 {
				row.BounceRate = f64(num(r["bounced"]) / visits)
			}
			if !entryExit {
				row.Pageviews = i64(numInt(r["pageviews"]))
				row.VisitDuration = i64(0)
				if visits > 0 {
					row.VisitDuration = i64(jsRound(num(r["duration"]) / visits))
				}
			}
			out = append(out, row)
		}
		return out, nil
	}

	// Rows from the visits that started in the range and that the filters pick, narrowed by any filter on
	// the same kind of row ("page is /pricing" on pages), as the rollups count them.
	withinVisits := func(dimensions []string) (sqlPart, int64) {
		rows := rowScope(query.Filters, dimensions, s.dialect())
		params := append([]any{query.Site, query.From, query.To}, scope.params...)
		return sqlPart{
			" AND e.session IN (SELECT s.id FROM rl_sessions s WHERE s.site = ? AND s.started_at >= ? AND s.started_at < ? AND " + isVisit + scope.sql + ")" + rows.sql,
			append(params, rows.params...),
		}, query.To + EventTailMs
	}

	if dimension == "page" || dimension == "hostname" {
		c, _ := lookupDimension(eventDimensions, dimension)
		col := "e." + c
		w, to := withinVisits([]string{"page", "hostname"})
		params := append([]any{query.Site, query.From, to}, w.params...)
		rows, err := s.db.All(ctx, `SELECT `+col+` AS value, COUNT(DISTINCT e.visitor) AS visitors, COUNT(*) AS pageviews, `+liveViews+` AS views
         FROM rl_events e
         WHERE e.site = ? AND e.ts >= ? AND e.ts < ? AND e.kind = 'pageview'`+w.sql+`
         GROUP BY `+col+` ORDER BY visitors DESC, pageviews DESC, `+col+s.textOrder()+` LIMIT ? OFFSET ?`, append(params, page...)...)
		if err != nil {
			return nil, err
		}
		out := []BreakdownRow{}
		live := map[string]float64{}
		for _, r := range rows {
			out = append(out, BreakdownRow{Value: str(r["value"]), Visitors: numInt(r["visitors"]), Pageviews: i64(numInt(r["pageviews"]))})
			live[str(r["value"])] = num(r["views"])
		}
		if dimension == "page" && len(out) > 0 {
			// Each pageview's engaged time added up and its deepest scroll, then the mean over pageviews. Filters add
			// values of their own, so fewer paths go in each statement, keeping it within D1's 100.
			size := max(1, min(valuesPerQuery, maxParams-3-len(w.params)))
			byPath := map[string]Row{}
			for i := 0; i < len(out); i += size {
				piece := out[i:min(i+size, len(out))]
				values := make([]any, len(piece))
				for k, row := range piece {
					values[k] = row.Value
				}
				p := append(append([]any{query.Site, query.From, to}, w.params...), values...)
				times, err := s.db.All(ctx, `SELECT value, SUM(total) AS total, COUNT(*) AS views, AVG(deepest) AS scroll FROM (
               SELECT e.path AS value, SUM(e.engaged_ms) AS total, MAX(e.scroll) AS deepest
               FROM rl_events e WHERE e.site = ? AND e.ts >= ? AND e.ts < ? AND e.kind = 'engagement'`+w.sql+`
               AND e.path IN (`+placeholders(len(piece))+`) GROUP BY e.path, e.pageview) t GROUP BY value`, p...)
				if err != nil {
					return nil, err
				}
				for _, t := range times {
					byPath[str(t["value"])] = t
				}
			}
			for i := range out {
				time, ok := byPath[out[i].Value]
				views := live[out[i].Value]
				out[i].TimeOnPage = i64(0)
				if ok && views != 0 {
					out[i].TimeOnPage = i64(jsRound(num(time["total"]) / views))
				}
				out[i].ScrollDepth = i64(0)
				if ok && time["scroll"] != nil {
					out[i].ScrollDepth = i64(jsRound(num(time["scroll"])))
				}
			}
		}
		return out, nil
	}

	if dimension == "event" {
		w, to := withinVisits([]string{"event"})
		params := append([]any{query.Site, query.From, to}, w.params...)
		rows, err := s.db.All(ctx, `SELECT e.name AS value, COUNT(DISTINCT e.visitor) AS visitors, COUNT(*) AS events
         FROM rl_events e
         WHERE e.site = ? AND e.ts >= ? AND e.ts < ? AND e.kind = 'event'`+w.sql+`
         GROUP BY e.name ORDER BY visitors DESC, events DESC, e.name`+s.textOrder()+` LIMIT ? OFFSET ?`, append(params, page...)...)
		if err != nil {
			return nil, err
		}
		out := []BreakdownRow{}
		for _, r := range rows {
			out = append(out, BreakdownRow{Value: str(r["value"]), Visitors: numInt(r["visitors"]), Events: i64(numInt(r["events"]))})
		}
		return out, nil
	}
	return []BreakdownRow{}, nil
}

// Hourly is visits by quarter hour since the epoch, which the caller folds
// into local weekdays and hours, keeping time zones (DST included) out of
// SQL. Quarters, not hours, so a site in a half-hour or 45-minute timezone
// (India, Nepal) folds each into the right local hour.
func (s *Store) Hourly(ctx context.Context, query Query) ([]HourlyRow, error) {
	plan, err := s.rollupPlan(ctx, query.Site, query.Filters, query.From, query.To)
	if err != nil {
		return nil, err
	}
	if plan != nil {
		sums := map[int64]*HourlyRow{}
		order := []int64{}
		bump := func(quarter int64, row Row) {
			into, ok := sums[quarter]
			if !ok {
				into = &HourlyRow{Quarter: quarter}
				sums[quarter] = into
				order = append(order, quarter)
			}
			into.Visits += numInt(row["visits"])
			into.Visitors += numInt(row["visitors"])
			into.Pageviews += numInt(row["pageviews"])
			into.Bounced += numInt(row["bounced"])
		}
		rolled, err := s.db.All(ctx, `SELECT value, visits, visitors, pageviews, bounced FROM rl_rollups WHERE site = ? AND dim = 'quarter' AND day IN (`+builtDays+`)`,
			query.Site, query.Site, query.From, query.To)
		if err != nil {
			return nil, err
		}
		for _, row := range rolled {
			bump(int64(js.Number(str(row["value"]))), row)
		}
		w := within(plan.rest)
		raw, err := s.db.All(ctx, `SELECT `+div(s.dialect(), "s.started_at", 900000)+` AS quarter, COUNT(*) AS visits, COUNT(DISTINCT s.visitor) AS visitors,
           SUM(s.pageviews) AS pageviews, SUM(CASE WHEN `+bounce+` THEN 1 ELSE 0 END) AS bounced
         FROM rl_sessions s WHERE s.site = ? AND `+w.sql+` AND `+isVisit+` GROUP BY 1`, append([]any{query.Site}, w.params...)...)
		if err != nil {
			return nil, err
		}
		for _, row := range raw {
			bump(int64(math.Floor(num(row["quarter"]))), row)
		}
		out := make([]HourlyRow, len(order))
		for i, q := range order {
			out[i] = *sums[q]
		}
		return out, nil
	}
	matching := visitScope(query.Filters, query.Site, query.From, query.To, s.dialect())
	// A page filter counts that page's views as pageviews here too, as the cards do.
	pv := pageviewsOf(query.Filters, query.Site, query.From, query.To, s.dialect())
	params := append(append([]any{}, pvParams(pv)...), query.Site, query.From, query.To)
	params = append(params, matching.params...)
	rows, err := s.db.All(ctx, `SELECT `+div(s.dialect(), "s.started_at", 900000)+` AS quarter, COUNT(*) AS visits, COUNT(DISTINCT s.visitor) AS visitors,
         SUM(`+pvColumn(pv)+`) AS pageviews, SUM(CASE WHEN `+bounce+` THEN 1 ELSE 0 END) AS bounced
       FROM rl_sessions s `+pvJoin(pv)+`
       WHERE s.site = ? AND s.started_at >= ? AND s.started_at < ? AND `+isVisit+matching.sql+`
       GROUP BY 1`, params...)
	if err != nil {
		return nil, err
	}
	out := []HourlyRow{}
	for _, r := range rows {
		out = append(out, HourlyRow{Quarter: int64(math.Floor(num(r["quarter"]))), Visits: numInt(r["visits"]), Visitors: numInt(r["visitors"]),
			Pageviews: numInt(r["pageviews"]), Bounced: numInt(r["bounced"])})
	}
	return out, nil
}

// Realtime is what is happening now: the last five minutes, and the last
// half hour minute by minute.
func (s *Store) Realtime(ctx context.Context, site string, now int64) (Realtime, error) {
	since := now - 5*60_000
	pairs := func(rows []Row) []ValueCount {
		out := []ValueCount{}
		for _, r := range rows {
			out = append(out, ValueCount{Value: str(r["value"]), Visitors: numInt(r["visitors"])})
		}
		return out
	}
	active, err := s.db.All(ctx, `SELECT COUNT(DISTINCT visitor) AS n FROM rl_events WHERE site = ? AND ts >= ? AND kind IN ('pageview', 'event', 'engagement')`, site, since)
	if err != nil {
		return Realtime{}, err
	}
	// Each visitor on the site is where their latest row says: a pageview, an event, or an engagement
	// ping from a tab still open. So the pages, sources, and countries share out the same visitors as
	// the count, rather than leaving out anyone whose pageview is older than the five minutes. Through
	// the kind and time index: SQLite otherwise reads the site's whole history by path.
	latest := `(SELECT e.visitor AS visitor, e.path AS path, e.session AS session,
        ROW_NUMBER() OVER (PARTITION BY e.visitor ORDER BY e.ts DESC, e.id DESC) AS n
      FROM ` + eventKindTable(s.dialect()) + `
      WHERE e.site = ? AND e.ts >= ? AND e.kind IN ('pageview', 'event', 'engagement') AND e.visitor IS NOT NULL) l`
	pages, err := s.db.All(ctx, `SELECT l.path AS value, COUNT(*) AS visitors FROM `+latest+`
       WHERE l.n = 1 GROUP BY l.path ORDER BY visitors DESC, l.path`+s.textOrder()+` LIMIT 10`, site, since)
	if err != nil {
		return Realtime{}, err
	}
	sources, err := s.db.All(ctx, `SELECT s.source AS value, COUNT(*) AS visitors FROM `+latest+` JOIN rl_sessions s ON s.id = l.session
       WHERE l.n = 1 GROUP BY s.source ORDER BY visitors DESC, s.source`+s.textOrder()+` LIMIT 10`, site, since)
	if err != nil {
		return Realtime{}, err
	}
	start := floorDiv(now, 60_000)*60_000 - 29*60_000
	perMinute, err := s.db.All(ctx, `SELECT `+div(s.dialect(), "(ts - ?)", 60000)+` AS m, COUNT(*) AS n FROM rl_events
       WHERE site = ? AND ts >= ? AND kind = 'pageview' GROUP BY 1`, start, site, start)
	if err != nil {
		return Realtime{}, err
	}
	minutes := make([]int64, 30)
	for _, row := range perMinute {
		index := int64(math.Floor(num(row["m"])))
		if index >= 0 && index < 30 {
			minutes[index] += numInt(row["n"])
		}
	}
	countries, err := s.db.All(ctx, `SELECT s.country AS value, COUNT(*) AS visitors FROM `+latest+` JOIN rl_sessions s ON s.id = l.session
       WHERE l.n = 1 AND s.country <> '' GROUP BY s.country ORDER BY visitors DESC, s.country`+s.textOrder()+` LIMIT 10`, site, since)
	if err != nil {
		return Realtime{}, err
	}
	cities, err := s.db.All(ctx, `SELECT s.country AS country, s.region AS region, s.city AS city, COUNT(*) AS visitors FROM `+latest+` JOIN rl_sessions s ON s.id = l.session
       WHERE l.n = 1 AND s.country <> '' GROUP BY s.country, s.region, s.city
       ORDER BY visitors DESC, s.country`+s.textOrder()+`, s.region`+s.textOrder()+`, s.city`+s.textOrder()+` LIMIT 100`, site, since)
	if err != nil {
		return Realtime{}, err
	}
	devices, err := s.db.All(ctx, `SELECT s.device AS value, COUNT(*) AS visitors FROM `+latest+` JOIN rl_sessions s ON s.id = l.session
       WHERE l.n = 1 AND s.device <> '' GROUP BY s.device ORDER BY visitors DESC, s.device`+s.textOrder()+` LIMIT 10`, site, since)
	if err != nil {
		return Realtime{}, err
	}
	recent, err := s.db.All(ctx, `SELECT e.ts, e.kind, e.path, e.name, s.country, s.city, s.source, s.device, s.browser FROM rl_events e JOIN rl_sessions s ON s.id = e.session
       WHERE e.site = ? AND e.ts >= ? AND e.kind IN ('pageview', 'event') ORDER BY e.ts DESC, e.id DESC LIMIT 20`, site, start)
	if err != nil {
		return Realtime{}, err
	}
	out := Realtime{Pages: pairs(pages), Sources: pairs(sources), Countries: pairs(countries), Devices: pairs(devices), Cities: []CityCount{}, Minutes: minutes, Recent: []RecentRow{}}
	if len(active) > 0 {
		out.Visitors = numInt(active[0]["n"])
	}
	for _, r := range cities {
		out.Cities = append(out.Cities, CityCount{Country: str(r["country"]), Region: strOr(r["region"], ""), City: strOr(r["city"], ""), Visitors: numInt(r["visitors"])})
	}
	for _, r := range recent {
		out.Recent = append(out.Recent, RecentRow{Ts: numInt(r["ts"]), Kind: str(r["kind"]), Path: strOr(r["path"], ""), Name: strOr(r["name"], ""),
			Country: strOr(r["country"], ""), City: strOr(r["city"], ""), Source: strOr(r["source"], ""), Device: strOr(r["device"], ""), Browser: strOr(r["browser"], "")})
	}
	return out, nil
}
