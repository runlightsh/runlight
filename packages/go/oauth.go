package runlight

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"regexp"
	"slices"
	"strings"
	"sync"

	"runlight.sh/go/internal/accounts"
	"runlight.sh/go/internal/js"
	"runlight.sh/go/internal/messages"
	"runlight.sh/go/internal/web"
	"runlight.sh/go/internal/whatwg"
)

// OAuth for the MCP server, so apps that connect only through OAuth (the
// Claude and ChatGPT web connectors) can reach it. Runlight is both the
// resource and the authorization server. The token is an ordinary API token,
// so it appears in Settings, API and AI, beside the others, and deleting it
// there disconnects the app. It reads stats, or with the "manage" scope
// (asked for by a Runlight hub) it also changes one site's settings. With the
// "account" scope (asked for by the Runlight apps for iPhone and Mac, as Sign
// in with Runlight) it acts as the account that allowed it: whatever that
// person can read and change. With the "cms" scope (asked for by the
// WordPress, Drupal, and Craft plugins) it is the site's dashboard key, which
// only opens its read-only dashboard in the CMS, and the answer also carries
// the site's agents key, so connecting fills in the plugin's settings.

const (
	codeMs = 5 * 60_000
	// unusedClientMs: an app stored before client ids were signed, which never finished connecting within a day, is removed.
	unusedClientMs = 86_400_000
	// registrationsPerMinute is the registrations one address may make a minute.
	registrationsPerMinute = 10
	// maxClientID is the longest client id, which carries the app's name and redirect addresses.
	maxClientID = 2048
)

// oauthScopes are the scopes a token from OAuth may have.
var oauthScopes = []string{"read", "manage", "cms", "account"}

// mcpScope is the scope the MCP endpoint offers. An MCP client asks for every scope it is offered, so it is
// offered only read: manage and cms are for a hub and the CMS plugins, which ask for them by name.
const mcpScope = "read"

// agentsKey is the key a CMS plugin reports AI agents reading a site's pages with: made on first ask, or a new one that
// replaces it. It is kept sealed with the server's secret, as the mail service's keys are, so a copied database alone
// cannot report for the site; one kept before as plain text is sealed the next time it is read.
func agentsKey(ctx context.Context, r *Runlight, site string, replace bool) (string, error) {
	name := "observe-key:" + site
	if !replace {
		made, err := r.seal("rlo_" + randomID(20))
		if err != nil {
			return "", err
		}
		stored, err := r.Store.SettingOrAdd(ctx, name, func() string { return made })
		if err != nil {
			return "", err
		}
		if key, ok := r.openAgentsKey(stored); ok {
			if strings.HasPrefix(stored, "rlo_") {
				sealed, err := r.seal(key)
				if err != nil {
					return "", err
				}
				if err := r.Store.SetSetting(ctx, name, &sealed); err != nil {
					return "", err
				}
			}
			return key, nil
		}
		// One sealed under a secret the server no longer has cannot be shown or checked, so it is replaced.
	}
	key := "rlo_" + randomID(20)
	sealed, err := r.seal(key)
	if err != nil {
		return "", err
	}
	return key, r.Store.SetSetting(ctx, name, &sealed)
}

// openAgentsKey is a site's agents key as kept in its setting: sealed, or plain text from before keys were sealed.
// False when it cannot be opened.
func (r *Runlight) openAgentsKey(stored string) (string, bool) {
	if strings.HasPrefix(stored, "rlo_") {
		return stored, true
	}
	return r.unseal(stored)
}

var trailingDots = regexp.MustCompile(`\.+$`)

// siteHost is a redirect address's host as a site's domains are kept: lowercase, with no port and no www.
func siteHost(redirect string) string {
	return strings.TrimPrefix(trailingDots.ReplaceAllString(strings.ToLower(whatwg.MustParse(redirect).Hostname), ""), "www.")
}

type oauthHost struct {
	r        *Runlight
	base     string
	isOwner  func(ctx context.Context, request *Request) bool
	isReader func(ctx context.Context, request *Request) bool
	// personal is whether Runlight's own accounts are on, so an app's sign-in (the account scope) acts as the person who
	// allowed it. Without them it acts as the owner, so only the owner may allow one.
	personal bool
	// isSiteOnly is whether the request comes from an account kept to one site, which connects no apps and is told so in its own words.
	isSiteOnly func(ctx context.Context, request *Request) bool
	signIn     string
	accountOf  func(ctx context.Context, request *Request) string
	tokenMade  func(ctx context.Context, token TokenRow, by string) bool
	// csrf is the token the consent form sends back in its csrf field, for the app's own check of where it comes from.
	csrf func() string

	limitOnce sync.Once
	limit     *rateLimit
}

