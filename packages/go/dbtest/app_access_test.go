package dbtest

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"net/url"
	"regexp"
	"strings"
	"testing"

	runlight "runlight.sh/go"
	"runlight.sh/go/internal/js"
	"runlight.sh/go/internal/web"
)

// appCallback is where a native app is sent back to: its own scheme, named for a domain it owns, as RFC 8252 describes.
const appCallback = "sh.runlight.mac:/oauth"

var consentCSRF = regexp.MustCompile(`name="csrf" value="([^"]+)"`)

// appHandler answers a request to the routes at https://example.com.
type appHandler func(method, path string, headers []string, body string) *runlight.Response

func appRoutes(t *testing.T, routes *runlight.Routes) appHandler {
	return func(method, path string, headers []string, body string) *runlight.Response {
		t.Helper()
		var b []byte
		if body != "" {
			b = []byte(body)
		}
		return routes.Handle(context.Background(), web.NewRequest(method, "https://example.com"+path, web.NewHeaders(headers...), b))
	}
}

// signInApp signs an app in with Sign in with Runlight, as the iPhone app does, by whoever auth (a cookie or a
// bearer header, as a name and a value) is. It gives the token, the consent page, and the scope the app was given.
func signInApp(t *testing.T, handle appHandler, auth ...string) (token, consent, scope string) {
	t.Helper()
	registered := handle("POST", "/runlight/oauth/register", []string{"content-type", "application/json"}, `{"client_name":"Runlight for iPhone","redirect_uris":["`+appCallback+`"]}`)
	if registered.Status != 201 {
		t.Fatalf("a native app's own scheme can be registered: %d %s", registered.Status, registered.Text())
	}
	reg, _ := registered.JSON()
	clientID := js.Str(js.Dig(reg, "client_id"))
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	verifier := base64.RawURLEncoding.EncodeToString(raw)
	params := url.Values{
		"response_type": {"code"}, "client_id": {clientID}, "redirect_uri": {appCallback}, "scope": {"account"}, "state": {"s"},
		"code_challenge": {runlight.S256(verifier)}, "code_challenge_method": {"S256"},
	}.Encode()
	page := handle("GET", "/runlight/oauth/authorize?"+params, auth, "")
	if page.Status != 200 {
		t.Fatalf("the consent page: %d %s", page.Status, page.Text())
	}
	consent = page.Text()
	body := params + "&decision=allow"
	if m := consentCSRF.FindStringSubmatch(consent); m != nil {
		body += "&csrf=" + url.QueryEscape(m[1])
	}
	allow := handle("POST", "/runlight/oauth/authorize", append([]string{"origin", "https://example.com", "content-type", formType}, auth...), body)
	back := allow.Header.Get("location")
	if !strings.HasPrefix(back, appCallback+"?") {
		t.Fatalf("sent back to the app, not %q (%d %s)", back, allow.Status, allow.Text())
	}
	to, err := url.Parse(back)
	if err != nil {
		t.Fatal(err)
	}
	swapped := handle("POST", "/runlight/oauth/token", []string{"content-type", formType},
		form("grant_type", "authorization_code", "code", to.Query().Get("code"), "client_id", clientID, "redirect_uri", appCallback, "code_verifier", verifier))
	answer, _ := swapped.JSON()
	return js.Str(js.Dig(answer, "access_token")), consent, js.Str(js.Dig(answer, "scope"))
}

// jsonCall is a request with a JSON body, as whoever auth is.
func jsonCall(handle appHandler, auth []string, method, path, body string) *runlight.Response {
	return handle(method, "/runlight"+path, append([]string{"content-type", "application/json"}, auth...), body)
}

func bearerOf(token string) []string { return []string{"authorization", "Bearer " + token} }

