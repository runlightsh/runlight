package dbtest

import (
	"fmt"
	"strings"
	"testing"

	runlight "runlight.sh/go"
	"runlight.sh/go/internal/js"
	"runlight.sh/go/internal/web"
)

const safariIPhone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"

// sendFrom is a tracker hit from an address and a browser of its own.
func (h *auditHarness) sendFrom(body, ip, ua string, more ...string) {
	h.t.Helper()
	headers := append([]string{"user-agent", ua, "x-forwarded-for", ip}, more...)
	r := h.routes.Handle(h.ctx, web.NewRequest("POST", "https://example.com/runlight/e", web.NewHeaders(headers...), []byte(body)))
	if r.Status != 202 {
		h.t.Fatalf("collect answered %d %s", r.Status, r.Body)
	}
}

// patchSite changes the default site's settings, as the dashboard does.
func (h *auditHarness) patchSite(body string) {
	h.t.Helper()
	r := h.routes.Handle(h.ctx, web.NewRequest("PATCH", "https://example.com/runlight/api/sites/default",
		web.NewHeaders("authorization", "Bearer secret", "content-type", "application/json"), []byte(body)))
	if r.Status != 200 {
		h.t.Fatalf("PATCH %s answered %d %s", body, r.Status, r.Body)
	}
}

// script is the tracker the site's pages load.
func (h *auditHarness) script() string {
	h.t.Helper()
	return h.routes.Handle(h.ctx, web.NewRequest("GET", "https://example.com/runlight/s.js", web.NewHeaders(), nil)).Text()
}

// vitalsRows is each row of rl_vitals as "pageview ts lcp inp cls", by pageview.
func (h *auditHarness) vitalsRows() []string {
	h.t.Helper()
	rows, err := h.db.All(h.ctx, `SELECT pageview, ts, lcp, inp, cls FROM rl_vitals ORDER BY pageview`)
	if err != nil {
		h.t.Fatal(err)
	}
	out := []string{}
	for _, r := range rows {
		cell := func(v any) string {
			if v == nil {
				return "null"
			}
			return fmt.Sprint(v)
		}
		out = append(out, strings.Join([]string{cell(r["pageview"]), cell(r["ts"]), cell(r["lcp"]), cell(r["inp"]), cell(r["cls"])}, " "))
	}
	return out
}

func TestCoreWebVitalsAreKeptOnlyForASiteThatMeasuresThemOncePerPageLoad(t *testing.T) {
	for _, kind := range Kinds() {
		t.Run(kind.Name, func(t *testing.T) {
			h := newAudit(t, kind)
			ip := "203.0.113.1"
			h.send(pageview("example.com", "/", "pv1"), ip)
			h.now += 3_000
			h.send(`{"k":"vitals","u":"https://example.com/","i":"pv1","v":{"l":1200}}`, ip)
			if rows := h.vitalsRows(); len(rows) != 0 {
				t.Errorf("off until it is turned on: %v", rows)
			}
			if strings.Contains(h.script(), "layout-shift") {
				t.Error("the vitals tracker while off")
			}
			if got := js.Dig(h.get("/api/vitals?period=today"), "measuring"); got != false {
				t.Errorf("measuring %v", got)
			}

			h.patchSite(`{"vitals":true}`)
			if got := js.Dig(h.get("/api/sites"), "sites", 0, "vitals"); got != true {
				t.Errorf("the site list says vitals %v", got)
			}
			if !strings.Contains(h.script(), "layout-shift") {
				t.Error("the plain tracker once on")
			}

			pageviewAt := h.now - 3_000
			h.send(`{"k":"vitals","u":"https://example.com/","i":"pv1","v":{"l":2501,"c":0}}`, ip)
			h.now += 60_000
			// Reported again as the page goes on: the latest numbers replace the first, at the page load's own time.
			h.send(`{"k":"vitals","u":"https://example.com/","i":"pv1","v":{"l":2501,"c":0.12,"i":240}}`, ip)
			// Not for a pageview Runlight never saw.
			h.send(`{"k":"vitals","u":"https://example.com/","i":"nopv","v":{"l":900}}`, ip)
			if got, want := strings.Join(h.vitalsRows(), "; "), fmt.Sprintf("pv1 %d 2510 240 120", pageviewAt); got != want {
				t.Errorf("rows %s, want %s", got, want)
			}

			h.patchSite(`{"vitals":false}`)
			if strings.Contains(h.script(), "layout-shift") {
				t.Error("the vitals tracker once off again")
			}
		})
	}
}