type oauthClient struct {
	name      string
	redirects []string
	createdAt float64
	usedAt    *float64
	raw       *js.Object
}

func base64urlText(text string) string { return base64.RawURLEncoding.EncodeToString([]byte(text)) }

func fromBase64urlText(text string) string {
	decoded, err := atob(strings.NewReplacer("-", "+", "_", "/").Replace(text))
	if err != nil {
		return ""
	}
	b := make([]byte, 0, len(decoded))
	for _, r := range decoded {
		b = append(b, byte(r))
	}
	return web.DecodeUTF8(b)
}

// clientKey is the key client ids are signed with, made on first use and kept in the database for every process.
func (o *oauthHost) clientKey(ctx context.Context) (string, error) {
	// Written only if no other request wrote one first, so every process signs with the same key.
	return o.r.Store.SettingOrAdd(ctx, "oauth-key", func() string { return randomID(32) })
}

var (
	storedClientID = regexp.MustCompile(`^[a-f0-9]{32}$`)
	signedClientID = regexp.MustCompile(`^([A-Za-z0-9_-]+)\.([a-f0-9]{64})$`)
)

// clientFor is the app a client id names, and where to note that it
// connected. A new id carries the app's name and addresses, signed, so
// registering stores nothing. Ids from before that were stored.
func (o *oauthHost) clientFor(ctx context.Context, id string) (*oauthClient, string, error) {
	if storedClientID.MatchString(id) {
		stored, ok, err := o.r.Store.Setting(ctx, "oauth-client:"+id)
		if err != nil || !ok || stored == "" {
			return nil, "", err
		}
		parsed, err := js.Parse(stored)
		if err != nil {
			return nil, "", err
		}
		return clientOf(js.Obj(parsed)), "oauth-client:" + id, nil
	}
	parts := signedClientID.FindStringSubmatch(id)
	if parts == nil || len(parts[1]) > 2000 || len(id) > maxClientID {
		return nil, "", nil
	}
	key, err := o.clientKey(ctx)
	if err != nil {
		return nil, "", err
	}
	if !constantTimeEqual(parts[2], hmacHex(key, parts[1])) {
		return nil, "", nil
	}
	meta, err := js.Parse(fromBase64urlText(parts[1]))
	if err != nil {
		return nil, "", err
	}
	usedKey := "oauth-used:" + sha256Hex(id)
	used, has, err := o.r.Store.Setting(ctx, usedKey)
	if err != nil {
		return nil, "", err
	}
	client := &oauthClient{name: js.String(js.Dig(meta, "n")), createdAt: js.Num(js.Dig(meta, "t"))}
	for _, r := range js.Arr(js.Dig(meta, "r")) {
		client.redirects = append(client.redirects, js.String(r))
	}
	if has && used != "" {
		client.usedAt = ptr(js.Number(used))
	}
	return client, usedKey, nil
}

func clientOf(o *js.Object) *oauthClient {
	c := &oauthClient{name: js.String(o.Value("name")), createdAt: js.Num(o.Value("createdAt")), raw: o}
	for _, r := range js.Arr(o.Value("redirects")) {
		c.redirects = append(c.redirects, js.String(r))
	}
	if v, ok := o.Value("usedAt").(float64); ok {
		c.usedAt = &v
	}
	return c
}

var oauthCORS = []string{"access-control-allow-origin", "*", "access-control-allow-headers", "authorization, content-type, mcp-protocol-version", "access-control-allow-methods", "GET, POST, OPTIONS"}

func oauthJSON(body any, status int) *Response {
	headers := append([]string{"content-type", "application/json; charset=utf-8", "cache-control", "no-store", "x-content-type-options", "nosniff"}, oauthCORS...)
	return web.NewResponse(status, []byte(js.Stringify(body)), headers...)
}

func oauthError(code, description string, status int) *Response {
	return oauthJSON(js.NewObject("error", code, "error_description", description), status)
}

