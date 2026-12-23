package dbtest

import (
	"context"
	"fmt"
	"testing"

	runlight "runlight.sh/go"
)

// Every table has a primary key on MySQL and MariaDB, and the daily totals
// version 13 made without one are given it with their rows kept.
func TestMysqlDailyTotalsAreGivenAPrimaryKey(t *testing.T) {
	for _, kind := range Kinds() {
		t.Run(kind.Name, func(t *testing.T) {
			ctx := context.Background()
			db := Open(t, kind)
			if db.Dialect() != "mysql" {
				t.Skip("only MySQL and MariaDB lacked the key")
			}
			run := func(query string) {
				t.Helper()
				if err := db.Run(ctx, query); err != nil {
					t.Fatal(err)
				}
			}
			all := func(query string) []map[string]any {
				t.Helper()
				rows, err := db.All(ctx, query)
				if err != nil {
					t.Fatal(err)
				}
				out := make([]map[string]any, len(rows))
				for i, row := range rows {
					out[i] = row
				}
				return out
			}
			migrate := func() {
				t.Helper()
				if err := runlight.NewStore(db).Migrate(ctx); err != nil {
					t.Fatal(err)
				}
			}
			const bare = `SELECT t.table_name AS name FROM information_schema.tables t WHERE t.table_schema = DATABASE() AND NOT EXISTS (SELECT 1 FROM information_schema.statistics s WHERE s.table_schema = t.table_schema AND s.table_name = t.table_name AND s.index_name = 'PRIMARY')`
			migrate()
			if got := all(bare); len(got) != 0 {
				t.Fatalf("tables without a primary key: %v", got)
			}
			// As version 13 made the table.
			run(`ALTER TABLE rl_rollups DROP COLUMN id`)
			run(`INSERT INTO rl_rollups (site, day, dim, value, visitors) VALUES ('a', '2026-12-01', 'page', '/x', 3), ('a', '2026-12-01', 'page', '/y', 4)`)
			run(`UPDATE rl_meta SET value = '13' WHERE "key" = 'schema'`)
			if got := all(bare); len(got) != 1 {
				t.Fatalf("want the daily totals alone without a key, got %v", got)
			}
			migrate()
			if got := all(bare); len(got) != 0 {
				t.Fatalf("tables without a primary key after the upgrade: %v", got)
			}
			row := all(`SELECT SUM(visitors) AS n, COUNT(DISTINCT id) AS ids FROM rl_rollups`)[0]
			if got := fmt.Sprint(row["n"], " ", row["ids"]); got != "7 2" {
				t.Fatalf("rows after the upgrade: %s", got)
			}
		})
	}
}
