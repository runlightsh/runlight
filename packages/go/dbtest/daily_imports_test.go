package dbtest

import (
	"fmt"
	"regexp"
	"testing"

	runlight "runlight.sh/go"
	"runlight.sh/go/internal/js"
	"runlight.sh/go/internal/web"
)

// importedRow is a day's totals as the dashboard sends them, with the numbers not given at zero.
func importedRow(day, dim, value string, numbers ...any) *js.Object {
	o := js.NewObject("day", day, "dim", dim, "value", value, "visitors", 0.0, "visits", 0.0, "pageviews", 0.0, "bounced", 0.0, "duration", 0.0,
		"engaged", 0.0, "views", 0.0, "scrollSum", 0.0, "scrollN", 0.0, "events", 0.0)
	for i := 0; i+1 < len(numbers); i += 2 {
		o.Set(numbers[i].(string), numbers[i+1])
	}
	return o
}

// september is three days of September (and one after the first visit here) as Plausible would have counted them.
func september() []any {
	return []any{
		importedRow("2026-09-01", "", "", "visitors", 10.0, "visits", 12.0, "pageviews", 30.0, "bounced", 4.0, "duration", 600_000.0),
		importedRow("2026-09-01", "source", "Google", "visitors", 6.0, "visits", 7.0, "pageviews", 20.0, "bounced", 2.0, "duration", 400_000.0),
		importedRow("2026-09-01", "page", "/", "visitors", 8.0, "visits", 9.0, "pageviews", 13.0, "engaged", 90_000.0, "views", 6.0),
		importedRow("2026-09-01", "event", "Signup", "visitors", 2.0, "events", 3.0),
		importedRow("2026-09-02", "", "", "visitors", 5.0, "visits", 6.0, "pageviews", 9.0, "bounced", 2.0, "duration", 120_000.0),
		importedRow("2026-09-02", "source", "Google", "visitors", 1.0, "visits", 1.0, "pageviews", 2.0, "duration", 10_000.0),
		importedRow("2026-10-20", "", "", "visitors", 99.0, "visits", 99.0, "pageviews", 99.0),
	}
}

// importCall is an API request with the dashboard's token, and its status and parsed answer.
func (h *auditHarness) importCall(method, path string, body any) (int, any) {
	h.t.Helper()
	var b []byte
	headers := []string{"authorization", "Bearer secret"}
	if body != nil {
		b = []byte(js.Stringify(body))
		headers = append(headers, "content-type", "application/json")
	}
	r := h.routes.Handle(h.ctx, web.NewRequest(method, "https://example.com/runlight"+path, web.NewHeaders(headers...), b))
	v, err := js.Parse(string(r.Body))
	if err != nil {
		h.t.Fatalf("%s %s: %d %s", method, path, r.Status, r.Body)
	}
	return r.Status, v
}

func (h *auditHarness) importBody(method, path string, body any) any {
	h.t.Helper()
	_, v := h.importCall(method, path, body)
	return v
}

func (h *auditHarness) statsOf(from, to string) any {
	h.t.Helper()
	return js.Dig(h.get("/api/stats?from="+from+"&to="+to+"&compare=off"), "stats")
}

func rowsBody(rows ...any) *js.Object { return js.NewObject("rows", rows) }

func sameJSON(t *testing.T, label string, got any, want string) {
	t.Helper()
	if s := js.Stringify(got); s != want {
		t.Errorf("%s: %s, want %s", label, s, want)
	}
}