func TestAnAppSignedInWhereThereAreNoAccountsActsAsTheOwnerAndSignsItselfOut(t *testing.T) {
	ctx := context.Background()
	rl, err := runlight.New(runlight.Options{Store: Store(t, Kinds()[0]), ManagedSites: true, Logf: func(string, ...any) {}})
	if err != nil {
		t.Fatal(err)
	}
	secret := "secret"
	routes, err := rl.Routes(runlight.RoutesOptions{Token: &secret})
	if err != nil {
		t.Fatal(err)
	}
	handle := appRoutes(t, routes)
	site, err := rl.AddSite(ctx, js.NewObject("name", "Blog", "hostnames", []any{"blog.example"}))
	if err != nil {
		t.Fatal(err)
	}
	token, consent, scope := signInApp(t, handle, bearerOf(secret)...)
	if scope != "account" {
		t.Errorf("scope %q", scope)
	}
	if !strings.Contains(consent, "Runlight for iPhone</strong> wants to sign in to this Runlight as its owner") {
		t.Errorf("the consent page: %s", consent)
	}
	if !strings.Contains(consent, "sends you back to <strong>sh.runlight.mac</strong>") {
		t.Errorf("the page names the app it goes back to: %s", consent)
	}

	as := bearerOf(token)
	if r := jsonCall(handle, as, "GET", "/api/token", ""); r.Text() != `{"scope":"account","site":"","role":"owner"}` {
		t.Errorf("who it is: %d %s", r.Status, r.Text())
	}
	if r := jsonCall(handle, as, "PATCH", "/api/sites/"+site.ID, `{"name":"The blog"}`); r.Status != 200 {
		t.Errorf("it changes what the owner can: %d %s", r.Status, r.Text())
	}
	if r := jsonCall(handle, as, "POST", "/api/tokens", `{"name":"A script","site":""}`); r.Status != 201 {
		t.Errorf("including making tokens: %d %s", r.Status, r.Text())
	}
	if got, _ := rl.Site(site.ID); got.Name != "The blog" {
		t.Errorf("renamed: %q", got.Name)
	}
	listed, _ := jsonCall(handle, bearerOf(secret), "GET", "/api/tokens", "").JSON()
	shown := false
	for _, row := range js.Arr(js.Dig(listed, "tokens")) {
		if js.Str(js.Dig(row, "scope")) == "account" && js.Str(js.Dig(row, "name")) == "Runlight for iPhone (OAuth)" {
			shown = true
		}
	}
	if !shown {
		t.Errorf("it shows in Settings, MCP & API: %s", js.Stringify(listed))
	}

	if r := jsonCall(handle, as, "DELETE", "/api/token", ""); r.Status != 200 {
		t.Errorf("signing out: %d %s", r.Status, r.Text())
	}
	if r := jsonCall(handle, as, "GET", "/api/token", ""); r.Status != 401 {
		t.Errorf("signed out: %d %s", r.Status, r.Text())
	}
	if r := jsonCall(handle, as, "PATCH", "/api/sites/"+site.ID, `{"name":"Again"}`); r.Status != 401 {
		t.Errorf("signed out, it changes nothing: %d %s", r.Status, r.Text())
	}
}

// accountsApp is an install with accounts and two sites, Alpha and Beta, its owner signed in.
func accountsApp(t *testing.T) (rl *runlight.Runlight, handle appHandler, owner []string, alpha, beta runlight.SiteRow) {
	t.Helper()
	ctx := context.Background()
	rl, err := runlight.New(runlight.Options{Store: Store(t, Kinds()[0]), ManagedSites: true, Logf: func(string, ...any) {}, Secret: ptr(strings.Repeat("k", 64))})
	if err != nil {
		t.Fatal(err)
	}
	token := "app-token"
	routes, err := rl.Routes(runlight.RoutesOptions{Token: &token, Accounts: true})
	if err != nil {
		t.Fatal(err)
	}
	handle = appRoutes(t, routes)
	if alpha, err = rl.AddSite(ctx, js.NewObject("name", "Alpha", "hostnames", []any{"alpha.example"})); err != nil {
		t.Fatal(err)
	}
	if beta, err = rl.AddSite(ctx, js.NewObject("name", "Beta", "hostnames", []any{"beta.example"})); err != nil {
		t.Fatal(err)
	}
	session := cookieOf(handle("POST", "/runlight/setup", []string{"content-type", formType}, form("code", "app-token", "email", "owner@example.com", "password", appPassword, "again", appPassword)))
	if session == "" {
		t.Fatal("no session for the owner")
	}
	return rl, handle, []string{"cookie", session}, alpha, beta
}