// S256 is base64url of SHA-256, as PKCE's S256 method compares.
func S256(verifier string) string {
	sum := sha256.Sum256([]byte(js.WellFormed(verifier)))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

var (
	httpsRedirect    = regexp.MustCompile(`^https://[^/]+`)
	loopbackRedirect = regexp.MustCompile(`^http://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?/`)
	nativeRedirect   = regexp.MustCompile(`^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+:/[^/]`)
	challengePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43,128}$`)
	scopeSplit       = regexp.MustCompile(`[\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]+`)
)

// allowedRedirect: where an app may be sent back to is an https address, one on this computer, or a native
// app's own address as RFC 8252 describes, a scheme named for a domain it owns such as sh.runlight.mac:/oauth.
// Another app could claim the same scheme on a phone, so the code is only good with the PKCE verifier the real
// app kept.
func allowedRedirect(value string) bool {
	return (httpsRedirect.MatchString(value) || loopbackRedirect.MatchString(value) || nativeRedirect.MatchString(value)) && whatwg.CanParse(value)
}

// destination is what the consent page names as where the answer goes: the site's host, or a native app's scheme.
func destination(redirect string) string {
	to := whatwg.MustParse(redirect)
	if to.Protocol == "https:" || to.Protocol == "http:" {
		return to.Host()
	}
	return strings.TrimSuffix(to.Protocol, ":")
}

// maxOAuthBody is the most an OAuth request's body may be: a registration, a consent form, or a code swap is far smaller.
const maxOAuthBody = 64 * 1024

// oauthTooLarge is the refusal for a body past the cap, since not every host caps a request body before it reaches the app.
func oauthTooLarge() *Response {
	return oauthError("invalid_request", "Send a smaller body", 413)
}

// ResourceMetadataURL is the URL that a 401 from the MCP endpoint points clients at, to start OAuth.
func ResourceMetadataURL(origin, base string) string {
	return origin + base + "/.well-known/oauth-protected-resource"
}

// respond answers the OAuth paths, or nil for anything else. path is
// relative to the routes' base; the two well-known documents are also
// answered at the site's root for clients that look there.
func (o *oauthHost) respond(c *call, path string, u *whatwg.URL) (*Response, error) {
	ctx, request, r := c.ctx, c.req, o.r
	issuer := u.Origin() + o.base
	if request.Method == "OPTIONS" && (strings.HasPrefix(path, "/.well-known/oauth-") || strings.HasPrefix(path, "/.well-known/openid-configuration") || strings.HasPrefix(path, "/oauth/")) {
		return web.NewResponse(204, nil, oauthCORS...), nil
	}
	if strings.HasPrefix(path, "/.well-known/oauth-protected-resource") {
		return oauthJSON(js.NewObject("resource", issuer+"/mcp", "authorization_servers", []string{issuer}, "scopes_supported", []string{mcpScope}, "bearer_methods_supported", []string{"header"}), 200), nil
	}
	if strings.HasPrefix(path, "/.well-known/oauth-authorization-server") || strings.HasPrefix(path, "/.well-known/openid-configuration") {
		return oauthJSON(js.NewObject(
			"issuer", issuer,
			"authorization_endpoint", issuer+"/oauth/authorize",
			"token_endpoint", issuer+"/oauth/token",
			"registration_endpoint", issuer+"/oauth/register",
			"response_types_supported", []string{"code"},
			"grant_types_supported", []string{"authorization_code"},
			"code_challenge_methods_supported", []string{"S256"},
			"token_endpoint_auth_methods_supported", []string{"none"},
			"scopes_supported", oauthScopes,
		), 200), nil
	}
	if path == "/oauth/register" && request.Method == "POST" {
		if err := r.Init(ctx); err != nil {
			return nil, err
		}
		o.limitOnce.Do(func() { o.limit = newRateLimit(registrationsPerMinute, r.now) })
		if !o.limit.allow(r.ClientIP(request)) {
			return oauthError("invalid_client_metadata", "Too many registrations from this address. Wait a minute and try again.", 429), nil
		}
		if bodyOver(request, maxOAuthBody) {
			return oauthTooLarge(), nil
		}
		body, _ := request.JSON()
		redirects := []string{}
		for _, v := range js.Arr(js.Dig(body, "redirect_uris")) {
			if s := js.String(v); allowedRedirect(s) && len(redirects) < 10 {
				redirects = append(redirects, s)
			}
		}
		if len(redirects) == 0 {
			return oauthError("invalid_redirect_uri", "Register at least one https redirect address, or a native app's own scheme such as com.example.app:/callback", 400), nil
		}
		name := "An app"
		if v := js.Dig(body, "client_name"); v != nil {
			name = js.String(v)
		}
		return o.register(ctx, name, redirects)
	}
	if path == "/oauth/authorize" && (request.Method == "GET" || request.Method == "POST") {
		return o.authorize(c, u)
	}
	if path == "/oauth/token" && request.Method == "POST" {
		if err := r.Init(ctx); err != nil {
			return nil, err
		}
		if bodyOver(request, maxOAuthBody) {
			return oauthTooLarge(), nil
		}
		var form *whatwg.SearchParams
		if strings.TrimSpace(strings.Split(request.Header.Get("content-type"), ";")[0]) == "application/json" {
			form = whatwg.NewSearchParams()
			if parsed, err := request.JSON(); err == nil {
				js.Obj(parsed).Each(func(k string, v any) { form.Append(k, js.String(v)) })
			}
		} else {
			form = whatwg.ParseQuery(request.Text())
		}
		if form.Value("grant_type") != "authorization_code" {
			return oauthError("unsupported_grant_type", "Only authorization_code is supported", 400), nil
		}
		key := "oauth-code:" + sha256Hex(form.Value("code"))
		// A code works once: it is gone before anything else is checked, and of two swaps at once only one gets it.
		stored, has, err := r.Store.TakeSetting(ctx, key)
		if err != nil {
			return nil, err
		}
		var grant *js.Object
		if has && stored != "" {
			parsed, err := js.Parse(stored)
			if err != nil {
				return nil, err
			}
			grant = js.Obj(parsed)
		}
		if grant == nil || js.Num(grant.Value("expires")) < float64(r.now()) {
			return oauthError("invalid_grant", "The code has expired or was already used", 400), nil
		}
		clientID, _ := form.Get("client_id")
		redirectURI, _ := form.Get("redirect_uri")
		if grant.Value("client") != clientID || grant.Value("redirect") != redirectURI {
			return oauthError("invalid_grant", "The code was issued to another app", 400), nil
		}
		if S256(form.Value("code_verifier")) != js.String(grant.Value("challenge")) {
			return oauthError("invalid_grant", "The code verifier does not match", 400), nil
		}
		// The first row an app gets here: it has connected, so a request it gets wrong may go back to it.
		client, usedKey, err := o.clientFor(ctx, js.String(grant.Value("client")))
		if err != nil {
			return nil, err
		}
		name := "An app"
		if client != nil {
			name = client.name
			if client.usedAt == nil {
				var value string
				if strings.HasPrefix(usedKey, "oauth-client:") {
					raw := client.raw.Clone()
					raw.Set("usedAt", r.now())
					value = js.Stringify(raw)
				} else {
					value = js.FormatNumber(float64(r.now()))
				}
				if err := r.Store.SetSetting(ctx, usedKey, &value); err != nil {
					return nil, err
				}
			}
		}
		secret := tokenPrefix + randomID(20)
		scope := "read"
		if g := grant.Value("scope"); g == "cms" || g == "manage" || g == "account" {
			scope = g.(string)
		}
		// Where there are accounts, an app's sign-in is a person's, so one allowed by nobody in particular cannot be made.
		if by, _ := grant.Value("by").(string); scope == "account" && o.accountOf != nil && by == "" {
			return oauthError("invalid_grant", "Sign in to Runlight to allow this app", 400), nil
		}
		site := js.String(grant.Value("site"))
		// A CMS plugin's token is the site's dashboard key, which only opens its read-only dashboard there.
		rowScope := scope
		if scope == "cms" {
			rowScope = "embed"
		}
		row := TokenRow{ID: randomID(12), Name: head16(name+" (OAuth)", 100), Site: site, Scope: rowScope, Hash: sha256Hex(secret), Hint: secret[len(secret)-4:], CreatedAt: r.now()}
		if err := r.Store.InsertToken(ctx, row); err != nil {
			return nil, err
		}
		// Someone removed, or no longer an owner, between allowing the app and its swapping the code gets nothing.
		if by, ok := grant.Value("by").(string); ok && by != "" && o.tokenMade != nil && !o.tokenMade(ctx, row, by) {
			if _, err := r.Store.DeleteToken(ctx, row.ID); err != nil {
				return nil, err
			}
			return oauthError("invalid_grant", "Whoever allowed this app can no longer connect it", 400), nil
		}
		// A hub's own address, from where it asked to be sent back, so the picker only ever sends choices there.
		if scope == "manage" {
			origin := whatwg.MustParse(js.String(grant.Value("redirect"))).Origin()
			if err := r.Store.SetSetting(ctx, "token-origin:"+row.ID, &origin); err != nil {
				return nil, err
			}
		}
		// A CMS plugin gets the site's agents key too, so connecting fills in every key its settings ask for.
		if scope == "cms" {
			key, err := agentsKey(ctx, r, site, false)
			if err != nil {
				return nil, err
			}
			return oauthJSON(js.NewObject("access_token", secret, "token_type", "Bearer", "scope", scope, "site", site, "agents_key", key), 200), nil
		}
		// site is not part of OAuth, but a hub needs to know which site it was given.
		out := js.NewObject("access_token", secret, "token_type", "Bearer", "scope", scope)
		if site != "" {
			out.Set("site", site)
		}
		return oauthJSON(out, 200), nil
	}
	return nil, nil
}

func (o *oauthHost) authorize(c *call, u *whatwg.URL) (*Response, error) {
	ctx, request, r, base := c.ctx, c.req, o.r, o.base
	if err := r.Init(ctx); err != nil {
		return nil, err
	}
	tr := messages.New(acceptedLanguage(request))
	// A message for a page: its own text escaped, then each {name} filled with the HTML given beside it.
	h := func(key string, vars ...string) string {
		filled := map[string]string{}
		for i := 0; i+1 < len(vars); i += 2 {
			filled[vars[i]] = vars[i+1]
		}
		return tr.HTML(key, filled)
	}
	oauthPage := func(title, body string, status int) *Response { return oauthPageIn(tr.Lang, title, body, status) }
	form := u.SearchParams()
	if request.Method == "POST" {
		if bodyOver(request, maxOAuthBody) {
			return oauthTooLarge(), nil
		}
		form = whatwg.ParseQuery(request.Text())
	}
	clientID := form.Value("client_id")
	client, _, err := o.clientFor(ctx, clientID)
	if err != nil {
		return nil, err
	}
	redirect := form.Value("redirect_uri")
	// Without a known client and one of its own addresses there is nowhere safe to send an answer.
	// An address that does not parse, from an app registered before those were refused, is no address of its own.
	if client == nil || !contains(client.redirects, redirect) || !whatwg.CanParse(redirect) {
		return oauthPage(h("oauth.unregisteredTitle"), "<p>"+h("oauth.startAgain")+"</p>", 400), nil
	}
	back := func(pairs ...string) *Response {
		to := whatwg.MustParse(redirect)
		q := to.SearchParams()
		for i := 0; i+1 < len(pairs); i += 2 {
			q.Set(pairs[i], pairs[i+1])
		}
		if state := form.Value("state"); state != "" {
			q.Set("state", state)
		}
		to.SetSearchParams(q)
		return web.NewResponse(303, nil, "location", to.Href(), "cache-control", "no-store")
	}
	// Anyone can register an app with any address, so until an owner has allowed it once, a request it got
	// wrong ends on a page here rather than sending a visitor who is not signed in on to it.
	refuse := func(pairs ...string) *Response {
		if client.usedAt != nil {
			return back(pairs...)
		}
		what := pairs[1]
		if len(pairs) >= 4 {
			what = pairs[3]
		}
		return oauthPage(h("oauth.unsupportedTitle"), "<p>"+h("oauth.unsupported", "app", escapeHTML(client.name), "error", escapeHTML(what))+"</p>", 400)
	}
	if form.Value("response_type") != "code" {
		return refuse("error", "unsupported_response_type"), nil
	}
	challenge := form.Value("code_challenge")
	if form.Value("code_challenge_method") != "S256" || !challengePattern.MatchString(challenge) {
		return refuse("error", "invalid_request", "error_description", "PKCE with S256 is required"), nil
	}
	// A hub asks for manage and a CMS plugin for cms, each on its own. An app asking for more than one
	// is a generic client asking for everything it was offered, and gets read, the least of them.
	var scopes []string
	for _, s := range scopeSplit.Split(form.Value("scope"), -1) {
		if contains(oauthScopes, s) && !contains(scopes, s) {
			scopes = append(scopes, s)
		}
	}
	cms := len(scopes) == 1 && scopes[0] == "cms"
	manage := len(scopes) == 1 && scopes[0] == "manage"
	// An app signing in as the person, such as Runlight for iPhone, which can do what they can.
	account := len(scopes) == 1 && scopes[0] == "account"
	// A CMS plugin is for the site it runs on: one of the sites counting its admin's domain, or a new one for it.
	host := siteHost(redirect)
	// As the tracker counts: a site that lists the domain, or the only site here when it lists none, which counts any.
	var local []SiteRow
	for _, s := range r.Sites() {
		if _, remote := r.Remote(s.ID); !remote {
			local = append(local, s)
		}
	}
	var counting []SiteRow
	if len(local) == 1 && len(local[0].Hostnames) == 0 {
		counting = local
	} else {
		for _, s := range local {
			if contains(s.Hostnames, host) {
				counting = append(counting, s)
			}
		}
	}

	// Signing an app in as the person suits anyone signed in, a viewer too, since it can only do what they can. Where
	// there are no accounts it acts as the owner instead, so there only the owner may allow it.
	allowed := o.isOwner(ctx, request) || (account && o.personal && o.isReader != nil && o.isReader(ctx, request))
	if !allowed {
		// Someone signed in who may only read would be sent to sign in again and again.
		if o.isReader != nil && o.isReader(ctx, request) {
			message := "oauth.viewer"
			if o.isSiteOnly != nil && o.isSiteOnly(ctx, request) {
				message = "oauth.siteAccount"
			}
			return oauthPage(h("oauth.viewerTitle"), "<p>"+h(message, "app", escapeHTML(client.name))+"</p>", 403), nil
		}
		// The site stays, since on the way in it only says which one to offer first.
		kept := whatwg.NewSearchParams()
		for _, pair := range form.Pairs() {
			if pair[0] != "decision" {
				kept.Append(pair[0], pair[1])
			}
		}
		here := u.Pathname + "?" + kept.String()
		if o.signIn != "" {
			return web.NewResponse(303, nil, "location", o.signIn+"?next="+encodeURIComponent(here), "cache-control", "no-store"), nil
		}
		home := firstNonEmpty(base, "/")
		return oauthPage(h("oauth.signInTitle"), `<p>`+h("oauth.signIn", "link", `<a href="`+escapeHTML(home)+`">`+escapeHTML(u.Host()+home)+`</a>`, "app", escapeHTML(client.name))+`</p>`, 401), nil
	}

	if request.Method == "GET" {
		var hidden strings.Builder
		for _, k := range []string{"response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"} {
			if v, ok := form.Get(k); ok {
				hidden.WriteString(`<input type="hidden" name="` + k + `" value="` + escapeHTML(v) + `">`)
			}
		}
		if o.csrf != nil {
			hidden.WriteString(`<input type="hidden" name="csrf" value="` + escapeHTML(o.csrf()) + `">`)
		}
		// The app names itself, so the page also shows where the answer goes, which it cannot fake.
		sendsTo := `<p class="note">` + h("oauth.sendsTo", "host", "<strong>"+escapeHTML(destination(redirect))+"</strong>") + `</p>`
		name := escapeHTML(client.name)
		if cms {
			if len(counting) == 0 && !r.ManagedSites {
				return oauthPage(h("oauth.addSiteTitle"), `<p>`+h("oauth.addSite", "host", "<strong>"+escapeHTML(host)+"</strong>", "app", name)+`</p>`, 400), nil
			}
			var choices strings.Builder
			for _, s := range counting {
				choices.WriteString(`<option value="` + escapeHTML(s.ID) + `">` + escapeHTML(s.Name) + `</option>`)
			}
			if r.ManagedSites && len(counting) == 0 {
				choices.WriteString(`<option value="new">` + h("oauth.newSite", "host", escapeHTML(host)) + `</option>`)
			}
			return oauthPage(h("oauth.connectTitle", "app", name), `<p>`+h("oauth.cmsIntro", "app", "<strong>"+name+"</strong>", "host", "<strong>"+escapeHTML(host)+"</strong>")+`</p>
<p>`+h("oauth.cmsDetail")+`</p>
`+sendsTo+`
<form method="post" action="`+escapeHTML(base)+`/oauth/authorize">`+hidden.String()+`
<label>`+h("app.site")+`<select name="site">`+choices.String()+`</select></label>
<p class="note">`+h("oauth.cmsNote", "app", name)+`</p>
<div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">`+h("oauth.deny")+`</button><button type="submit" name="decision" value="allow">`+h("oauth.allow")+`</button></div></form>`, 200), nil
		}
		if account {
			intro, detail := "oauth.accountIntro", "oauth.accountDetail"
			if !o.personal {
				intro, detail = "oauth.ownerIntro", "oauth.ownerDetail"
			}
			return oauthPage(h("oauth.connectTitle", "app", name), `<p>`+h(intro, "app", "<strong>"+name+"</strong>")+`</p>
<p>`+h(detail)+`</p>
`+sendsTo+`
<form method="post" action="`+escapeHTML(base)+`/oauth/authorize">`+hidden.String()+`
<p class="note">`+h("oauth.accountNote", "app", name)+`</p>
<div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">`+h("oauth.deny")+`</button><button type="submit" name="decision" value="allow">`+h("oauth.allow")+`</button></div></form>`, 200), nil
		}
		if manage {
			// Changing settings is for one site at a time, so there is no "every site" here.
			wanted := form.Value("site")
			var choices strings.Builder
			for _, s := range r.Sites() {
				if _, remote := r.Remote(s.ID); remote {
					continue
				}
				selected := ""
				if s.ID == wanted {
					selected = " selected"
				}
				choices.WriteString(`<option value="` + escapeHTML(s.ID) + `"` + selected + `>` + escapeHTML(s.Name) + `</option>`)
			}
			return oauthPage(h("oauth.connectTitle", "app", name), `<p>`+h("oauth.manageIntro", "app", "<strong>"+name+"</strong>")+`</p>
<p>`+h("oauth.manageDetail")+`</p>
`+sendsTo+`
<form method="post" action="`+escapeHTML(base)+`/oauth/authorize">`+hidden.String()+`
<label>`+h("app.site")+`<select name="site">`+choices.String()+`</select></label>
<p class="note">`+h("oauth.manageNote", "app", name)+`</p>
<div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">`+h("oauth.deny")+`</button><button type="submit" name="decision" value="allow">`+h("oauth.allow")+`</button></div></form>`, 200), nil
		}
		options := ""
		if sites := r.Sites(); len(sites) > 1 {
			for _, s := range sites {
				options += `<option value="` + escapeHTML(s.ID) + `">` + h("oauth.siteOnly", "site", escapeHTML(s.Name)) + `</option>`
			}
		}
		return oauthPage(h("oauth.connectTitle", "app", name), `<p>`+h("oauth.readIntro", "app", "<strong>"+name+"</strong>")+`</p>
`+sendsTo+`
<form method="post" action="`+escapeHTML(base)+`/oauth/authorize">`+hidden.String()+`
<label>`+h("oauth.readSites")+`<select name="site"><option value="">`+h("tokens.allSites")+`</option>`+options+`</select></label>
<p class="note">`+h("oauth.readNote")+`</p>
<div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">`+h("oauth.deny")+`</button><button type="submit" name="decision" value="allow">`+h("oauth.allow")+`</button></div></form>`, 200), nil
	}
	// The consent form posts here from this page only; a form from another site is refused.
	if origin, has := request.Header.Lookup("origin"); has && origin != "" && origin != u.Origin() {
		return oauthPage(h("oauth.anotherSiteTitle"), "<p>"+h("oauth.startAgain")+"</p>", 403), nil
	}
	if form.Value("decision") != "allow" {
		return back("error", "access_denied"), nil
	}
	site := form.Value("site")
	if cms {
		if site == "new" {
			if len(counting) > 0 {
				site = counting[0].ID
			} else if r.ManagedSites {
				added, err := r.AddSite(ctx, js.NewObject("hostnames", []any{host}))
				if err != nil {
					// Such as an address, which a site cannot count by: there is no new site to make.
					if isRangeError(err) {
						return back("error", "invalid_request", "error_description", err.Error()), nil
					}
					return nil, err
				}
				site = added.ID
			} else {
				site = ""
			}
		} else if !slices.ContainsFunc(counting, func(s SiteRow) bool { return s.ID == site }) {
			site = ""
		}
		if site == "" {
			return back("error", "invalid_request", "error_description", "Pick a site that counts "+host), nil
		}
	}
	if _, known := r.Site(site); site != "" && !known {
		return back("error", "invalid_request", "error_description", "Unknown site"), nil
	}
	if _, remote := r.Remote(site); manage && (site == "" || remote) {
		return back("error", "invalid_request", "error_description", "Pick the site to manage"), nil
	}
	code := randomID(32)
	scope := "read"
	if cms {
		scope = "cms"
	} else if manage {
		scope = "manage"
	} else if account {
		scope = "account"
		// The person's own sign-in reaches the sites their account does, so it names none.
		site = ""
	}
	grant := js.NewObject("client", clientID, "redirect", redirect, "challenge", challenge, "site", site, "scope", scope, "expires", r.now()+codeMs)
	if o.accountOf != nil {
		if by := o.accountOf(ctx, request); by != "" {
			grant.Set("by", by)
		}
	}
	if err := r.Store.SetSetting(ctx, "oauth-code:"+sha256Hex(code), ptr(js.Stringify(grant))); err != nil {
		return nil, err
	}
	return back("code", code), nil
}