func TestTheVitalsReportPercentilesGradesThePassRateBarsPagesCountriesAndDevices(t *testing.T) {
	for _, kind := range Kinds() {
		t.Run(kind.Name, func(t *testing.T) {
			h := newAudit(t, kind)
			h.patchSite(`{"vitals":true}`)
			loads := []struct{ id, path, country, v string }{
				{"a", "/", "GB", `{"l":1000,"i":100,"c":0.01,"f":800,"t":200}`},
				{"b", "/", "GB", `{"l":2000,"c":0.05,"f":900,"t":300}`},
				{"c", "/slow", "US", `{"l":3000,"i":300,"c":0.2,"f":2000,"t":900}`},
				{"d", "/slow", "US", `{"l":5000,"i":600,"c":0.3,"f":3500,"t":2000}`},
			}
			for _, l := range loads {
				ip := fmt.Sprintf("203.0.113.%d", l.id[0])
				ua := chromeMac
				if l.id == "d" {
					ua = safariIPhone
				}
				h.sendFrom(pageview("example.com", l.path, l.id), ip, ua, "x-vercel-ip-country", l.country)
				h.sendFrom(`{"k":"vitals","u":"https://example.com`+l.path+`","i":"`+l.id+`","v":`+l.v+`}`, ip, ua)
				h.now += 1_000
			}
			report := h.get("/api/vitals?period=today&compare=off")
			lcp := js.Dig(report, "metrics", "lcp")
			check := func(label string, got, want any) {
				t.Helper()
				if g, w := js.Stringify(got), js.Stringify(want); g != w {
					t.Errorf("%s: %s, want %s", label, g, w)
				}
			}
			check("loads", js.Dig(report, "loads"), 4)
			check("LCP", []any{js.Dig(lcp, "p50"), js.Dig(lcp, "p75"), js.Dig(lcp, "p90"), js.Dig(lcp, "n")}, []any{2000, 3000, 5000, 4})
			check("LCP grades", []any{js.Dig(lcp, "good"), js.Dig(lcp, "improve"), js.Dig(lcp, "poor")}, []any{0.5, 0.25, 0.25})
			check("INP only where someone interacted", js.Dig(report, "metrics", "inp", "n"), 3)
			check("CLS p75", js.Dig(report, "metrics", "cls", "p75"), 200)
			// Good on all three: a (all good) and b (no interaction, so it counts on LCP and CLS alone).
			check("passed", js.Dig(report, "passed"), js.NewObject("measured", 4, "passed", 2))
			n := 0.0
			for _, b := range js.Arr(js.Dig(lcp, "bins")) {
				n += js.Dig(b, "n").(float64)
			}
			check("every load in a bar", n, 4)
			rows := func(list any, key string) []any {
				out := []any{}
				for _, r := range js.Arr(list) {
					out = append(out, []any{js.Dig(r, key), js.Dig(r, "loads"), js.Dig(r, "lcp")})
				}
				return out
			}
			check("pages", rows(js.Dig(report, "pages"), "path"), []any{[]any{"/", 2, 2000}, []any{"/slow", 2, 5000}})
			check("countries", rows(js.Dig(report, "countries"), "country"), []any{[]any{"GB", 2, 2000}, []any{"US", 2, 5000}})
			phones := h.get("/api/vitals?period=today&compare=off&filter=device:is:mobile")
			check("phones", []any{js.Dig(phones, "loads"), js.Dig(phones, "metrics", "lcp", "p75")}, []any{1, 5000})
			slow := h.get("/api/vitals?period=today&compare=off&filter=page:is:/slow")
			check("one page", []any{js.Dig(slow, "loads"), js.Dig(slow, "metrics", "lcp", "p50")}, []any{2, 3000})
		})
	}
}