const appPassword = "a long password"

// joinAs invites someone with a role, to every site or to one, and signs them in.
func joinAs(t *testing.T, handle appHandler, owner []string, email, role, site string) []string {
	t.Helper()
	where := `"allSites":true`
	if site != "" {
		where = `"site":` + js.Stringify(site)
	}
	invited, _ := jsonCall(handle, owner, "POST", "/api/people", `{`+where+`,"email":"`+email+`","role":"`+role+`"}`).JSON()
	link, err := url.Parse(js.Str(js.Dig(invited, "link")))
	if err != nil {
		t.Fatal(err)
	}
	session := cookieOf(handle("POST", "/runlight/invite", []string{"content-type", formType}, form("code", link.Query().Get("code"), "password", appPassword, "again", appPassword)))
	if session == "" {
		t.Fatalf("no session for %s: %s", email, js.Stringify(invited))
	}
	return []string{"cookie", session}
}

func TestAnAppSignedInToAnAccountDoesWhatThatPersonCanAndGoesWhenTheirSessionsEnd(t *testing.T) {
	_, handle, owner, alpha, beta := accountsApp(t)
	viewer := joinAs(t, handle, owner, "vi@example.com", "viewer", "")
	member := joinAs(t, handle, owner, "mo@example.com", "member", "")
	kept := joinAs(t, handle, owner, "al@example.com", "member", alpha.ID)
	app := func(auth []string) []string {
		token, _, _ := signInApp(t, handle, auth...)
		return bearerOf(token)
	}
	ownerApp, viewerApp, memberApp, keptApp := app(owner), app(viewer), app(member), app(kept)
	status := func(auth []string, method, path, body string) int {
		t.Helper()
		return jsonCall(handle, auth, method, path, body).Status
	}

	if r := jsonCall(handle, ownerApp, "GET", "/api/token", ""); r.Text() != `{"scope":"account","site":"","role":"owner","email":"owner@example.com"}` {
		t.Errorf("the owner's app: %d %s", r.Status, r.Text())
	}
	if r := jsonCall(handle, keptApp, "GET", "/api/token", ""); r.Text() != `{"scope":"account","site":"`+alpha.ID+`","role":"member","email":"al@example.com"}` {
		t.Errorf("the kept account's app: %d %s", r.Status, r.Text())
	}

	// The owner's app does what the owner does, install-wide settings too.
	if got := status(ownerApp, "GET", "/api/people", ""); got != 200 {
		t.Errorf("the owner's app sees people: %d", got)
	}
	if got := status(ownerApp, "PATCH", "/api/sites/"+beta.ID, `{"name":"Beta two"}`); got != 200 {
		t.Errorf("the owner's app renames a site: %d", got)
	}
	// A viewer's app reads every site and changes nothing.
	if got := status(viewerApp, "GET", "/api/stats?site="+beta.ID+"&period=today", ""); got != 200 {
		t.Errorf("a viewer's app reads: %d", got)
	}
	if got := status(viewerApp, "PATCH", "/api/sites/"+beta.ID, `{"name":"Nope"}`); got != 403 {
		t.Errorf("a viewer's app changes nothing: %d", got)
	}
	// A member's app changes sites but not the install-wide controls.
	if got := status(memberApp, "POST", "/api/goals?site="+beta.ID, `{"name":"Signup","kind":"event","match":"Signup"}`); got != 201 {
		t.Errorf("a member's app adds a goal: %d", got)
	}
	if got := status(memberApp, "GET", "/api/people", ""); got != 403 {
		t.Errorf("a member's app sees no people: %d", got)
	}
	// An account kept to one site keeps its app to that site.
	if got := status(keptApp, "GET", "/api/stats?site="+alpha.ID+"&period=today", ""); got != 200 {
		t.Errorf("the kept account's app reads its site: %d", got)
	}
	if got := status(keptApp, "GET", "/api/stats?site="+beta.ID+"&period=today", ""); got != 404 {
		t.Errorf("the kept account's app reads no other: %d", got)
	}

	// Made a viewer: the app stays signed in, and now only reads.
	account, _ := jsonCall(handle, member, "GET", "/api/account", "").JSON()
	memberID := js.Str(js.Dig(account, "account", "id"))
	if got := status(owner, "PATCH", "/api/people/"+memberID, `{"role":"viewer"}`); got != 200 {
		t.Fatalf("made a viewer: %d", got)
	}
	if got := status(memberApp, "GET", "/api/token", ""); got != 200 {
		t.Errorf("the app stays signed in: %d", got)
	}
	if got := status(memberApp, "POST", "/api/goals?site="+beta.ID, `{"name":"Again","kind":"event","match":"x"}`); got != 403 {
		t.Errorf("and now only reads: %d", got)
	}

	// A new password ends every sign-in, the app's too, as it does every other browser's.
	if got := status(viewer, "POST", "/api/account/password", `{"current":"`+appPassword+`","next":"another long password"}`); got != 200 {
		t.Fatalf("a new password: %d", got)
	}
	if got := status(viewerApp, "GET", "/api/token", ""); got != 401 {
		t.Errorf("the viewer's app is signed out: %d", got)
	}
	if got := status(viewerApp, "GET", "/api/stats?site="+beta.ID+"&period=today", ""); got != 401 {
		t.Errorf("and reads nothing: %d", got)
	}

	// Removed: gone.
	if got := status(owner, "DELETE", "/api/people/"+memberID, ""); got != 200 {
		t.Fatalf("removed: %d", got)
	}
	if got := status(memberApp, "GET", "/api/token", ""); got != 401 {
		t.Errorf("the removed person's app is gone: %d", got)
	}
	// The owner's app is untouched by all of that.
	if got := status(ownerApp, "GET", "/api/token", ""); got != 200 {
		t.Errorf("the owner's app stays: %d", got)
	}

	// No pasted token can be an app's sign-in.
	made, _ := jsonCall(handle, owner, "POST", "/api/tokens", `{"name":"Sneaky","site":"","scope":"account"}`).JSON()
	if got := js.Str(js.Dig(made, "token", "scope")); got != "read" {
		t.Errorf("a token asked for as account is a read token: %q", got)
	}
}