// register registers a client by signing its name and addresses into its
// id, so nothing is stored until an owner allows it and the app swaps its code.
func (o *oauthHost) register(ctx context.Context, name string, redirects []string) (*Response, error) {
	r := o.r
	now := r.now()
	// Apps stored before ids were signed, which never connected, and codes nobody exchanged are cleared away.
	clients, err := r.Store.SettingsStartingWith(ctx, "oauth-client:")
	if err != nil {
		return nil, err
	}
	for _, s := range clients {
		parsed, err := js.Parse(s.Value)
		if err != nil {
			return nil, err
		}
		if js.Dig(parsed, "usedAt") == nil && float64(now)-js.Num(js.Dig(parsed, "createdAt")) >= unusedClientMs {
			if err := r.Store.SetSetting(ctx, s.Key, nil); err != nil {
				return nil, err
			}
		}
	}
	codes, err := r.Store.SettingsStartingWith(ctx, "oauth-code:")
	if err != nil {
		return nil, err
	}
	for _, s := range codes {
		parsed, err := js.Parse(s.Value)
		if err != nil {
			return nil, err
		}
		if js.Num(js.Dig(parsed, "expires")) < float64(now) {
			if err := r.Store.SetSetting(ctx, s.Key, nil); err != nil {
				return nil, err
			}
		}
	}
	clientName := head16(jsTrim(name), 80)
	if clientName == "" {
		clientName = "An app"
	}
	payload := base64urlText(js.Stringify(js.NewObject("n", clientName, "r", redirects, "t", now)))
	key, err := o.clientKey(ctx)
	if err != nil {
		return nil, err
	}
	id := payload + "." + hmacHex(key, payload)
	if len(id) > maxClientID {
		return oauthError("invalid_client_metadata", "Register fewer or shorter redirect addresses", 400), nil
	}
	return oauthJSON(js.NewObject("client_id", id, "client_name", clientName, "redirect_uris", redirects, "token_endpoint_auth_method", "none",
		"grant_types", []string{"authorization_code"}, "response_types", []string{"code"}), 201), nil
}