func TestImportedDailyTotalsAreReviewedThenKeptThenShownThenRolledBack(t *testing.T) {
	for _, kind := range Kinds() {
		t.Run(kind.Name, func(t *testing.T) {
			h := newAudit(t, kind)
			rows := september()
			// The site's first visit here, on October 6th: imported days must come before it.
			h.send(pageview("example.com", "/", "own1"), "203.0.113.1")

			sameJSON(t, "none yet", h.importBody("GET", "/api/imports", nil), `{"imports":[]}`)
			sameJSON(t, "another source", js.Dig(h.importBody("POST", "/api/imports", js.NewObject("source", "umami")), "code"), `"import_source"`)
			status, started := h.importCall("POST", "/api/imports", js.NewObject("source", "plausible"))
			if status != 201 {
				t.Fatalf("started: %d %s", status, js.Stringify(started))
			}
			summary := js.Obj(js.Dig(started, "import")).Clone()
			id := js.Str(summary.Value("id"))
			if !regexp.MustCompile(`^[a-f0-9]{24}$`).MatchString(id) {
				t.Fatalf("id %q", id)
			}
			summary.Set("id", "")
			summary.Set("createdAt", 0.0)
			sameJSON(t, "started", summary, `{"id":"","source":"plausible","state":"review","createdAt":0,"keptAt":null,"from":"","to":"","days":0,"visitors":0,"visits":0,"pageviews":0}`)

			// A bad row refuses the whole request and says which.
			bad := js.Obj(rows[1]).Clone()
			bad.Set("visits", -1.0)
			status, refused := h.importCall("POST", "/api/imports/"+id+"/rows", rowsBody(rows[0], bad))
			if status != 400 {
				t.Errorf("bad row: %d", status)
			}
			sameJSON(t, "bad row", refused, `{"error":"Row 1 is not a day's totals","code":"import_rows_bad","params":{"row":"1"}}`)
			for _, r := range []*js.Object{importedRow("2026-02-30", "", ""), importedRow("2026-09-01", "page", ""), importedRow("2026-09-01", "nonsense", "x")} {
				sameJSON(t, js.Stringify(r), js.Dig(h.importBody("POST", "/api/imports/"+id+"/rows", rowsBody(r)), "code"), `"import_rows_bad"`)
			}

			// The day after the first visit here is left out, so nothing is counted twice.
			sameJSON(t, "added", h.importBody("POST", "/api/imports/"+id+"/rows", rowsBody(rows...)), `{"addedDays":2,"skippedDays":1,"rows":6}`)
			// Sending a day again replaces it.
			sameJSON(t, "again", h.importBody("POST", "/api/imports/"+id+"/rows", rowsBody(rows[4:6]...)), `{"addedDays":1,"skippedDays":0,"rows":2}`)

			review := h.importBody("GET", "/api/imports/"+id, nil)
			reviewed := js.Obj(js.Dig(review, "import")).Clone()
			reviewed.Set("createdAt", 0.0)
			sameJSON(t, "review", reviewed, `{"id":"`+id+`","source":"plausible","state":"review","createdAt":0,"keptAt":null,"from":"2026-09-01","to":"2026-09-02","days":2,"visitors":15,"visits":18,"pageviews":39}`)
			sameJSON(t, "months", js.Dig(review, "months"), `[{"month":"2026-09","visitors":15,"visits":18,"pageviews":39}]`)
			// In review, no report shows it.
			sameJSON(t, "in review", js.Dig(h.statsOf("2026-09-01", "2026-09-30"), "visitors"), `0`)

			kept := h.importBody("POST", "/api/imports/"+id+"/keep", nil)
			sameJSON(t, "kept", []any{js.Dig(kept, "import", "state"), js.Dig(kept, "import", "keptAt")}, fmt.Sprintf(`["kept",%d]`, h.now))
			if status, _ := h.importCall("POST", "/api/imports/"+id+"/rows", rowsBody(rows[0])); status != 409 {
				t.Errorf("rows after keeping: %d", status)
			}
			shown := h.statsOf("2026-09-01", "2026-09-30")
			sameJSON(t, "shown", []any{js.Dig(shown, "visitors"), js.Dig(shown, "visits"), js.Dig(shown, "pageviews")}, `[15,18,39]`)
			sources := []any{}
			for _, r := range js.Arr(js.Dig(h.get("/api/breakdown?from=2026-09-01&to=2026-09-30&dimension=source"), "rows")) {
				sources = append(sources, []any{js.Dig(r, "value"), js.Dig(r, "visitors")})
			}
			sameJSON(t, "sources", sources, `[["Google",7]]`)
			// A range reaching past the import adds the site's own visits to it.
			sameJSON(t, "with own visits", js.Dig(h.statsOf("2026-09-01", "2026-10-06"), "visitors"), `16`)

			sameJSON(t, "deleted", h.importBody("DELETE", "/api/imports/"+id, nil), `{"ok":true}`)
			sameJSON(t, "gone from stats", js.Dig(h.statsOf("2026-09-01", "2026-09-30"), "visitors"), `0`)
			sameJSON(t, "gone from the list", h.importBody("GET", "/api/imports", nil), `{"imports":[]}`)
			if status, _ := h.importCall("GET", "/api/imports/"+id, nil); status != 404 {
				t.Errorf("deleted import: %d", status)
			}
		})
	}
}