func TestAManageTokenForEverySiteChangesAnySitesSettingsAndOnlyTheOwnerOrAnAdminMakesOne(t *testing.T) {
	rl, handle, owner, alpha, beta := accountsApp(t)
	member := joinAs(t, handle, owner, "mo@example.com", "member", "")

	refused := jsonCall(handle, member, "POST", "/api/tokens", `{"name":"Everything","site":"","scope":"manage"}`)
	if body, _ := refused.JSON(); refused.Status != 403 || js.Str(js.Dig(body, "code")) != "token_all_sites" {
		t.Errorf("a member makes no token for every site: %d %s", refused.Status, refused.Text())
	}
	if r := jsonCall(handle, member, "POST", "/api/tokens", `{"name":"One","site":"`+alpha.ID+`","scope":"manage"}`); r.Status != 201 {
		t.Errorf("a member still makes one for a site: %d %s", r.Status, r.Text())
	}

	made, _ := jsonCall(handle, owner, "POST", "/api/tokens", `{"name":"Everything","site":"","scope":"manage"}`).JSON()
	if js.Str(js.Dig(made, "token", "scope")) != "manage" || js.Str(js.Dig(made, "token", "site")) != "" {
		t.Fatalf("the owner makes one: %s", js.Stringify(made))
	}
	every := bearerOf(js.Str(js.Dig(made, "secret")))
	status := func(method, path, body string) int {
		t.Helper()
		return jsonCall(handle, every, method, path, body).Status
	}
	if r := jsonCall(handle, every, "GET", "/api/token", ""); r.Text() != `{"scope":"manage","site":""}` {
		t.Errorf("what it may do: %s", r.Text())
	}
	if got := status("PATCH", "/api/sites/"+alpha.ID, `{"name":"Alpha two"}`); got != 200 {
		t.Errorf("it renames one site: %d", got)
	}
	if got := status("PATCH", "/api/sites/"+beta.ID, `{"name":"Beta two"}`); got != 200 {
		t.Errorf("and another: %d", got)
	}
	if got := status("POST", "/api/goals?site="+beta.ID, `{"name":"Signup","kind":"event","match":"Signup"}`); got != 201 {
		t.Errorf("it adds a goal: %d", got)
	}
	if got := status("GET", "/api/stats?site="+alpha.ID+"&period=today", ""); got != 200 {
		t.Errorf("it reads every site: %d", got)
	}
	if got := status("PATCH", "/api/sites/missing", `{"name":"x"}`); got != 404 {
		t.Errorf("an unknown site: %d", got)
	}
	if got := status("PATCH", "/api/sites/"+alpha.ID, `{"hostnames":"evil.example"}`); got != 403 {
		t.Errorf("it never moves a site: %d", got)
	}
	if got := status("DELETE", "/api/sites/"+alpha.ID, ""); got != 403 {
		t.Errorf("it never deletes one: %d", got)
	}
	if got := status("POST", "/api/tokens", `{"name":"More","site":""}`); got != 403 {
		t.Errorf("it never makes tokens: %d", got)
	}
	if got := status("GET", "/api/people", ""); got == 200 {
		t.Errorf("it never sees people: %d", got)
	}
	if got, _ := rl.Site(alpha.ID); got.Name != "Alpha two" {
		t.Errorf("renamed: %q", got.Name)
	}
}