// oauthCSS is the consent page's look, which the sign-in pages share: the Runlight mark over a card that fits any
// screen. On a phone, where an app opens it in a sheet, the buttons stack full width with Allow on top, and fields keep
// to 16px text so the browser does not zoom in on them.
const oauthCSS = `:root{color-scheme:light dark;--page:#f4f4f5;--card:#fff;--ink:#111827;--muted:#4b5563;--line:#e5e7eb;--field:#fff}@media (prefers-color-scheme:dark){:root{--page:#09090b;--card:#141417;--ink:#fafafa;--muted:#a1a1aa;--line:#27272a;--field:#0c0c0e}}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--page);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%}main{width:min(440px,100%);padding:28px;border:1px solid var(--line);border-radius:16px;background:var(--card)}.brand{display:flex;align-items:center;gap:9px;margin:0 0 22px;font-weight:700;font-size:16px}.mark{width:27px;height:27px;flex:none}h1{margin:0 0 12px;font-size:21px;line-height:1.3}p{margin:0 0 16px;color:var(--muted)}p strong{color:var(--ink)}a{color:inherit}label{display:block;margin:0 0 16px;font-size:13px;font-weight:600}select{display:block;width:100%;height:42px;margin-top:6px;padding:0 36px 0 12px;border:1px solid var(--line);border-radius:8px;background:var(--field) url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 16 16%27%3E%3Cpath d=%27M4 6l4 4 4-4%27 fill=%27none%27 stroke=%27%238a8a93%27 stroke-width=%271.6%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E") right 12px center/14px no-repeat;color:var(--ink);font:inherit;font-weight:400;appearance:none;cursor:pointer}.note{font-size:13px}.buttons{display:flex;justify-content:flex-end;gap:8px;margin-top:22px}button{height:42px;padding:0 20px;border:0;border-radius:8px;background:var(--ink);color:var(--card);font:inherit;font-weight:600;cursor:pointer}button.ghost{background:none;color:var(--ink);border:1px solid var(--line)}@media (max-width:480px){body{place-items:start center;padding:16px 12px}main{padding:22px}.buttons{flex-direction:column-reverse}.buttons button{width:100%;height:46px}}@media (pointer:coarse){select,input{font-size:16px}}`

// oauthPageIn is a page in the visitor's language, with a title already written as HTML.
func oauthPageIn(lang, title, body string, status int) *Response {
	return web.NewResponse(status, []byte(`<!doctype html><html lang="`+lang+`"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>`+title+` | Runlight</title>
<style>`+oauthCSS+`</style></head><body><main><div class="brand">`+accounts.Mark+`<span>Runlight</span></div><h1>`+title+`</h1>`+body+`</main></body></html>`),
		"content-type", "text/html; charset=utf-8",
		"cache-control", "no-store",
		// No form-action rule: browsers apply it to the redirect back to the app after Allow.
		"content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'",
		"x-frame-options", "DENY",
		// same-origin, not no-referrer: under no-referrer a form post carries Origin: null, which the consent check refuses.
		"referrer-policy", "same-origin")
}
