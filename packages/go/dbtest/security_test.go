package dbtest

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	runlight "runlight.sh/go"
	"runlight.sh/go/internal/js"
	"runlight.sh/go/internal/web"
)

func TestTwoSetupsSentAtOnceWithTheCodeMakeOneOwner(t *testing.T) {
	for _, kind := range Kinds() {
		t.Run(kind.Name, func(t *testing.T) {
			ctx := context.Background()
			store := Store(t, kind)
			rl, err := runlight.New(runlight.Options{Store: store, Site: &runlight.SiteOptions{Hostnames: []string{"example.com"}}, Logf: func(string, ...any) {}, Secret: ptr(strings.Repeat("k", 64))})
			if err != nil {
				t.Fatal(err)
			}
			token := "app-token"
			routes, err := rl.Routes(runlight.RoutesOptions{Token: &token, Accounts: true})
			if err != nil {
				t.Fatal(err)
			}
			setup := func(email string) string {
				body := form("code", "app-token", "email", email, "password", "a long password", "again", "a long password")
				r := routes.Handle(ctx, web.NewRequest("POST", "https://example.com/runlight/setup", web.NewHeaders("content-type", formType), []byte(body)))
				return r.Header.Get("location")
			}
			var wg sync.WaitGroup
			locations := make([]string, 3)
			for i, email := range []string{"first@example.com", "second@example.com", "third@example.com"} {
				wg.Add(1)
				go func() {
					defer wg.Done()
					locations[i] = setup(email)
				}()
			}
			wg.Wait()
			sort.Strings(locations)
			if got := strings.Join(locations, " "); got != "/runlight/ /runlight/login /runlight/login" {
				t.Errorf("one signs in, the others are sent to sign in: %s", got)
			}
			users, err := runlight.NewAccountStore(store, strings.Repeat("k", 64)).List(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if len(users) != 1 || users[0].Role != "owner" {
				t.Errorf("one owner: %v", users)
			}
		})
	}
}

func TestASignInLinkOpenedTwiceAtOnceEvenThroughTwoProcessesLetsOneIn(t *testing.T) {
	for _, kind := range Kinds() {
		t.Run(kind.Name, func(t *testing.T) {
			ctx := context.Background()
			store := Store(t, kind)
			now := october6
			// Two AccountStores on one store, as two processes would be: they do not wait for each other's turns.
			one := runlight.NewAccountStore(store, "a server secret long enough")
			two := runlight.NewAccountStore(store, "a server secret long enough")
			user, err := one.SetPassword(ctx, "owner@example.com", "a long password", now, "")
			if err != nil {
				t.Fatal(err)
			}
			opened := func(link string, by ...*runlight.AccountStore) int {
				t.Helper()
				var wg sync.WaitGroup
				var mu sync.Mutex
				in := 0
				for _, accounts := range by {
					wg.Add(1)
					go func() {
						defer wg.Done()
						u, err := accounts.FromLink(ctx, link, now)
						if err != nil {
							t.Error(err)
						}
						if u != nil {
							mu.Lock()
							in++
							mu.Unlock()
						}
					}()
				}
				wg.Wait()
				return in
			}
			first, err := one.LinkFor(user, now)
			if err != nil {
				t.Fatal(err)
			}
			if in := opened(first, one, two); in != 1 {
				t.Errorf("the first link, with nothing used before it, let %d in", in)
			}
			later, err := one.LinkFor(user, now+1000)
			if err != nil {
				t.Fatal(err)
			}
			if in := opened(later, one, two, one); in != 1 {
				t.Errorf("a later link, once one was used, let %d in", in)
			}
			if in := opened(first, two); in != 0 {
				t.Error("the earlier one stays used")
			}
		})
	}
}

func TestAnAmountSentWithAnEventCountsOnlyFromZeroUpToABillionWhateverAVisitorSends(t *testing.T) {
	for _, kind := range Kinds() {
		t.Run(kind.Name, func(t *testing.T) {
			h := newAudit(t, kind)
			// Any visitor can send any amount, a negative one or a huge one too, as a number or as text.
			amounts := []string{`10`, `"2.50"`, `999999999`, `-3`, `"-5"`, `"-0.5"`, `1e9`, `"1000000000"`, `"1000000000.00"`, `1e12`, `"12345678901"`, `"1e3"`, `"+4"`, `" 6"`}
			for i, amount := range amounts {
				ip := fmt.Sprintf("203.0.113.%d", i+1)
				h.send(fmt.Sprintf(`{"k":"pageview","u":"https://example.com/","i":"p%d"}`, i), ip)
				h.send(fmt.Sprintf(`{"k":"event","u":"https://example.com/","i":"p%d","n":"Purchase","p":{"revenue":%s}}`, i, amount), ip)
			}
			// The tracker keeps every property as text; amounts kept as JSON numbers, as another writer could, follow the same rule.
			rows, err := h.db.All(h.ctx, `SELECT * FROM rl_events WHERE kind = 'event' ORDER BY ts LIMIT 1`)
			if err != nil || len(rows) == 0 {
				t.Fatal(err, rows)
			}
			row := rows[0]
			text := func(key string) string {
				if row[key] == nil {
					return ""
				}
				return fmt.Sprint(row[key])
			}
			ts := int64(js.Num(js.Number(text("ts"))))
			for _, amount := range []float64{4, -7, 2e9} {
				if err := h.store.InsertEvent(h.ctx, runlight.EventRow{
					Site: text("site"), Ts: ts + 1, Kind: "event", Visitor: text("visitor"), Session: text("session"), Pageview: text("pageview"),
					Path: "/", Hostname: "example.com", Name: "Purchase", Props: js.NewObject("revenue", amount),
				}); err != nil {
					t.Fatal(err)
				}
			}
			made := h.routes.Handle(h.ctx, web.NewRequest("POST", "https://example.com/runlight/api/goals", web.NewHeaders("authorization", "Bearer secret", "content-type", "application/json"),
				[]byte(`{"name":"Purchase","kind":"event","match":"Purchase","valueMode":"prop","valueProp":"revenue","currency":"USD"}`)))
			if made.Status != 201 {
				t.Fatalf("goal: %d %s", made.Status, made.Body)
			}
			created, _ := made.JSON()
			goal := js.Str(js.Dig(created, "goal", "id"))
			report := h.get("/api/goals?period=today&compare=off")
			if got := js.Num(js.Dig(report, "goals", 0, "conversions")); got != float64(len(amounts)+3) {
				t.Errorf("every purchase still counts as a conversion: %v", got)
			}
			const want = 1000000015.5
			if got := js.Num(js.Dig(report, "goals", 0, "revenue")); got != want {
				t.Errorf("negatives, a billion or more, and anything not plain digits add nothing: %v", got)
			}
			detail := h.get("/api/goals/" + goal + "?period=today&compare=off")
			if got := js.Num(js.Dig(detail, "totals", "revenue")); got != want {
				t.Errorf("totals: %v", got)
			}
			if got := js.Num(js.Dig(detail, "pages", 0, "revenue")); got != want {
				t.Errorf("the breakdown sums the same way: %v", got)
			}
			sum := 0.0
			for _, point := range js.Arr(js.Dig(detail, "series")) {
				sum += js.Num(js.Dig(point, "revenue"))
			}
			if sum != want {
				t.Errorf("and so does the chart: %v", sum)
			}
		})
	}
}

func TestAHubOrAnyoneKeptToOneSiteAddsNoLinkDomainUnderAnotherSitesName(t *testing.T) {
	ctx := context.Background()
	rl, err := runlight.New(runlight.Options{Store: Store(t, Kinds()[0]), Logf: func(string, ...any) {}, Secret: ptr(strings.Repeat("k", 64)), Sites: []runlight.SiteOptions{
		{ID: "blog", Hostnames: []string{"blog.example.com"}},
		{ID: "shop", Hostnames: []string{"shop.example.com"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	owner := "owner"
	routes, err := rl.Routes(runlight.RoutesOptions{Token: &owner, Origin: "https://stats.example.com"})
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, path, by, body string) *runlight.Response {
		t.Helper()
		return routes.Handle(ctx, web.NewRequest(method, "https://stats.example.com/runlight"+path, web.NewHeaders("authorization", "Bearer "+by, "content-type", "application/json"), []byte(body)))
	}
	made, _ := call("POST", "/api/tokens", owner, `{"name":"Hub","scope":"manage","site":"blog"}`).JSON()
	manage := js.Str(js.Dig(made, "secret"))
	if manage == "" {
		t.Fatal(js.Stringify(made))
	}
	under := call("POST", "/api/link-domains?site=blog", manage, `{"domain":"t.shop.example.com"}`)
	if got, want := fmt.Sprint(under.Status, " ", under.Text()), `403 {"error":"t.shop.example.com is under shop.example.com, which belongs to another site. Only someone with access to that site can add it.","code":"domain_other_site","params":{"domain":"t.shop.example.com","host":"shop.example.com"}}`; got != want {
		t.Errorf("\n got %s\nwant %s", got, want)
	}
	deep, _ := call("POST", "/api/link-domains?site=blog", manage, `{"domain":"https://www.go.links.shop.example.com/"}`).JSON()
	if js.Str(js.Dig(deep, "code")) != "domain_other_site" {
		t.Errorf("however deep, and written however: %s", js.Stringify(deep))
	}
	if r := call("POST", "/api/link-domains?site=blog", manage, `{"domain":"go.blog.example.com"}`); r.Status != 201 {
		t.Errorf("its own site's names are its to use: %d %s", r.Status, r.Body)
	}
	if r := call("POST", "/api/link-domains?site=blog", manage, `{"domain":"myshop.example.com"}`); r.Status != 201 {
		t.Errorf("a name that only ends the same way is another name: %d %s", r.Status, r.Body)
	}
	// Someone who can reach every site may, as the owner who runs both.
	if r := call("POST", "/api/link-domains?site=blog", owner, `{"domain":"t.shop.example.com"}`); r.Status != 201 {
		t.Errorf("the owner: %d %s", r.Status, r.Body)
	}
}

func TestAnAccountKeptToOneSiteAddsNoLinkDomainUnderAnotherSitesName(t *testing.T) {
	ctx := context.Background()
	rl, err := runlight.New(runlight.Options{Store: Store(t, Kinds()[0]), Logf: func(string, ...any) {}, Secret: ptr(strings.Repeat("k", 64)), Sites: []runlight.SiteOptions{
		{ID: "alpha", Name: "Alpha", Hostnames: []string{"alpha.runlight-test.com"}},
		{ID: "beta", Name: "Beta", Hostnames: []string{"beta.runlight-test.com"}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	token := "app-token"
	routes, err := rl.Routes(runlight.RoutesOptions{Token: &token, Accounts: true, Origin: "https://dash.runlight-test.com"})
	if err != nil {
		t.Fatal(err)
	}
	do := func(path, contentType, body string, headers ...string) *runlight.Response {
		t.Helper()
		return routes.Handle(ctx, web.NewRequest("POST", "https://dash.runlight-test.com/runlight"+path, web.NewHeaders(append([]string{"content-type", contentType}, headers...)...), []byte(body)))
	}
	owner := cookieOf(do("/setup", formType, form("code", "app-token", "email", "owner@example.com", "password", "a long password", "again", "a long password")))
	invite, _ := do("/api/people", "application/json", `{"email":"member@example.com","role":"member","site":"alpha"}`, "cookie", owner).JSON()
	link, err := url.Parse(js.Str(js.Dig(invite, "link")))
	if err != nil {
		t.Fatal(err)
	}
	member := cookieOf(do("/invite", formType, form("code", link.Query().Get("code"), "password", "another long password", "again", "another long password")))
	if owner == "" || member == "" {
		t.Fatal("no sessions")
	}
	refused := do("/api/link-domains", "application/json", `{"domain":"t.beta.runlight-test.com"}`, "cookie", member)
	if body, _ := refused.JSON(); refused.Status != 403 || js.Str(js.Dig(body, "code")) != "domain_other_site" {
		t.Errorf("under another site's name: %d %s", refused.Status, refused.Body)
	}
	if r := do("/api/link-domains", "application/json", `{"domain":"t.alpha.runlight-test.com"}`, "cookie", member); r.Status != 201 {
		t.Errorf("under their own site's name: %d %s", r.Status, r.Body)
	}
}

func TestTestsAskedForAtOnceSendOneSamplesWaitAMinutePerSiteAndASiteSendsAtMost20AnHour(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 10, 7, 12, 0, 0, 0, time.UTC).UnixMilli()
	var mu sync.Mutex
	sent := 0
	fail := ""
	rl, err := runlight.New(runlight.Options{
		Store: Store(t, Kinds()[0]),
		Logf:  func(string, ...any) {},
		Sites: []runlight.SiteOptions{{ID: "blog", Hostnames: []string{"blog.example.com"}}, {ID: "shop", Hostnames: []string{"shop.example.com"}}},
		Now:   func() int64 { return now },
		AppMailer: &runlight.AppMailer{
			From: "site@example.com",
			Via:  "WordPress",
			Send: func(context.Context, runlight.AppMessage) error {
				// Slow, as a real service is, so requests sent together are all waiting at once.
				time.Sleep(20 * time.Millisecond)
				mu.Lock()
				defer mu.Unlock()
				if fail != "" {
					return errors.New(fail)
				}
				sent++
				return nil
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("t", 32)
	routes, err := rl.Routes(runlight.RoutesOptions{Token: &token, Origin: "https://stats.example.com"})
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, path, body string) (int, any) {
		t.Helper()
		var b []byte
		if body != "" {
			b = []byte(body)
		}
		r := routes.Handle(ctx, web.NewRequest(method, "https://stats.example.com/runlight"+path, web.NewHeaders("authorization", "Bearer "+token, "content-type", "application/json"), b))
		v, _ := r.JSON()
		return r.Status, v
	}
	status := func(method, path, body string) int {
		t.Helper()
		s, _ := call(method, path, body)
		return s
	}
	const test = `{"to":"jon@example.com"}`

	// Five tests at once: the minute is taken before the first goes out, so one is sent.
	statuses := make([]int, 5)
	var wg sync.WaitGroup
	for i := range statuses {
		wg.Add(1)
		go func() {
			defer wg.Done()
			statuses[i] = status("POST", "/api/mail/test", test)
		}()
	}
	wg.Wait()
	sort.Ints(statuses)
	if fmt.Sprint(statuses) != "[200 429 429 429 429]" || sent != 1 {
		t.Fatalf("tests at once: %v, %d sent", statuses, sent)
	}
	// A test that failed gives its minute back, so it can be tried again once the setting is fixed.
	now += 60_000
	fail = "SMTP connect() failed"
	if s := status("POST", "/api/mail/test", test); s != 400 {
		t.Errorf("a failed test: %d", s)
	}
	fail = ""
	if s := status("POST", "/api/mail/test", test); s != 200 || sent != 2 {
		t.Errorf("tried again: %d, %d sent", s, sent)
	}

	// Samples wait a minute for the whole site, so another report, or one deleted and added again, starts no new count.
	report := func(site, email string) string {
		t.Helper()
		_, v := call("POST", "/api/reports?site="+site, `{"email":"`+email+`","frequency":"weekly"}`)
		return js.Str(js.Dig(v, "report", "id"))
	}
	first, second := report("blog", "a@example.com"), report("blog", "b@example.com")
	if s := status("POST", "/api/reports/"+first+"/send?site=blog", ""); s != 200 {
		t.Errorf("the first sample: %d", s)
	}
	if s, v := call("POST", "/api/reports/"+second+"/send?site=blog", ""); s != 429 || js.Str(js.Dig(v, "code")) != "sample_soon" {
		t.Errorf("another report's sample: %d %s", s, js.Stringify(v))
	}
	if s := status("DELETE", "/api/reports/"+first+"?site=blog", ""); s != 200 {
		t.Errorf("delete: %d", s)
	}
	added := report("blog", "a@example.com")
	if s := status("POST", "/api/reports/"+added+"/send?site=blog", ""); s != 429 {
		t.Errorf("one added again: %d", s)
	}
	shop := report("shop", "c@example.com")
	if s := status("POST", "/api/reports/"+shop+"/send?site=shop", ""); s != 200 {
		t.Errorf("another site has its own minute: %d", s)
	}

	// A minute apart, a site's samples still stop at 20 an hour, and the install's tests at 20 too.
	for i := 1; i < 20; i++ {
		now += 60_000
		id := added
		if i%2 == 1 {
			id = second
		}
		if s := status("POST", "/api/reports/"+id+"/send?site=blog", ""); s != 200 {
			t.Errorf("sample %d: %d", i+1, s)
		}
	}
	now += 60_000
	s, v := call("POST", "/api/reports/"+second+"/send?site=blog", "")
	if got, want := fmt.Sprint(s, " ", js.Stringify(v)), `429 {"error":"20 test emails and samples went out in the last hour. Try again later.","code":"mail_hourly","params":{"count":"20"}}`; got != want {
		t.Errorf("\n got %s\nwant %s", got, want)
	}
	if s := status("POST", "/api/reports/"+shop+"/send?site=shop", ""); s != 200 {
		t.Errorf("another site is not held up: %d", s)
	}
	for i := 2; i < 20; i++ {
		now += 60_000
		if s := status("POST", "/api/mail/test", test); s != 200 {
			t.Errorf("test %d: %d", i+1, s)
		}
	}
	now += 60_000
	if _, v := call("POST", "/api/mail/test", test); js.Str(js.Dig(v, "code")) != "mail_hourly" {
		t.Errorf("the 21st test: %s", js.Stringify(v))
	}
	// An hour after the first ones, they can go again.
	now += 60 * 60_000
	if s := status("POST", "/api/reports/"+second+"/send?site=blog", ""); s != 200 {
		t.Errorf("a sample an hour later: %d", s)
	}
	if s := status("POST", "/api/mail/test", test); s != 200 {
		t.Errorf("a test an hour later: %d", s)
	}
}