func TestKeptDaysStayThroughWhatBuildsDaysAgainAndRetentionTakesThemAsItTakesVisits(t *testing.T) {
	for _, kind := range Kinds() {
		t.Run(kind.Name, func(t *testing.T) {
			h := newAudit(t, kind)
			h.send(pageview("example.com", "/", "own1"), "203.0.113.1")
			id := js.Str(js.Dig(h.importBody("POST", "/api/imports", js.NewObject("source", "plausible")), "import", "id"))
			rows := append(september()[:6], importedRow("2026-09-01", "event", "Join", "visitors", 1.0, "events", 1.0))
			h.importBody("POST", "/api/imports/"+id+"/rows", rowsBody(rows...))
			h.importBody("POST", "/api/imports/"+id+"/keep", nil)

			// A new timezone and a new way of counting clear every built day, but an imported day cannot be built again.
			if err := h.store.ClearRollups(h.ctx, "default", runlight.RollupRange{}); err != nil {
				t.Fatal(err)
			}
			if _, err := h.rl.BuildRollups(h.ctx); err != nil {
				t.Fatal(err)
			}
			sameJSON(t, "after building again", js.Dig(h.statsOf("2026-09-01", "2026-09-30"), "visitors"), `15`)

			// A click goal renamed takes its imported events along, added to any already under the new name.
			goal := `{"name":"Signup","kind":"click","match":"#signup","clickBy":"selector","valueMode":"none"}`
			made := h.routes.Handle(h.ctx, web.NewRequest("POST", "https://example.com/runlight/api/goals", web.NewHeaders("authorization", "Bearer secret", "content-type", "application/json"), []byte(goal)))
			if made.Status != 201 {
				t.Fatalf("goal: %d %s", made.Status, made.Body)
			}
			v, _ := js.Parse(string(made.Body))
			renamed := h.routes.Handle(h.ctx, web.NewRequest("PATCH", "https://example.com/runlight/api/goals/"+js.Str(js.Dig(v, "goal", "id")), web.NewHeaders("authorization", "Bearer secret", "content-type", "application/json"),
				[]byte(`{"name":"Join","kind":"click","match":"#signup","clickBy":"selector","valueMode":"none"}`)))
			if renamed.Status != 200 {
				t.Fatalf("renamed: %d %s", renamed.Status, renamed.Body)
			}
			events := []any{}
			for _, r := range js.Arr(js.Dig(h.get("/api/breakdown?from=2026-09-01&to=2026-09-30&dimension=event"), "rows")) {
				events = append(events, []any{js.Dig(r, "value"), js.Dig(r, "visitors"), js.Dig(r, "events")})
			}
			sameJSON(t, "events", events, `[["Join",3,4]]`)

			// Keeping visits for six months deletes the September days once October 2027 comes.
			h.now += 400 * day
			if _, err := h.rl.UpdateSite(h.ctx, "default", runlight.SitePatch{HasRetention: true, Retention: ptr(6.0)}); err != nil {
				t.Fatal(err)
			}
			h.rl.Idle()
			sameJSON(t, "after retention", h.importBody("GET", "/api/imports", nil), `{"imports":[]}`)
			left, err := h.db.All(h.ctx, `SELECT COUNT(*) AS n FROM rl_rollups WHERE site = 'default' AND day < '2026-10-01'`)
			if err != nil {
				t.Fatal(err)
			}
			sameJSON(t, "rows left", left[0]["n"], `0`)
		})
	}
}

func TestANewImportThrowsAwayOneStillInReviewAndAKeptDayBelongsToItsImportAlone(t *testing.T) {
	for _, kind := range Kinds() {
		t.Run(kind.Name, func(t *testing.T) {
			h := newAudit(t, kind)
			rows := september()
			start := func() string {
				return js.Str(js.Dig(h.importBody("POST", "/api/imports", js.NewObject("source", "plausible")), "import", "id"))
			}
			first := start()
			h.importBody("POST", "/api/imports/"+first+"/rows", rowsBody(rows[:2]...))
			h.now += 1000
			second := start()
			ids := func(fields ...string) any {
				out := []any{}
				for _, i := range js.Arr(js.Dig(h.importBody("GET", "/api/imports", nil), "imports")) {
					row := []any{}
					for _, f := range fields {
						row = append(row, js.Dig(i, f))
					}
					out = append(out, row)
				}
				return out
			}
			sameJSON(t, "one in review", ids("id"), `[["`+second+`"]]`)
			h.importBody("POST", "/api/imports/"+second+"/rows", rowsBody(rows[:2]...))
			h.importBody("POST", "/api/imports/"+second+"/keep", nil)
			h.now += 1000
			third := start()
			sameJSON(t, "third", h.importBody("POST", "/api/imports/"+third+"/rows", rowsBody(rows[:6]...)), `{"addedDays":1,"skippedDays":1,"rows":2}`)
			sameJSON(t, "both", ids("id", "state", "days"), `[["`+third+`","review",1],["`+second+`","kept",1]]`)
		})
	}
}