func TestVitalsGoWithRetentionAndWithTheirSite(t *testing.T) {
	for _, kind := range Kinds() {
		t.Run(kind.Name, func(t *testing.T) {
			h := newAudit(t, kind)
			h.patchSite(`{"vitals":true}`)
			h.send(pageview("example.com", "/", "old"), "203.0.113.1")
			h.send(`{"k":"vitals","u":"https://example.com/","i":"old","v":{"l":1000}}`, "203.0.113.1")
			cutoff := h.now + 1
			h.now += day
			h.send(pageview("example.com", "/", "new"), "198.51.100.9")
			h.send(`{"k":"vitals","u":"https://example.com/","i":"new","v":{"l":1000}}`, "198.51.100.9")
			if err := h.store.DropBefore(h.ctx, "default", cutoff); err != nil {
				t.Fatal(err)
			}
			if rows := h.vitalsRows(); len(rows) != 1 || !strings.HasPrefix(rows[0], "new ") {
				t.Errorf("after retention: %v", rows)
			}
			if err := h.store.DeleteSite(h.ctx, "default"); err != nil {
				t.Fatal(err)
			}
			if rows := h.vitalsRows(); len(rows) != 0 {
				t.Errorf("after deleting the site: %v", rows)
			}
		})
	}
}

func TestRealtimeNamesCitiesOnlyWhenAskedAndNeverToAShareLink(t *testing.T) {
	for _, kind := range Kinds() {
		t.Run(kind.Name, func(t *testing.T) {
			h := newAudit(t, kind)
			h.send(pageview("example.com", "/", "rt1"), "203.0.113.1", "x-vercel-ip-country", "CA", "x-vercel-ip-country-region", "ON", "x-vercel-ip-city", "Toronto")
			if o, _ := h.get("/api/realtime").(*js.Object); o == nil || o.Has("cities") {
				t.Error("cities without asking")
			}
			live := h.get("/api/realtime?cities=1")
			if got := js.Stringify(js.Dig(live, "cities")); got != `[{"country":"CA","region":"CA-ON","city":"Toronto","visitors":1}]` {
				t.Errorf("cities %s", got)
			}
			if got := js.Stringify(js.Dig(live, "devices")); got != `[{"value":"desktop","visitors":1}]` {
				t.Errorf("devices %s", got)
			}
			if got := js.Dig(live, "recent", 0, "browser"); got != "Chrome" {
				t.Errorf("browser %v", got)
			}
			// A share link sees how many are here and from where by country, but no feed and no cities, asked or not.
			made := h.routes.Handle(h.ctx, web.NewRequest("POST", "https://example.com/runlight/api/shares",
				web.NewHeaders("authorization", "Bearer secret", "content-type", "application/json"), []byte("{}")))
			made1, _ := js.Parse(string(made.Body))
			share := js.Str(js.Dig(made1, "share", "id"))
			if share == "" {
				t.Fatalf("no share: %d %s", made.Status, made.Body)
			}
			asShare := func(path string) *runlight.Response {
				return h.routes.Handle(h.ctx, web.NewRequest("GET", "https://example.com/runlight"+path, web.NewHeaders("x-runlight-share", share), nil))
			}
			shared, _ := js.Parse(string(asShare("/api/realtime?cities=1").Body))
			if js.Dig(shared, "visitors") != 1.0 || js.Stringify(js.Dig(shared, "recent")) != "[]" || shared.(*js.Object).Has("cities") {
				t.Errorf("a share's realtime: %s", js.Stringify(shared))
			}
			// Vitals are a share link's to read, as the other reports are.
			if r := asShare("/api/vitals?period=today"); r.Status != 200 {
				t.Errorf("a share's vitals: %d %s", r.Status, r.Body)
			}
		})
	}
}