func TestInsideAHostAppWithNoAccountsOnlyTheOwnerCanSignAnAppInSinceItsSignInActsAsTheOwner(t *testing.T) {
	ctx := context.Background()
	rl, err := runlight.New(runlight.Options{Store: Store(t, Kinds()[0]), ManagedSites: true, Logf: func(string, ...any) {}})
	if err != nil {
		t.Fatal(err)
	}
	// As in a CMS: the host's own check says who may read and who owns it.
	routes, err := rl.Routes(runlight.RoutesOptions{SignIn: "/login", Authorize: func(_ context.Context, request *runlight.Request) runlight.Access {
		switch request.Header.Get("cookie") {
		case "owner":
			return runlight.AccessFull
		case "viewer":
			return runlight.AccessRead
		}
		return runlight.AccessNone
	}})
	if err != nil {
		t.Fatal(err)
	}
	handle := appRoutes(t, routes)
	if _, err := rl.AddSite(ctx, js.NewObject("name", "Blog", "hostnames", []any{"blog.example"})); err != nil {
		t.Fatal(err)
	}
	registered, _ := handle("POST", "/runlight/oauth/register", []string{"content-type", "application/json"}, `{"client_name":"Runlight for iPhone","redirect_uris":["`+appCallback+`"]}`).JSON()
	params := url.Values{
		"response_type": {"code"}, "client_id": {js.Str(js.Dig(registered, "client_id"))}, "redirect_uri": {appCallback}, "scope": {"account"},
		"code_challenge": {strings.Repeat("a", 43)}, "code_challenge_method": {"S256"},
	}.Encode()

	if viewer := handle("GET", "/runlight/oauth/authorize?"+params, []string{"cookie", "viewer"}, ""); viewer.Status != 403 {
		t.Errorf("a viewer cannot hand an app the owner's rights: %d %s", viewer.Status, viewer.Text())
	}
	forced := handle("POST", "/runlight/oauth/authorize", []string{"cookie", "viewer", "origin", "https://example.com", "content-type", formType}, params+"&decision=allow")
	if forced.Status != 403 {
		t.Errorf("nor by posting the consent form itself: %d %s", forced.Status, forced.Text())
	}
	if got := forced.Header.Get("location"); got != "" {
		t.Errorf("sent on to %q", got)
	}

	owner := handle("GET", "/runlight/oauth/authorize?"+params, []string{"cookie", "owner"}, "")
	if owner.Status != 200 {
		t.Fatalf("the owner's consent page: %d %s", owner.Status, owner.Text())
	}
	page := owner.Text()
	if !strings.Contains(page, "wants to sign in to this Runlight as its owner") {
		t.Errorf("the owner is told it acts as the owner: %s", page)
	}
	if strings.Contains(page, "Changing your password") {
		t.Errorf("and promised nothing about passwords, which the host keeps: %s", page)
	}
}
