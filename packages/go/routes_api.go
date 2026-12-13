package runlight

import (
	"context"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strings"

	"runlight.sh/go/internal/assets"
	"runlight.sh/go/internal/js"
	"runlight.sh/go/internal/web"
	"runlight.sh/go/internal/whatwg"
)

var (
	funnelPath  = regexp.MustCompile(`^/api/funnels/[a-f0-9]{24}$`)
	totalsPath  = regexp.MustCompile(`^/api/imports(?:/([a-f0-9]{24})(?:/(rows|keep))?)?$`)
	goalAnyPath = regexp.MustCompile(`^/api/goals/[^/]+$`)
	siteOnePath = regexp.MustCompile(`^/api/sites/([^/]+)$`)
	linkGetPath = regexp.MustCompile(`^/api/links/[a-f0-9]+$`)
	throughStep = regexp.MustCompile(`^(\d+):(.+)$`)
	propName64  = regexp.MustCompile(`^[^"\\]{1,64}$`)
	localePath  = regexp.MustCompile(`^/assets/locale\.([a-z]{2,3})\.([a-f0-9]+)\.json$`)
	unsubPath   = regexp.MustCompile(`^/unsubscribe/([^/]+)/?$`)
	sharePage   = regexp.MustCompile(`^/share/([^/]+)/?$`)
)

func ok() *Response { return jsonAnswer(js.NewObject("ok", true), 200) }

func methodIn(method string, list ...string) bool {
	for _, m := range list {
		if m == method {
			return true
		}
	}
	return false
}

// embedAPI answers POST /api/embed: a ticket for one load of the dashboard inside a CMS's admin pages.
func (rt *Routes) embedAPI(c *call) (*Response, error) {
	ctx, request, r := c.ctx, c.req, rt.r
	token, err := rt.apiToken(c)
	if err != nil {
		return nil, err
	}
	if token == nil {
		return denied(canNo), nil
	}
	if token.Scope != "embed" {
		return Coded("Use the site's dashboard key, made in Settings, Install", "embed_token", 403, nil), nil
	}
	site, known := r.Site(token.Site)
	if !known {
		return Coded("Unknown site", "unknown_site", 404, nil), nil
	}
	body, refused := readJSON(request)
	if refused != nil {
		return refused, nil
	}
	origin := field(body, "origin")
	var parsed *whatwg.URL
	if originPattern.MatchString(origin) && js.Length16(origin) <= 200 {
		parsed, _ = whatwg.Parse(origin)
	}
	if parsed == nil || parsed.Origin() != origin {
		return Coded("Send the admin page's origin, such as https://example.com", "embed_origin", 400, nil), nil
	}
	// Only https and the default port, so a plain http page or another service on the same name cannot frame
	// the dashboard; a page on this computer, for development, may use http and any port. The name must be
	// one of the site's own, which are kept without www, so www. is the only difference allowed.
	local := parsed.Hostname == "localhost" || parsed.Hostname == "127.0.0.1" || parsed.Hostname == "[::1]"
	if !local && (parsed.Protocol != "https:" || parsed.Port != "") {
		return Coded("Send the admin page's origin, such as https://example.com", "embed_origin", 400, nil), nil
	}
	host := strings.TrimPrefix(parsed.Hostname, "www.")
	hostnames := site.Hostnames
	if remote, isRemote := r.Remote(site.ID); isRemote {
		hostnames = remote.Hostnames
	}
	mine := false
	for _, h := range hostnames {
		if HostName(h) == host {
			mine = true
			break
		}
	}
	if !mine {
		return Coded(host+" is not one of this site's domains. Add it to the site's domains in Runlight's settings.", "embed_host", 400, js.NewObject("host", host)), nil
	}
	ticket, expiresAt, err := rt.embedTicket(ctx, origin, token.ID)
	if err != nil {
		return nil, err
	}
	return jsonAnswer(js.NewObject("ticket", ticket, "site", site.ID, "expiresAt", expiresAt, "path", rt.base+"/embed?ticket="+ticket), 201), nil
}

// api answers /api and everything under it.
func (rt *Routes) api(c *call, path string, u *whatwg.URL) (*Response, error) {
	ctx, request := c.ctx, c.req
	r := rt.r
	scoped, err := rt.sessionScope(c)
	if err != nil {
		return nil, err
	}
	if scoped != nil && scoped.Site != "" {
		if err := r.Init(ctx); err != nil {
			return nil, err
		}
		site := scoped.Site
		if _, ok := r.Site(site); !ok {
			return Coded("Unknown site", "unknown_site", 404, nil), nil
		}
		asked, has := queryValue(u, "site")
		if has && asked != site {
			return Coded("Unknown site", "unknown_site", 404, nil), nil
		}
		if match := siteOnePath.FindStringSubmatch(path); match != nil {
			if id, ok := decodeURIComponent(match[1]); !ok || id != site {
				return Coded("Unknown site", "unknown_site", 404, nil), nil
			}
		}
		read := request.Method == "GET" && readPath(path)
		assistant := (path == "/api/assistant" && request.Method == "GET") || (path == "/api/assistant/chat" && request.Method == "POST")
		manage := scoped.Role == "member" && ManagePath(request.Method, path)
		// An app signed in as the account asks who it is, and signs itself out, which says nothing of other sites.
		own := path == "/api/token" && (request.Method == "GET" || request.Method == "DELETE")
		if !read && !assistant && !manage && !own {
			return Coded("Your account only has access to its assigned site", "site_access", 403, nil), nil
		}
		if path == "/api/assistant/chat" {
			body, err := request.JSON()
			if err != nil || js.Obj(body).Value("site") != site {
				return Coded("Unknown site", "unknown_site", 404, nil), nil
			}
		}
		if siteOnePath.MatchString(path) && isJSON(request) {
			// Where a site lives stays with whoever runs the install: an account kept to the site may rename it, as
			// a hub may, never move it.
			if body, err := request.JSON(); err == nil {
				if object, isObject := body.(*js.Object); isObject {
					if _, has := object.Get("hostnames"); has {
						return Coded("Your account cannot change a site's domains", "site_domains", 403, nil), nil
					}
				}
			}
		}
		u = u.Clone()
		q := u.SearchParams()
		q.Set("site", site)
		u.SetSearchParams(q)
	}
	// An embedded dashboard reads what a share link shows and nothing else, whoever else the request comes from.
	if _, has := request.Header.Lookup(embedHeader); has && !(request.Method == "GET" && sharedPath(path)) {
		return Coded("Not available on a shared dashboard", "share_not_available", 403, nil), nil
	}
	// A write must be JSON, which a form on another page cannot send, even the writes that carry no body.
	// That holds without a cookie too, since a browser also sends Basic credentials or comes from an
	// allowed address on its own. A bearer token is never sent by the browser on its own, so it needs no check.
	if !methodIn(request.Method, "GET", "HEAD", "OPTIONS", "DELETE") && bearer(request) == "" && !isJSON(request) {
		return Coded("Send JSON", "send_json", 415, nil), nil
	}
	if path == "/api" && request.Method == "GET" {
		body := js.NewObject("name", "runlight", "version", Version, "api", APIVersion)
		for _, pair := range implementation {
			body.Set(pair[0], pair[1])
		}
		return jsonAnswer(body, 200), nil
	}

	// A hub asks what its token may do before offering to change anything, and an app who it is signed in as.
	if path == "/api/token" && (request.Method == "GET" || request.Method == "DELETE") {
		token, err := rt.apiToken(c)
		if err != nil {
			return nil, err
		}
		if token != nil && request.Method == "GET" {
			return jsonAnswer(js.NewObject("scope", token.Scope, "site", token.Site), 200), nil
		}
		if token == nil {
			if token, err = rt.appToken(c); err != nil {
				return nil, err
			}
		}
		if token == nil {
			return denied(canNo), nil
		}
		if request.Method == "GET" {
			// Where there are accounts, the person it acts as; where there are none, the owner.
			if rt.web == nil {
				return jsonAnswer(js.NewObject("scope", "account", "site", "", "role", "owner"), 200), nil
			}
			user, err := rt.web.SignedIn(ctx, request)
			if err != nil {
				return nil, err
			}
			if user == nil {
				return denied(canNo), nil
			}
			return jsonAnswer(js.NewObject("scope", "account", "site", user.Site, "role", firstNonEmpty(user.Role, "owner"), "email", user.Email), 200), nil
		}
		// A token can delete itself, which a hub does when it disconnects a site or gets a new token, and an
		// app does when someone signs out of it.
		if _, err := r.Store.DeleteToken(ctx, token.ID); err != nil {
			return nil, err
		}
		return ok(), nil
	}

	// Connecting another Runlight through its consent page, so nobody copies a token.
	if path == "/api/sites/connect" && request.Method == "POST" {
		if access := rt.canRead(c); access != canFull {
			return denied(access), nil
		}
		if err := r.Init(ctx); err != nil {
			return nil, err
		}
		if !r.ManagedSites {
			return Coded("Sites are set in code", "sites_in_code", 400, nil), nil
		}
		body, refused := readJSON(request)
		if refused != nil {
			return refused, nil
		}
		site, _ := body.Value("site").(string)
		authorize, err := StartConnect(ctx, r, body.Value("url"), u.Origin()+rt.base+"/api/sites/connect/done", site)
		if err != nil {
			var ce *ConnectError
			if errors.As(err, &ce) {
				code := "connect_" + ce.Code
				if ce.Code == "unreachable" {
					code = "unreachable"
				}
				return Coded(ce.Message, code, 400, ce.Params), nil
			}
			if isRangeError(err) {
				return refusedAnswer(err, "connect_failed", 400), nil
			}
			return nil, err
		}
		return jsonAnswer(js.NewObject("authorize", authorize), 200), nil
	}
	if path == "/api/sites/connect/done" && request.Method == "GET" {
		home := firstNonEmpty(rt.base, "/")
		if rt.canRead(c) != canFull {
			return web.NewResponse(303, nil, "location", home, "cache-control", "no-store"), nil
		}
		if err := r.Init(ctx); err != nil {
			return nil, err
		}
		var to string
		id, err := FinishConnect(ctx, r, u.SearchParams())
		if err != nil {
			if !isRangeError(err) {
				return nil, err
			}
			// A code, never the message: the dashboard shows its own words for it, so a link cannot put text there.
			code := "failed"
			var ce *ConnectError
			if errors.As(err, &ce) {
				code = ce.Code
			}
			to = home + "?connect_error=" + code
		} else {
			// The site's settings open with a word that the connection worked, which a reconnection otherwise lacks.
			to = home + "?site=" + encodeURIComponent(id) + "&settings=general&connected=1"
		}
		return web.NewResponse(303, nil, "location", to, "cache-control", "no-store"), nil
	}

	// A ticket for one load of the dashboard inside a CMS's admin pages. The plugin's server asks with its embed
	// token on each page view and names the admin's origin, which must be one of the site's domains and alone
	// may frame the page the ticket opens.
	if path == "/api/embed" && request.Method == "POST" {
		return rt.embedAPI(c)
	}

	var token *TokenRow
	if strings.HasPrefix(bearer(request), tokenPrefix) {
		var err error
		if token, err = rt.apiToken(c); err != nil {
			return nil, err
		}
	}
	// An embed token gets tickets and reads nothing itself.
	if token != nil && token.Scope == "embed" {
		return Coded("This key only opens the dashboard inside a CMS", "token_embed_only", 403, nil), nil
	}
	if token != nil && token.Scope == "manage" && ManagePath(request.Method, path) {
		asked, has := queryValue(u, "site")
		siteMatch := siteOnePath.FindStringSubmatch(path)
		if token.Site == "" {
			// A token for every site changes one site at a time, and only the sites that live here.
			target := asked
			if siteMatch != nil {
				target, _ = decodeURIComponent(siteMatch[1])
			}
			if target != "" {
				_, known := r.Site(target)
				if _, remote := r.Remote(target); !known || remote {
					return Coded("Unknown site", "unknown_site", 404, nil), nil
				}
			}
		} else {
			if has && asked != "" && asked != token.Site {
				return Coded("Unknown site", "unknown_site", 404, nil), nil
			}
			if siteMatch != nil {
				if id, ok := decodeURIComponent(siteMatch[1]); !ok || id != token.Site {
					return Coded("Unknown site", "unknown_site", 404, nil), nil
				}
			}
		}
		if siteMatch != nil && isJSON(request) {
			// Where a site lives stays with its owner: a hub may rename it, never move it.
			if body, err := request.JSON(); err == nil {
				if o, isObj := body.(*js.Object); isObj && o.Has("hostnames") {
					if _, undefined := o.Value("hostnames").(js.Undefined); !undefined {
						return Coded("A connected hub cannot change a site's domains", "hub_domains", 403, nil), nil
					}
				}
			}
		}
		if token.Site != "" {
			u = u.Clone()
			q := u.SearchParams()
			q.Set("site", token.Site)
			u.SetSearchParams(q)
		}
		c.managed = token
	}
	// A token this install made that tries a change it may not make is known, just not allowed, as for a viewer.
	if token != nil && c.managed == nil && !methodIn(request.Method, "GET", "HEAD", "OPTIONS") {
		if token.Scope == "manage" {
			return Coded("A manage token changes only its own site's settings", "token_manage_only", 403, nil), nil
		}
		return Coded("API tokens can only read", "token_read_only", 403, nil), nil
	}

	// A page another site served to an AI agent, reported by a CMS plugin.
	if path == "/api/observe" && request.Method == "POST" {
		return rt.observeAPI(c)
	}

	// GET too: Vercel Cron calls with GET and the cron secret as a bearer token.
	if path == "/api/check" && (request.Method == "POST" || request.Method == "GET") {
		given := bearer(request)
		allowed := (rt.cronSecret != "" && given != "" && constantTimeEqual(given, rt.cronSecret)) || rt.canRead(c) == canFull
		if !allowed {
			return Coded("Unauthorized", "unauthorized", 401, nil), nil
		}
		result, err := r.Check(ctx)
		if err != nil {
			return nil, err
		}
		return jsonAnswer(result, 200), nil
	}

	// A site counted by another install is read there. Its settings change there too, through this server
	// when the install gave a manage token, and only by an owner here.
	asked, _ := queryValue(u, "site")
	var connected *Remote
	if asked != "" {
		if remote, ok := r.Remote(asked); ok {
			connected = &remote
		}
	}
	if connected != nil && connected.Scope == "manage" && ManagePath(request.Method, path) && !(request.Method == "GET" && sharedPath(path)) {
		if access := rt.canRead(c); access != canFull {
			return denied(access), nil
		}
		if request.Method != "GET" {
			r.ForgetRemoteInfo(asked)
		}
		return passThrough(ctx, r, *connected, path, u, request), nil
	}
	if connected != nil && !(request.Method == "GET" && (readPath(path) || path == "/api/links")) {
		return Coded("This site is counted by its own Runlight. Connect it again from its settings to change it from here.", "site_remote", 400, nil), nil
	}

	// Visit history from Umami: list the account's websites, then import one a step at a time.
	if (path == "/api/import/umami/websites" || path == "/api/import/umami/visits") && request.Method == "POST" {
		if access := rt.canRead(c); access != canFull {
			return denied(access), nil
		}
		body, refused := readJSON(request)
		if refused != nil {
			return refused, nil
		}
		credentials := map[string]string{}
		if cred, ok := body.Value("credentials").(*js.Object); ok {
			cred.Each(func(k string, v any) { credentials[k] = js.String(v) })
		}
		answer, err := func() (*Response, error) {
			if path == "/api/import/umami/websites" {
				websites, err := UmamiWebsites(ctx, r, credentials)
				if err != nil {
					return nil, err
				}
				return jsonAnswer(js.NewObject("websites", websites), 200), nil
			}
			if err := r.Init(ctx); err != nil {
				return nil, err
			}
			site, refused := rt.querySite(u)
			if refused != nil {
				return refused, nil
			}
			var cursor *string
			if s, ok := body.Value("cursor").(string); ok {
				cursor = &s
			}
			step, err := ImportUmamiVisits(ctx, r, site.ID, credentials, undefinedIfMissing(body, "website", body.Value("website")), cursor)
			if err != nil {
				return nil, err
			}
			return jsonAnswer(step, 200), nil
		}()
		if err != nil && isImportError(err) {
			return refusedAnswer(err, "import_failed", 400), nil
		}
		return answer, err
	}

	// Visit history from a CSV file, a batch at a time.
	if path == "/api/import/csv/visits" && request.Method == "POST" {
		if access := rt.canRead(c); access != canFull {
			return denied(access), nil
		}
		body, refused := readJSON(request)
		if refused != nil {
			return refused, nil
		}
		if err := r.Init(ctx); err != nil {
			return nil, err
		}
		site, refusedSite := rt.querySite(u)
		if refusedSite != nil {
			return refusedSite, nil
		}
		result, err := ImportCsvVisits(ctx, r, site.ID, undefinedIfMissing(body, "rows", body.Value("rows")), body.Value("secret"))
		if err != nil {
			if isImportError(err) {
				return refusedAnswer(err, "import_failed", 400), nil
			}
			return nil, err
		}
		return jsonAnswer(result, 200), nil
	}

	// Daily totals from another service: started, sent a few days at a time, reviewed, then kept or thrown
	// away. A kept import can be taken back. Every store here keeps daily totals.
	if m := totalsPath.FindStringSubmatch(path); m != nil {
		return rt.importsAPI(c, m[1], m[2], u)
	}

	// Each site's agents key, for CMS plugins reporting AI agent fetches: made on first ask, replaced on request.
	if (path == "/api/observe-key" && request.Method == "GET") || (path == "/api/observe-key/new" && request.Method == "POST") {
		if access := rt.canRead(c); access != canFull {
			return denied(access), nil
		}
		if err := r.Init(ctx); err != nil {
			return nil, err
		}
		site, refused := rt.querySite(u)
		if refused != nil {
			return refused, nil
		}
		key, err := agentsKey(ctx, r, site.ID, strings.HasSuffix(path, "/new"))
		if err != nil {
			return nil, err
		}
		return jsonAnswer(js.NewObject("key", key), 200), nil
	}

	// Making, changing, and deleting funnels; reading them is with the other reports.
	if (path == "/api/funnels" && request.Method == "POST") || (funnelPath.MatchString(path) && (request.Method == "PATCH" || request.Method == "DELETE")) {
		return rt.funnelWrites(c, path, u)
	}

	if strings.HasPrefix(path, "/api/assistant") {
		if answer, err := rt.assistantAPI(c, path, u); answer != nil || err != nil {
			return answer, err
		}
	}

	// Only people at the dashboard manage tokens, a member only their own: an API token cannot make or revoke one.
	if path == "/api/tokens" || strings.HasPrefix(path, "/api/tokens/") {
		if access := rt.canRead(c); access != canFull {
			return denied(access), nil
		}
		return rt.tokensAPI(c, path)
	}

	if connected != nil && path == "/api/links" {
		access, err := rt.reader(c)
		if err != nil {
			return nil, err
		}
		if access.refused() {
			return deniedReader(access), nil
		}
		// A token limited to one site reads only that site's links, here as everywhere else.
		if !access.full && access.token.Site != "" && access.token.Site != asked {
			return Coded("Unknown site", "unknown_site", 404, nil), nil
		}
		return passThrough(ctx, r, *connected, path, u, nil), nil
	}

	// An API token, or someone signed in to read, may list links and see each one's clicks, but not change them.
	if request.Method == "GET" && (path == "/api/links" || linkGetPath.MatchString(path)) {
		access, err := rt.reader(c)
		if err != nil {
			return nil, err
		}
		if access.refused() {
			return deniedReader(access), nil
		}
		if !access.full {
			if err := r.Init(ctx); err != nil {
				return nil, err
			}
			id, has := queryValue(u, "site")
			if !has {
				id = access.token.Site
			}
			site, found := r.Site(id)
			if !found || (access.token.Site != "" && site.ID != access.token.Site) {
				return Coded("Unknown site", "unknown_site", 404, nil), nil
			}
			scoped := u.Clone()
			q := scoped.SearchParams()
			q.Set("site", site.ID)
			scoped.SetSearchParams(q)
			return rt.linksAPI(c, path, scoped)
		}
	}

	if path == "/api/links" || strings.HasPrefix(path, "/api/links/") || path == "/api/link-domains" || strings.HasPrefix(path, "/api/link-domains/") {
		if access := rt.canRead(c); access != canFull {
			return denied(access), nil
		}
		return rt.linksAPI(c, path, u)
	}

	if path == "/api/mail" || path == "/api/mail/test" || path == "/api/reports" || strings.HasPrefix(path, "/api/reports/") {
		if access := rt.canRead(c); access != canFull {
			return denied(access), nil
		}
		return rt.mailAPI(c, path, u)
	}

	// A ticket for the element picker, naming the dashboard it may send its choice to. A hub asks the install
	// that serves the site's script, with its own origin, since that install signs what the script will trust.
	if path == "/api/pick" && request.Method == "POST" {
		if access := rt.canRead(c); access != canFull {
			return denied(access), nil
		}
		if err := r.Init(ctx); err != nil {
			return nil, err
		}
		site, refused := rt.querySite(u)
		if refused != nil {
			return refused, nil
		}
		body, refusedBody := readJSON(request)
		if refusedBody != nil {
			return refusedBody, nil
		}
		origin := field(body, "origin")
		if !originPattern.MatchString(origin) {
			return Coded("Send the dashboard's origin, such as https://stats.example.com", "pick_origin", 400, nil), nil
		}
		// Where the picker sends its choice: the relay page on the same origin, and the nonce the dashboard tab
		// listens for. An older dashboard sends neither and gets a ticket for the tab that opened the site.
		var back *pickBack
		_, hasReturn := body.Get("return")
		_, hasNonce := body.Get("nonce")
		if hasReturn || hasNonce {
			address, nonce := field(body, "return"), field(body, "nonce")
			if len(hexText(address)) > 2048 || !pickReturnPattern.MatchString(address) || !strings.HasPrefix(address, origin+"/") || !pickNoncePattern.MatchString(nonce) {
				return Coded("Send the dashboard's address with /pick-return on the end, on its origin, and a nonce of 32 hex digits", "pick_return", 400, nil), nil
			}
			back = &pickBack{address, nonce}
		}
		// A hub's ticket only ever sends to the hub it connected from, never to an origin it names now.
		if c.managed != nil {
			saved, has, err := r.Store.Setting(ctx, "token-origin:"+c.managed.ID)
			if err != nil {
				return nil, err
			}
			if !has || saved != origin {
				return Coded("This hub's address is not the one it connected from. Connect the site again from here.", "pick_hub", 403, nil), nil
			}
		}
		// An account kept to one site gets a ticket only for this dashboard: the configured address, or without
		// one the address its request came to.
		if c.managed == nil && rt.siteKept(c) && origin != firstNonEmpty(rt.origin, u.Origin()) {
			return Coded("Your account can only pick from this dashboard's own address", "pick_own", 403, nil), nil
		}
		ticket, err := rt.pickTicket(ctx, origin, site.ID, back)
		if err != nil {
			return nil, err
		}
		return jsonAnswer(js.NewObject("ticket", ticket), 200), nil
	}

	if (path == "/api/goals" && request.Method == "POST") || (goalAnyPath.MatchString(path) && (request.Method == "PATCH" || request.Method == "DELETE")) {
		if access := rt.canRead(c); access != canFull {
			return denied(access), nil
		}
		return rt.goalWrites(c, path, u)
	}

	if path == "/api/shares" || strings.HasPrefix(path, "/api/shares/") {
		if access := rt.canRead(c); access != canFull {
			return denied(access), nil
		}
		return rt.sharesAPI(c, path, u)
	}

	// Adding and deleting sites, when they are managed in the dashboard.
	if path == "/api/sites" && request.Method == "POST" {
		if access := rt.canRead(c); access != canFull {
			return denied(access), nil
		}
		body, refused := readJSON(request)
		if refused != nil {
			return refused, nil
		}
		site, err := r.AddSite(ctx, body)
		if err != nil {
			if isRangeError(err) {
				return refusedAnswer(err, "site_invalid", 400), nil
			}
			return nil, err
		}
		return jsonAnswer(js.NewObject("site", site), 201), nil
	}

	if m := siteOnePath.FindStringSubmatch(path); m != nil && (request.Method == "DELETE" || request.Method == "PATCH") {
		return rt.siteWrites(c, m[1], u)
	}

	if request.Method != "GET" {
		return Coded("Method not allowed", "method_not_allowed", 405, nil), nil
	}
	return rt.reads(c, path, u)
}

func (rt *Routes) observeAPI(c *call) (*Response, error) {
	ctx, request, r := c.ctx, c.req, rt.r
	given := bearer(request)
	// The install-wide key and the owner's access can report for any site.
	anySite := (rt.observeKey != "" && given != "" && constantTimeEqual(given, rt.observeKey)) || rt.canRead(c) == canFull
	if !anySite && given == "" {
		return Coded("Unauthorized", "unauthorized", 401, nil), nil
	}
	// A site's own key is found before the body is read, so a stranger costs one lookup at most.
	keySite := ""
	if !anySite {
		if !strings.HasPrefix(given, "rlo_") {
			return Coded("Unauthorized", "unauthorized", 401, nil), nil
		}
		if err := r.Init(ctx); err != nil {
			return nil, err
		}
		settings, err := r.Store.SettingsStartingWith(ctx, "observe-key:")
		if err != nil {
			return nil, err
		}
		for _, s := range settings {
			id := strings.TrimPrefix(s.Key, "observe-key:")
			opened, ok := r.openAgentsKey(s.Value)
			if _, known := r.Site(id); id != "" && known && ok && constantTimeEqual(given, opened) {
				keySite = id
			}
		}
		if keySite == "" {
			return Coded("Unauthorized", "unauthorized", 401, nil), nil
		}
	}
	body, refused := readJSON(request)
	if refused != nil {
		return refused, nil
	}
	// One fetch as { url, userAgent, at? }, or up to 500 as { fetches: [...] } from a log reader.
	batch, isBatch := body.Value("fetches").([]any)
	list := batch
	if !isBatch {
		list = []any{body}
	}
	if len(list) > 500 {
		return Coded("Send at most 500 fetches at a time", "observe_many", 413, nil), nil
	}
	// One fetch as { url, userAgent, at?, ip? }, or up to 500 as { fetches: [...] } from a log reader. ip is
	// the address the agent's request came from, checked against its company's list and then dropped.
	type observed struct {
		page      *whatwg.URL
		userAgent string
		at        *float64
		ip        string
	}
	pages := []observed{}
	for _, item := range list {
		if item == nil {
			// item?.url on null is undefined, and String(undefined ?? "") is no URL.
			return Coded("Send the page's url", "observe_url", 400, nil), nil
		}
		o, _ := item.(*js.Object)
		raw := field(o, "url")
		page, err := whatwg.Parse(raw)
		if err != nil || (page.Protocol != "https:" && page.Protocol != "http:") {
			return Coded("Send the page's url", "observe_url", 400, nil), nil
		}
		var at *float64
		switch v := o.Value("at").(type) {
		case float64:
			at = &v
		case string:
			if t, ok := dateParse(v); ok {
				at = &t
			}
		}
		if at != nil && (math.IsNaN(*at) || math.IsInf(*at, 0)) {
			at = nil
		}
		ip := ""
		if o != nil {
			if v, ok := o.Value("ip").(string); ok {
				ip = head16(v, 100)
			}
		}
		pages = append(pages, observed{page, head16(field(o, "userAgent"), 500), at, ip})
	}
	if err := r.Init(ctx); err != nil {
		return nil, err
	}
	keep := pages
	if !anySite {
		// A site's own key reports only pages on that site's domains. Pages elsewhere in a batch (another
		// host in the same log, say) are skipped, not a reason to refuse the rest.
		keep = []observed{}
		for _, p := range pages {
			if site, ok := r.SiteFor(p.page.Hostname, ""); ok && site.ID == keySite {
				keep = append(keep, p)
			}
		}
		// A single report for another site's page is a misconfigured plugin, which should hear about it.
		if !isBatch && len(keep) == 0 {
			return Coded("Unauthorized", "unauthorized", 401, nil), nil
		}
	}
	recorded := 0
	for _, p := range keep {
		req := web.NewRequest("GET", p.page.Href(), nil, nil)
		// A fetch reported without its address cannot be checked; it is never checked against the reporter's own.
		if r.ObserveReportAs(ctx, req, p.at, p.ip, p.userAgent) {
			recorded++
		}
	}
	// A single report, as the CMS plugins send, needs no answer; a batch learns what was kept.
	if !isBatch {
		return web.NewResponse(204, nil), nil
	}
	return jsonAnswer(js.NewObject("recorded", recorded, "skipped", len(pages)-recorded), 200), nil
}

// importsAPI answers /api/imports and one import's own paths: id and action are "" when the path has none.
func (rt *Routes) importsAPI(c *call, id, action string, u *whatwg.URL) (*Response, error) {
	ctx, request, r := c.ctx, c.req, rt.r
	allowed := []string{"GET", "DELETE"}
	if id == "" {
		allowed = []string{"GET", "POST"}
	} else if action != "" {
		allowed = []string{"POST"}
	}
	if !methodIn(request.Method, allowed...) {
		return Coded("Method not allowed", "method_not_allowed", 405, nil), nil
	}
	if access := rt.canRead(c); access != canFull {
		return denied(access), nil
	}
	if err := r.Init(ctx); err != nil {
		return nil, err
	}
	site, refused := rt.querySite(u)
	if refused != nil {
		return refused, nil
	}
	answer, err := func() (*Response, error) {
		if id == "" {
			if request.Method == "GET" {
				rows, err := r.Store.Imports(ctx, site.ID)
				if err != nil {
					return nil, err
				}
				list := make([]ImportSummary, len(rows))
				for i, row := range rows {
					if list[i], err = ImportSummaryOf(ctx, r, row); err != nil {
						return nil, err
					}
				}
				return jsonAnswer(js.NewObject("imports", list), 200), nil
			}
			body, refused := readJSON(request)
			if refused != nil {
				return refused, nil
			}
			row, err := StartImport(ctx, r, site.ID, body.Value("source"))
			if err != nil {
				return nil, err
			}
			summary, err := ImportSummaryOf(ctx, r, row)
			if err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("import", summary), 201), nil
		}
		row, err := r.Store.ImportByID(ctx, site.ID, id)
		if err != nil {
			return nil, err
		}
		if row == nil {
			return Coded("Unknown import", "unknown_import", 404, nil), nil
		}
		switch {
		case action == "rows":
			body, refused := readJSON(request)
			if refused != nil {
				return refused, nil
			}
			added, err := AddImportRows(ctx, r, site.ID, *row, body.Value("rows"))
			if err != nil {
				return nil, err
			}
			return jsonAnswer(added, 200), nil
		case action == "keep":
			if row.State == "review" {
				if err := r.Store.KeepImport(ctx, site.ID, row.ID, r.now()); err != nil {
					return nil, err
				}
				if row, err = r.Store.ImportByID(ctx, site.ID, id); err != nil || row == nil {
					return nil, err
				}
			}
			summary, err := ImportSummaryOf(ctx, r, *row)
			if err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("import", summary), 200), nil
		case request.Method == "DELETE":
			if err := r.Store.DeleteImport(ctx, site.ID, row.ID); err != nil {
				return nil, err
			}
			return ok(), nil
		}
		totals, err := r.Store.ImportTotals(ctx, site.ID, row.ID)
		if err != nil {
			return nil, err
		}
		return jsonAnswer(js.NewObject("import", summaryOf(*row, totals), "months", totals.Months), 200), nil
	}()
	var refusal *ImportRowsError
	if errors.As(err, &refusal) {
		status := 400
		if refusal.Code == "import_kept" {
			status = 409
		}
		return Coded(refusal.Message, refusal.Code, status, refusal.Params), nil
	}
	return answer, err
}

func (rt *Routes) funnelWrites(c *call, path string, u *whatwg.URL) (*Response, error) {
	ctx, request, r := c.ctx, c.req, rt.r
	if access := rt.canRead(c); access != canFull {
		return denied(access), nil
	}
	if err := r.Init(ctx); err != nil {
		return nil, err
	}
	site, refused := rt.querySite(u)
	if refused != nil {
		return refused, nil
	}
	existing, err := r.Store.Funnels(ctx, site.ID)
	if err != nil {
		return nil, err
	}
	id := ""
	if path != "/api/funnels" {
		id = path[len("/api/funnels/"):]
		found := false
		for _, f := range existing {
			if f.ID == id {
				found = true
			}
		}
		if !found {
			return Coded("Unknown funnel", "unknown_funnel", 404, nil), nil
		}
	}
	if request.Method == "DELETE" {
		if err := r.Store.DeleteFunnel(ctx, id); err != nil {
			return nil, err
		}
		return ok(), nil
	}
	body, refusedBody := readJSON(request)
	if refusedBody != nil {
		return refusedBody, nil
	}
	funnel, err := FunnelFrom(body, site.ID, existing, r.now(), id)
	if err != nil {
		var fe *FunnelError
		if errors.As(err, &fe) {
			return refusedAnswer(err, "funnel_invalid", 400), nil
		}
		return nil, err
	}
	if err := r.Store.SaveFunnel(ctx, funnel); err != nil {
		return nil, err
	}
	status := 201
	if id != "" {
		status = 200
	}
	return jsonAnswer(js.NewObject("funnel", funnel), status), nil
}

func (rt *Routes) siteWrites(c *call, raw string, u *whatwg.URL) (*Response, error) {
	ctx, request, r := c.ctx, c.req, rt.r
	if access := rt.canRead(c); access != canFull {
		return denied(access), nil
	}
	// An id with broken escapes is one no site has.
	id, decoded := decodeURIComponent(raw)
	siteError := func(err error) (*Response, error) {
		if isRangeError(err) {
			if err.Error() == "Unknown site" {
				return Coded(err.Error(), "unknown_site", 404, nil), nil
			}
			return refusedAnswer(err, "site_invalid", 400), nil
		}
		return nil, err
	}
	if request.Method == "DELETE" {
		if !decoded {
			return Coded("Unknown site", "unknown_site", 404, nil), nil
		}
		user, err := rt.sessionScope(c)
		if err != nil {
			return nil, err
		}
		if rt.web != nil && user != nil {
			if refused, err := rt.web.ConfirmPassword(ctx, request); refused != nil || err != nil {
				return refused, err
			}
		}
		if err := r.DeleteSite(ctx, id); err != nil {
			return siteError(err)
		}
		// Those kept to the site go with it, so a site made later with the same id is not theirs.
		if rt.web != nil {
			if err := rt.web.Accounts.ForgetSite(ctx, id); err != nil {
				return nil, err
			}
		}
		return ok(), nil
	}
	// A form posted from another site cannot carry this content type without CORS.
	body, refused := readJSON(request)
	if refused != nil {
		return refused, nil
	}
	if err := r.Init(ctx); err != nil {
		return nil, err
	}
	// Every field is checked before any changes, since a shorter retention deletes visits at once.
	if v, has := body.Get("name"); has {
		if name := jsTrim(js.String(v)); name == "" || len16(name) > 80 {
			return Coded("A site name is 1 to 80 characters", "site_name", 400, nil), nil
		}
	}
	if v, has := body.Get("timezone"); has && !IsTimezone(js.String(v)) {
		return Coded(`Unknown timezone "`+js.String(v)+`"`, "unknown_timezone", 400, params("timezone", js.String(v))), nil
	}
	retention, hasRetention := body.Get("retentionMonths")
	if hasRetention && retention != nil {
		n := js.ToNumber(retention)
		allowed := false
		for _, m := range RetentionMonths {
			if float64(m) == n {
				allowed = true
			}
		}
		if !allowed {
			list := retentionList()
			return Coded("Keep visits for "+list+" months, or forever", "retention_bad", 400, params("months", list)), nil
		}
	}
	signals, hasSignals := body.Get("privacySignals")
	if _, isBool := signals.(bool); hasSignals && !isBool {
		return Coded("privacySignals is true or false", "privacy_signals_bad", 400, nil), nil
	}
	vitals, hasVitals := body.Get("vitals")
	if _, isBool := vitals.(bool); hasVitals && !isBool {
		return Coded("vitals is true or false", "vitals_bad", 400, nil), nil
	}
	if !decoded {
		return Coded("Unknown site", "unknown_site", 404, nil), nil
	}
	remote, isRemote := r.Remote(id)
	// How long a connected site keeps visits, and the timezone its days follow, are the install's settings:
	// this server passes them on, and changes its own row only once the install took them.
	forward := &js.Object{}
	if hasRetention {
		forward.Set("retentionMonths", retention)
	}
	if hasSignals {
		forward.Set("privacySignals", signals)
	}
	if hasVitals {
		forward.Set("vitals", vitals)
	}
	if v, has := body.Get("timezone"); has {
		if current, found := r.Site(id); !found || js.String(v) != current.Timezone {
			forward.Set("timezone", js.String(v))
		}
	}
	if isRemote && forward.Len() > 0 {
		if remote.Scope != "manage" {
			return Coded("Connect this site again to change it from here", "connect_again", 400, nil), nil
		}
		patch := web.NewRequest("PATCH", request.URL, web.NewHeaders("content-type", "application/json"), []byte(js.Stringify(forward)))
		answer := passThrough(ctx, r, remote, "/api/sites/"+encodeURIComponent(remote.Site), u.Clone(), patch)
		if !answer.OK() {
			return answer, nil
		}
		r.ForgetRemoteInfo(id)
	}
	// UpdateSite checks every field, hostnames too, before it changes anything.
	patch := SitePatch{}
	if !isRemote && hasRetention {
		patch.HasRetention = true
		if retention != nil {
			patch.Retention = ptr(js.ToNumber(retention))
		}
	}
	if !isRemote && hasSignals {
		patch.PrivacySignals = signals == true
	}
	if !isRemote && hasVitals {
		patch.Vitals = vitals == true
	}
	if v, has := body.Get("name"); has {
		patch.Name = js.String(v)
	}
	if v, has := body.Get("timezone"); has {
		patch.Timezone = js.String(v)
	}
	if v, has := body.Get("hostnames"); has && r.ManagedSites {
		if v == nil {
			v = js.Undefined{}
		}
		patch.Hostnames = v
		if _, undefined := v.(js.Undefined); undefined {
			patch.Hostnames = nil
		}
	}
	site, err := r.UpdateSite(ctx, id, patch)
	if err != nil {
		return siteError(err)
	}
	// A site that turned Core Web Vitals on or off gets the other tracker from now on.
	if hasVitals {
		rt.clearTrackers()
	}
	// A connected site answers as the list shows it, so the dashboard keeps its install and domains.
	if isRemote {
		view := js.ToValue(site).(*js.Object)
		view.Set("remote", remote.URL)
		view.Set("remoteSite", remote.Site)
		view.Set("manage", remote.Scope == "manage")
		view.Set("hostnames", remote.Hostnames)
		return jsonAnswer(js.NewObject("site", view), 200), nil
	}
	return jsonAnswer(js.NewObject("site", site), 200), nil
}

// reads answers the GET reports, for the owner, a token, a reader, or a share.
func (rt *Routes) reads(c *call, path string, u *whatwg.URL) (*Response, error) {
	ctx, request, r := c.ctx, c.req, rt.r
	if err := r.Init(ctx); err != nil {
		return nil, err
	}
	// A shared dashboard sees exactly what its visitors see, even for someone signed in.
	var shared *ShareRow
	// The one site a share or a site's API token may read; "" for every site.
	scoped, err := rt.sessionScope(c)
	if err != nil {
		return nil, err
	}
	only := ""
	if scoped != nil {
		only = scoped.Site
	}
	if shareIDValue, has := request.Header.Lookup(shareHeader); has {
		if shareID.MatchString(shareIDValue) {
			var err error
			if shared, err = r.Store.ShareByID(ctx, shareIDValue); err != nil {
				return nil, err
			}
		}
		if shared == nil {
			return Coded("This share link no longer works", "share_gone", 404, nil), nil
		}
		if !sharedPath(path) {
			return Coded("Not available on a shared dashboard", "share_not_available", 403, nil), nil
		}
		only = shared.Site
	} else if session, has := request.Header.Lookup(embedHeader); has {
		token, err := rt.embedReader(ctx, session)
		if err != nil {
			return nil, err
		}
		if token == nil {
			return Coded("This dashboard has expired. Reload the page to open it again.", "embed_expired", 401, nil), nil
		}
		// An embedded dashboard sees what a share link of its token's site shows.
		shared = &ShareRow{Site: token.Site}
		only = token.Site
	} else {
		access, err := rt.reader(c)
		if err != nil {
			return nil, err
		}
		if access.refused() {
			return deniedReader(access), nil
		}
		if !access.full {
			if !readPath(path) {
				return Coded("API tokens can only read", "token_read_only", 403, nil), nil
			}
			if scoped == nil || scoped.Site == "" {
				only = access.token.Site
			}
		}
	}

	if path == "/api/sites" {
		sites := []any{}
		for _, site := range r.Sites() {
			if only != "" && site.ID != only {
				continue
			}
			view := js.ToValue(site).(*js.Object)
			remote, isRemote := r.Remote(site.ID)
			// A connected install's address, so the dashboard can say where the site is counted. Its domains
			// as the install reported them, for the goal picker; tracker hits never match them here.
			if isRemote && shared == nil {
				view.Set("remote", remote.URL)
				view.Set("remoteSite", remote.Site)
				view.Set("manage", remote.Scope == "manage")
				view.Set("hostnames", remote.Hostnames)
			}
			// Hostnames say where the site lives; a share shows only its name.
			if shared != nil {
				view.Set("hostnames", []string{})
			}
			if isRemote {
				view.Set("lastSeen", r.RemoteLastSeen(ctx, site.ID))
			} else {
				last, err := r.Store.LastSeen(ctx, site.ID)
				if err != nil {
					return nil, err
				}
				view.Set("lastSeen", last)
			}
			// Left out for a connected install that cannot be reached, so nobody reads "forever" by mistake.
			if shared == nil {
				if isRemote {
					if info := r.RemoteInfo(ctx, site.ID); info != nil && info.RetentionMonthsKnown {
						view.Set("retentionMonths", info.RetentionMonths)
					}
				} else {
					months, err := r.Retention(ctx, site.ID)
					if err != nil {
						return nil, err
					}
					view.Set("retentionMonths", months)
				}
			}
			// Whether hits asking not to be tracked are dropped; left out like retention when a connected install does not say.
			if shared == nil {
				if isRemote {
					if info := r.RemoteInfo(ctx, site.ID); info != nil && info.PrivacySignals != nil {
						view.Set("privacySignals", *info.PrivacySignals)
					}
				} else {
					on, err := r.PrivacySignals(ctx, site.ID)
					if err != nil {
						return nil, err
					}
					view.Set("privacySignals", on)
				}
			}
			// Whether the site measures Core Web Vitals. A share sees it too, so its dashboard shows the box or not.
			if isRemote {
				if info := r.RemoteInfo(ctx, site.ID); info != nil && info.Vitals != nil {
					view.Set("vitals", *info.Vitals)
				}
			} else {
				on, err := r.Vitals(ctx, site.ID)
				if err != nil {
					return nil, err
				}
				view.Set("vitals", on)
			}
			// Whether a connected install still takes this server's token, so the dashboard offers to connect
			// it again only when it no longer does.
			if isRemote && shared == nil {
				if info := r.RemoteInfo(ctx, site.ID); info != nil {
					view.Set("connection", info.Connection)
				}
			}
			sites = append(sites, view)
		}
		// A share never learns how the install is run.
		if shared != nil {
			return jsonAnswer(js.NewObject("sites", sites), 200), nil
		}
		// How large the tracker is gzipped, plain and with Core Web Vitals, for the setting that says what turning them on costs.
		tracker := js.NewObject("bytes", assets.Build.TrackerBytes, "vitalsBytes", assets.Build.TrackerVitalsBytes)
		return jsonAnswer(js.NewObject("sites", sites, "managed", (scoped == nil || scoped.Site == "") && r.ManagedSites, "tracker", tracker), 200), nil
	}

	var site SiteRow
	var found bool
	switch {
	case shared != nil:
		site, found = r.Site(shared.Site)
	case only != "":
		id, has := queryValue(u, "site")
		if !has {
			id = only
		}
		site, found = r.Site(id)
	default:
		var refused *Response
		site, refused = rt.querySite(u)
		if refused != nil {
			return refused, nil
		}
		found = true
	}
	if !found || (only != "" && site.ID != only) {
		return Coded("Unknown site", "unknown_site", 404, nil), nil
	}
	// A share link or an embedded dashboard sees how many are here now and what they read, but not the feed of
	// each visit, with its time and city, since anyone with the link could watch one person's way through the site.
	if remote, isRemote := r.Remote(site.ID); isRemote {
		answer := passThrough(ctx, r, remote, path, u, request)
		if path != "/api/realtime" || shared == nil || answer.Status < 200 || answer.Status > 299 {
			return answer, nil
		}
		parsed, _ := js.Parse(string(answer.Body))
		live := js.Obj(parsed)
		if live == nil {
			host := whatwg.MustParse(remote.URL).Host()
			return Coded("Could not reach "+host, "unreachable", 502, params("host", host)), nil
		}
		live.Set("recent", []any{})
		// Cities go too, which with few visitors can say as much as the feed would.
		live.Delete("cities")
		return jsonAnswer(live, 200), nil
	}

	if path == "/api/icon" {
		// Only a site's own domain, never the request's Host header, which a caller can write.
		var icon *SiteIcon
		if len(site.Hostnames) > 0 {
			icon = FetchIcon(ctx, r.fetcher, "https://"+site.Hostnames[0], r.now())
		}
		if icon == nil {
			return Coded("No icon", "icon_none", 404, nil, "cache-control", "private, max-age=3600"), nil
		}
		return web.NewResponse(200, icon.Body, "content-type", icon.Type, "cache-control", "private, max-age=86400",
			// An SVG served from this origin must never run script.
			"content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox", "x-content-type-options", "nosniff"), nil
	}

	if path == "/api/realtime" {
		realtime, err := r.Store.Realtime(ctx, site.ID, r.now())
		if err != nil {
			return nil, err
		}
		// Cities only when asked for, as the dashboard asks: a hub older than this passes a share link's request
		// through and empties only the feed, so an answer it did not ask for must not carry them.
		if u.SearchParams().Value("cities") != "1" {
			realtime.Cities = nil
		}
		if shared != nil {
			realtime.Recent = []RecentRow{}
			// Cities go too, which with few visitors can say as much as the feed would.
			realtime.Cities = nil
		}
		return jsonAnswer(realtime, 200), nil
	}

	// Statistics that fit the data, for an app that never runs the scheduled check (at most hourly).
	r.freshenStatistics(ctx)
	read, refused, err := rt.readQuery(ctx, u, site)
	if err != nil || refused != nil {
		return refused, err
	}
	query, rng, compared := read.query, read.rng, read.compared
	ranged := rangeOut(rng, site.Timezone)
	var compareOut any = js.Undefined{}
	previousQuery := query
	if compared != nil {
		compareOut = js.NewObject("from", compared.FromDate, "to", compared.ToDate)
		previousQuery.From, previousQuery.To = compared.From, compared.To
	}

	switch path {
	case "/api/stats":
		// The range and its comparison side by side, which a database with a pool of connections runs at once.
		var stats, p Stats
		err := sideBySide(
			func() (err error) { stats, err = r.Store.Stats(ctx, query); return },
			whenCompared(compared, func() (err error) { p, err = r.Store.Stats(ctx, previousQuery); return }),
		)
		if err != nil {
			return nil, err
		}
		var previous any = js.Undefined{}
		if compared != nil {
			previous = p
		}
		return jsonAnswer(js.NewObject("site", site.ID, "range", ranged, "compare", compareOut, "stats", stats, "previous", previous), 200), nil

	case "/api/goals":
		if u.SearchParams().Value("definitions") == "1" {
			definitions, err := r.Store.Goals(ctx, site.ID)
			if err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("site", site.ID, "goals", definitions), 200), nil
		}
		goals, err := r.Store.Goals(ctx, site.ID)
		if err != nil {
			return nil, err
		}
		// Every goal in one pass for the range, and one more for the comparison, side by side.
		var visitors, previousVisitors int64
		var nowAll, beforeAll map[string]GoalTotals
		if err := sideBySide(
			func() (err error) { visitors, err = r.Store.Visitors(ctx, query); return },
			whenCompared(compared, func() (err error) { previousVisitors, err = r.Store.Visitors(ctx, previousQuery); return }),
			func() (err error) { nowAll, err = r.Store.GoalTotalsAll(ctx, query, goals); return },
			whenCompared(compared, func() (err error) { beforeAll, err = r.Store.GoalTotalsAll(ctx, previousQuery, goals); return }),
		); err != nil {
			return nil, err
		}
		rows := []any{}
		for _, goal := range goals {
			now := nowAll[goal.ID]
			row := js.ToValue(goal).(*js.Object)
			row.Set("conversions", now.Conversions)
			row.Set("visitors", now.Visitors)
			row.Set("revenue", now.Revenue)
			row.Set("rate", rate(now.Visitors, visitors))
			if before, has := beforeAll[goal.ID]; has {
				row.Set("previous", js.NewObject("conversions", before.Conversions, "visitors", before.Visitors, "revenue", before.Revenue, "rate", rate(before.Visitors, previousVisitors)))
			} else {
				row.Set("previous", js.Undefined{})
			}
			rows = append(rows, row)
		}
		return jsonAnswer(js.NewObject("site", site.ID, "range", ranged, "compare", compareOut, "visitors", visitors, "goals", rows), 200), nil

	case "/api/vitals":
		var before *Query
		if compared != nil {
			before = &previousQuery
		}
		report, err := vitalsReport(ctx, r.Store, query, Buckets(rng, site.Timezone), before)
		if err != nil {
			return nil, err
		}
		measuring, err := r.Vitals(ctx, site.ID)
		if err != nil {
			return nil, err
		}
		out := js.NewObject("site", site.ID, "range", ranged, "compare", compareOut, "measuring", measuring)
		for _, key := range report.Keys() {
			out.Set(key, report.Value(key))
		}
		return jsonAnswer(out, 200), nil

	case "/api/series":
		var points, p []SeriesPoint
		if err := sideBySide(
			func() (err error) {
				points, err = r.Store.Series(ctx, query.Site, query.Filters, Buckets(rng, site.Timezone))
				return
			},
			// Comparison points line up with the main ones by position.
			whenCompared(compared, func() (err error) {
				p, err = r.Store.Series(ctx, query.Site, query.Filters, Buckets(*compared, site.Timezone))
				return
			}),
		); err != nil {
			return nil, err
		}
		var previous any = js.Undefined{}
		if compared != nil {
			if len(p) > len(points) {
				p = p[:len(points)]
			}
			previous = p
		}
		return jsonAnswer(js.NewObject("site", site.ID, "range", ranged, "compare", compareOut, "points", points, "previous", previous), 200), nil

	case "/api/rhythm":
		return rt.rhythm(ctx, site, query, ranged)

	case "/api/journeys":
		q := u.SearchParams()
		through := throughStep.FindStringSubmatch(q.Value("through"))
		// Journeys reads the newest visits up to a cap; say when it was reached.
		rows, sampled, err := r.Store.JourneyPages(ctx, query, PagesPerVisit)
		if err != nil {
			return nil, err
		}
		steps := 5.0
		if v, has := q.Get("steps"); has {
			steps = js.Number(v)
		}
		// Pages as they are recorded, percent-encoded, as filters take them: /café is /caf%C3%A9.
		recorded := func(page string) string {
			if path, ok := RecordedPath(page); ok {
				return path
			}
			return page
		}
		options := JourneyOptions{Steps: steps}
		if start := q.Value("start"); start != "" {
			options.Start = recorded(start)
		}
		if end := q.Value("end"); end != "" {
			options.End = recorded(end)
		}
		if through != nil {
			options.Through = &JourneyThrough{Step: js.Number(through[1]), Value: recorded(through[2])}
		}
		answer := js.ToValue(Journeys(rows, options)).(*js.Object)
		out := js.NewObject("site", site.ID, "range", ranged)
		answer.Each(func(k string, v any) { out.Set(k, v) })
		if sampled {
			out.Set("sampled", JourneyVisits)
		}
		return jsonAnswer(out, 200), nil

	case "/api/funnels":
		if u.SearchParams().Value("definitions") == "1" {
			definitions, err := r.Store.Funnels(ctx, site.ID)
			if err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("site", site.ID, "funnels", definitions), 200), nil
		}
		funnels, err := r.Store.Funnels(ctx, site.ID)
		if err != nil {
			return nil, err
		}
		// One funnel at a time, so a page of funnels never takes every database connection at once.
		rows := []any{}
		for _, funnel := range funnels {
			counts, sampled, err := r.Store.FunnelCounts(ctx, query, funnel)
			if err != nil {
				return nil, err
			}
			row := js.ToValue(funnel).(*js.Object)
			steps := []any{}
			for i, step := range funnel.Steps {
				steps = append(steps, js.NewObject("kind", step.Kind, "match", step.Match, "visits", counts[i]))
			}
			row.Set("steps", steps)
			if sampled {
				row.Set("sampled", r.Store.FunnelCap())
			}
			rows = append(rows, row)
		}
		return jsonAnswer(js.NewObject("site", site.ID, "range", ranged, "funnels", rows), 200), nil

	case "/api/event-props":
		event, _ := queryValue(u, "event")
		if event == "" {
			return Coded("Name the event", "event_needed", 400, nil), nil
		}
		keys, err := r.Store.EventPropKeys(ctx, query, event)
		if err != nil {
			return nil, err
		}
		askedKey, hasKey := queryValue(u, "key")
		// A property name goes into a JSON path on SQLite, so quotes and backslashes are refused, and without
		// one asked for, the most used name that has none is shown.
		if hasKey && !propName64.MatchString(askedKey) {
			return Coded("Bad property name", "property_bad", 400, nil), nil
		}
		var key any
		if hasKey {
			key = askedKey
		} else {
			for _, k := range keys {
				if propName64.MatchString(k.Key) {
					key = k.Key
					break
				}
			}
		}
		limit := whole(u, "limit", 100, 1000)
		rows := []PropValue{}
		if k, isString := key.(string); isString && k != "" {
			if rows, err = r.Store.EventPropValues(ctx, query, event, k, limit); err != nil {
				return nil, err
			}
		}
		return jsonAnswer(js.NewObject("site", site.ID, "range", ranged, "event", event, "keys", keys, "key", key, "rows", rows), 200), nil

	case "/api/breakdown":
		dimension, _ := queryValue(u, "dimension")
		if !IsDimension(dimension) {
			return Coded(`Unknown dimension "`+dimension+`"`, "unknown_dimension", 400, params("dimension", dimension)), nil
		}
		limit := whole(u, "limit", 10, 1000)
		pageNumber := whole(u, "page", 1, 100_000)
		if format, _ := queryValue(u, "format"); dimension == "hostname" && format != "csv" {
			if suggestions, _ := queryValue(u, "suggestions"); suggestions == "1" {
				rows, err := r.Store.HostnameSuggestions(ctx, query, min(limit, 50))
				if err != nil {
					return nil, err
				}
				return jsonAnswer(js.NewObject("site", site.ID, "range", ranged, "dimension", dimension, "rows", rows), 200), nil
			}
		}
		rows, err := r.Store.Breakdown(ctx, query, dimension, limit, (pageNumber-1)*limit)
		if err != nil {
			return nil, err
		}
		if format, _ := queryValue(u, "format"); format == "csv" {
			return download(site.ID+"-"+dimension+"-"+rng.FromDate+"-"+rng.ToDate+".csv", []byte(rowsCsv(rows, site.Timezone, "", dimension)), "text/csv; charset=utf-8"), nil
		}
		return jsonAnswer(js.NewObject("site", site.ID, "range", ranged, "dimension", dimension, "rows", rows), 200), nil

	case "/api/export":
		return rt.export(ctx, site, query, rng, compared, previousQuery)
	}

	if goalPath.MatchString(path) {
		goal, err := r.Store.GoalByID(ctx, path[len("/api/goals/"):])
		if err != nil {
			return nil, err
		}
		if goal == nil || goal.Site != site.ID {
			return Coded("Unknown goal", "unknown_goal", 404, nil), nil
		}
		visitors, err := r.Store.Visitors(ctx, query)
		if err != nil {
			return nil, err
		}
		totals, err := r.Store.GoalTotals(ctx, query, *goal)
		if err != nil {
			return nil, err
		}
		series, err := r.Store.GoalSeries(ctx, query.Site, query.Filters, *goal, Buckets(rng, site.Timezone))
		if err != nil {
			return nil, err
		}
		out := js.NewObject("site", site.ID, "range", ranged, "goal", goal,
			"totals", js.NewObject("conversions", totals.Conversions, "visitors", totals.Visitors, "revenue", totals.Revenue, "rate", rate(totals.Visitors, visitors)),
			"series", series)
		for _, pair := range [][2]string{{"sources", "source"}, {"channels", "channel"}, {"pages", "path"}} {
			rows, err := r.Store.GoalBreakdown(ctx, query, *goal, pair[1], 10)
			if err != nil {
				return nil, err
			}
			out.Set(pair[0], rows)
		}
		return jsonAnswer(out, 200), nil
	}

	// A goal's newest conversions, and the way to one of them. Times go out to the hour they fell in, and a
	// path's steps as time since its first visit began, so a conversion is hard to match to a payment.
	if match := conversionsPath.FindStringSubmatch(path); match != nil {
		goal, err := r.Store.GoalByID(ctx, match[1])
		if err != nil {
			return nil, err
		}
		if goal == nil || goal.Site != site.ID {
			return Coded("Unknown goal", "unknown_goal", 404, nil), nil
		}
		hour := func(ts int64) int64 {
			_, h := LocalWeekdayHour(ts, site.Timezone)
			return StartOf(LocalDate(ts, site.Timezone), site.Timezone, h)
		}
		if session := match[2]; session == "" {
			rows, err := r.Store.GoalConversions(ctx, query, *goal, ConversionsListed)
			if err != nil {
				return nil, err
			}
			conversions := make([]any, len(rows))
			for i, c := range rows {
				conversions[i] = js.NewObject("session", c.Session, "path", c.Path, "value", c.Value, "source", c.Source, "channel", c.Channel,
					"country", c.Country, "device", c.Device, "hour", hour(c.Ts))
			}
			return jsonAnswer(js.NewObject("site", site.ID, "range", ranged, "limit", ConversionsListed, "conversions", conversions), 200), nil
		}
		visits, err := r.Store.ConversionPath(ctx, site.ID, match[2], *goal)
		if err != nil {
			return nil, err
		}
		if visits == nil {
			return Coded("No such conversion", "unknown_conversion", 404, nil), nil
		}
		start := visits[0].StartedAt
		last := visits[len(visits)-1]
		converted := last.StartedAt
		for _, step := range last.Steps {
			if step.Conversion {
				converted = step.Ts
			}
		}
		out := make([]any, len(visits))
		for i, v := range visits {
			steps := make([]any, len(v.Steps))
			for j, step := range v.Steps {
				written := js.NewObject("kind", step.Kind, "value", step.Value)
				if step.Conversion {
					written.Set("conversion", true)
					written.Set("amount", step.Amount)
				}
				written.Set("after", step.Ts-start)
				steps[j] = written
			}
			out[i] = js.NewObject("session", v.Session, "source", v.Source, "channel", v.Channel, "referrerHost", v.ReferrerHost,
				"utmCampaign", v.UtmCampaign, "country", v.Country, "device", v.Device, "browser", v.Browser,
				"skipped", v.Skipped, "skippedAt", v.SkippedAt, "after", v.StartedAt-start, "steps", steps)
		}
		// The local day the visitor id was made for: visits before it, or on another device, cannot be joined.
		return jsonAnswer(js.NewObject("site", site.ID, "goal", goal, "day", LocalDate(start, site.Timezone), "hour", hour(converted),
			"limit", PathVisits, "visits", out), 200), nil
	}
	return Coded("Not found", "not_found", 404, nil), nil
}

// whole is a whole number from a query, within 1 and max, or fallback for anything else: a fraction, a huge number, or text.
func whole(u *whatwg.URL, name string, fallback, max int) int {
	v, has := queryValue(u, name)
	if !has {
		return fallback
	}
	n := js.Number(v)
	if math.IsNaN(n) || math.IsInf(n, 0) || n != math.Trunc(n) || math.Abs(n) > 1<<53-1 || n < 1 {
		return fallback
	}
	return int(math.Min(n, float64(max)))
}

func rate(part, whole int64) float64 {
	if whole == 0 {
		return 0
	}
	return float64(part) / float64(whole)
}

func (rt *Routes) rhythm(ctx context.Context, site SiteRow, query Query, ranged *js.Object) (*Response, error) {
	// Visits per weekday and hour, plus each cell's details for its tooltip. Visitors are summed over the
	// hours folded into a cell, so someone who came on two Tuesdays at 2pm counts twice there.
	var grid [7][24]int64
	type cell struct{ visits, visitors, pageviews, bounced int64 }
	var cells [7][24]cell
	rows, err := rt.r.Store.Hourly(ctx, query)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		weekday, h := LocalWeekdayHour(row.Quarter*900_000, site.Timezone)
		grid[weekday][h] += row.Visits
		c := &cells[weekday][h]
		c.visits += row.Visits
		c.visitors += row.Visitors
		c.pageviews += row.Pageviews
		c.bounced += row.Bounced
	}
	gridOut := []any{}
	details := []any{}
	for d := 0; d < 7; d++ {
		day := []any{}
		hours := []any{}
		for h := 0; h < 24; h++ {
			day = append(day, grid[d][h])
			c := cells[d][h]
			hours = append(hours, js.NewObject("visits", c.visits, "visitors", c.visitors, "pageviews", c.pageviews, "bounceRate", rate(c.bounced, c.visits)))
		}
		gridOut = append(gridOut, day)
		details = append(details, hours)
	}
	return jsonAnswer(js.NewObject("site", site.ID, "range", ranged, "grid", gridOut, "cells", details), 200), nil
}

// export is everything the dashboard shows for a view, as a ZIP of CSV files.
func (rt *Routes) export(ctx context.Context, site SiteRow, query Query, rng Range, compared *Range, previousQuery Query) (*Response, error) {
	r := rt.r
	files := []ZipFile{}
	stats, err := r.Store.Stats(ctx, query)
	if err != nil {
		return nil, err
	}
	now := sheetRow(js.ToValue(stats).(*js.Object), site.Timezone, "", "")
	var before *js.Object
	if compared != nil {
		previous, err := r.Store.Stats(ctx, previousQuery)
		if err != nil {
			return nil, err
		}
		before = sheetRow(js.ToValue(previous).(*js.Object), site.Timezone, "", "")
	}
	header := []string{"metric", "value"}
	if before != nil {
		header = append(header, "previous")
	}
	rows := [][]any{}
	for _, m := range now.Keys() {
		row := []any{m, now.Value(m)}
		if before != nil {
			row = append(row, undefinedIfMissing(before, m, before.Value(m)))
		}
		rows = append(rows, row)
	}
	files = append(files, ZipFile{"overview.csv", Csv(header, rows)})
	points, err := r.Store.Series(ctx, query.Site, query.Filters, Buckets(rng, site.Timezone))
	if err != nil {
		return nil, err
	}
	files = append(files, ZipFile{"over-time.csv", rowsCsv(points, site.Timezone, rng.Interval, "")})
	for _, dimension := range Dimensions {
		rows, err := r.Store.Breakdown(ctx, query, dimension, 1000, 0)
		if err != nil {
			return nil, err
		}
		if len(rows) > 0 {
			files = append(files, ZipFile{dimension + ".csv", rowsCsv(rows, site.Timezone, "", dimension)})
		}
	}
	goals, err := r.Store.Goals(ctx, site.ID)
	if err != nil {
		return nil, err
	}
	if len(goals) > 0 {
		totals, err := r.Store.GoalTotalsAll(ctx, query, goals)
		if err != nil {
			return nil, err
		}
		rows := [][]any{}
		for _, g := range goals {
			t := totals[g.ID]
			rows = append(rows, []any{g.Name, t.Conversions, t.Visitors, t.Revenue, g.Currency})
		}
		files = append(files, ZipFile{"goals.csv", Csv([]string{"goal", "conversions", "visitors", "revenue", "currency"}, rows)})
	}
	return download(site.ID+"-"+rng.FromDate+"-"+rng.ToDate+".zip", Zip(files, r.now()), "application/zip"), nil
}

// Handle answers one request to the routes.
func (rt *Routes) Handle(ctx context.Context, request *Request) *Response {
	answer, err := rt.handle(ctx, request)
	// Another process is building the tables, such as an index after an upgrade: worth asking again soon.
	var busy *TablesBusyError
	if errors.As(err, &busy) {
		return Coded("Runlight is creating or upgrading its tables. Try again in a minute.", "tables_busy", 503, nil, "retry-after", "30")
	}
	if err != nil {
		rt.r.logf("Runlight: %v", err)
		return Coded("Internal error", "internal", 500, nil)
	}
	return answer
}

func (rt *Routes) handle(ctx context.Context, request *Request) (answer *Response, err error) {
	defer func() {
		if p := recover(); p != nil {
			answer, err = nil, fmt.Errorf("panic: %v", p)
		}
	}()
	r := rt.r
	u := request.Parsed()
	c := &call{ctx: ctx, req: request}
	// OAuth clients look for these at the site's root; an app routes them here when it wants OAuth.
	if rt.base != "" && isOauthDocument(u.Pathname) {
		answer, err := rt.oauth.respond(c, u.Pathname, u)
		if err != nil || answer != nil {
			return answer, err
		}
		return Coded("Not found", "not_found", 404, nil), nil
	}
	if rt.base != "" && u.Pathname != rt.base && !strings.HasPrefix(u.Pathname, rt.base+"/") {
		return Coded("Not found", "not_found", 404, nil), nil
	}
	path := firstNonEmpty(u.Pathname[len(rt.base):], "/")

	// The mark for emails, open to anyone: whoever opens a report or an invite is not signed in here.
	if path == "/logo.png" && request.Method == "GET" {
		return web.NewResponse(200, logoBytes(), "content-type", "image/png", "cache-control", "public, max-age=86400"), nil
	}
	// Checked before any route, so a connected site's pass-through to its install is held to it too.
	if adminOnly(path, request.Method) && rt.canRead(c) == canFull && c.member {
		return Coded("Only an owner or admin can change this", "admin_only", 403, nil), nil
	}
	// Sign-in, setup, invites, and the Account and People APIs, and the dashboard sends anyone signed out to sign in.
	if rt.web != nil {
		answered, err := rt.web.Handle(ctx, request, path)
		if err != nil || answered != nil {
			return answered, err
		}
	}
	// HEAD is answered as GET is, with no body, for monitors and link checkers that ask before fetching.
	if path == "/s.js" && (request.Method == "GET" || request.Method == "HEAD") {
		script, err := rt.trackerScript(ctx, optionalQuery(u, "site"))
		if err != nil {
			return nil, err
		}
		// Short, so a new click goal reaches visitors within minutes; the etag makes rechecks cheap.
		headers := []string{"content-type", "application/javascript; charset=utf-8", "cache-control", "public, max-age=300", "etag", script.etag}
		if v, has := request.Header.Lookup("if-none-match"); has && v == script.etag {
			return web.NewResponse(304, nil, headers...), nil
		}
		if request.Method == "HEAD" {
			return web.NewResponse(200, nil, headers...), nil
		}
		return web.NewResponse(200, []byte(script.body), headers...), nil
	}
	if path == "/pick.js" && request.Method == "GET" {
		// The picker sends what it picked only to the dashboard its ticket names; without a good ticket it does
		// nothing. It also runs only on the pages of the site the ticket names.
		ticket, _ := queryValue(u, "runlight_ticket")
		target, err := rt.pickTarget(ctx, ticket)
		if err != nil {
			return nil, err
		}
		// What the picker is told is empty unless this install knows the site the ticket names.
		hosts := []string{}
		origin, back, nonce := "", "", ""
		if target != nil {
			if err := r.Init(ctx); err != nil {
				return nil, err
			}
			if site, known := r.Site(target.site); known {
				if site.Hostnames != nil {
					hosts = site.Hostnames
				}
				origin = target.origin
				if target.back != nil {
					back, nonce = target.back.url, target.back.nonce
				}
			}
		}
		script := strings.Replace(assets.Picker, pickTargetPlaceholder, js.Stringify(origin), 1)
		script = strings.Replace(script, pickHostsPlaceholder, js.Stringify(js.Stringify(hosts)), 1)
		script = strings.Replace(script, pickReturnPlaceholder, js.Stringify(back), 1)
		script = strings.Replace(script, pickNoncePlaceholder, js.Stringify(nonce), 1)
		return web.NewResponse(200, []byte(script), "content-type", "application/javascript; charset=utf-8", "cache-control", "no-store"), nil
	}
	// The relay page the picker opens with its choice in the fragment, which never reaches a server. Its
	// script hands the choice to the dashboard tab on this origin that started the pick, and nothing else.
	if path == "/pick-return" && request.Method == "GET" {
		tr := NewTranslator(acceptedLanguage(request))
		body := `<div id="done" hidden><h1>` + escapeHTML(tr.T("pick.doneTitle", nil)) + `</h1><p>` + escapeHTML(tr.T("pick.done", nil)) + `</p></div>` +
			`<div id="gone" hidden><h1>` + escapeHTML(tr.T("pick.goneTitle", nil)) + `</h1><p>` + escapeHTML(tr.T("pick.gone", nil)) + `</p></div>`
		return smallPageScript(tr.Lang, body, 200, rt.base+"/pick-return.js"), nil
	}
	if path == "/pick-return.js" && request.Method == "GET" {
		return web.NewResponse(200, []byte(assets.PickRelay), "content-type", "application/javascript; charset=utf-8", "cache-control", "no-store"), nil
	}
	if path == "/assets/world."+assets.Build.WorldHash+".json" && request.Method == "GET" {
		return web.NewResponse(200, []byte(assets.WorldJSON), "content-type", "application/json; charset=utf-8", "cache-control", "public, max-age=31536000, immutable"), nil
	}
	if path == "/assets/places."+assets.Build.PlacesHash+".json" && request.Method == "GET" {
		return web.NewResponse(200, []byte(assets.PlacesJSON), "content-type", "application/json; charset=utf-8", "cache-control", "public, max-age=31536000, immutable"), nil
	}
	if m := localePath.FindStringSubmatch(path); m != nil && m[2] == assets.Build.LocalesHash && m[1] != "en" && request.Method == "GET" {
		if text, has := assets.Locales[m[1]]; has {
			return web.NewResponse(200, []byte(text), "content-type", "application/json; charset=utf-8", "cache-control", "public, max-age=31536000, immutable"), nil
		}
	}
	if strings.HasPrefix(path, "/assets/app.") && request.Method == "GET" {
		var asset string
		switch path {
		case "/assets/app." + assets.Build.DashboardHash + ".js":
			asset = assets.DashboardJS
		case "/assets/app." + assets.Build.DashboardHash + ".css":
			asset = assets.DashboardCSS
		default:
			return Coded("Not found", "not_found", 404, nil), nil
		}
		contentType := "text/css; charset=utf-8"
		if strings.HasSuffix(path, ".js") {
			contentType = "application/javascript; charset=utf-8"
		}
		return web.NewResponse(200, []byte(asset), "content-type", contentType, "cache-control", "public, max-age=31536000, immutable"), nil
	}
	if path == "/e" {
		if request.Method == "OPTIONS" {
			return web.NewResponse(204, nil, "access-control-allow-origin", "*", "access-control-allow-methods", "POST", "access-control-max-age", "86400"), nil
		}
		if request.Method != "POST" {
			return Coded("Method not allowed. The tracker sends visits here with POST; a GET usually means a firewall or proxy replaced the request with its own error page.", "method_not_allowed", 405, nil), nil
		}
		if err := r.Collect(ctx, request); err != nil {
			r.logf("Runlight: could not record an event %v", err)
		}
		// The same answer whatever happened, so the endpoint reveals nothing.
		return web.NewResponse(202, nil, "access-control-allow-origin", "*"), nil
	}
	if path == "/api" || strings.HasPrefix(path, "/api/") {
		return rt.api(c, path, u)
	}
	if strings.HasPrefix(path, "/oauth/") || isOauthDocument(path) {
		answer, err := rt.oauth.respond(c, path, u)
		if err != nil || answer != nil {
			return answer, err
		}
	}
	if path == "/mcp" {
		return rt.mcp(c, u)
	}
	if m := unsubPath.FindStringSubmatch(path); m != nil && (request.Method == "GET" || request.Method == "POST") {
		return rt.unsubscribePage(ctx, request, m[1])
	}
	// The dashboard inside a CMS's admin pages, opened with a ticket its plugin just got. Only the admin origin
	// the ticket names may frame it. A ticket used already or run out opens it with no session, so it says it
	// has expired and offers to reload the admin page; anything else is refused and never framed.
	if path == "/embed" && request.Method == "GET" {
		if err := r.Init(ctx); err != nil {
			return nil, err
		}
		ticket, _ := queryValue(u, "ticket")
		origin, token, found, err := rt.redeemEmbed(ctx, ticket)
		if err != nil {
			return nil, err
		}
		if !found {
			tr := NewTranslator(acceptedLanguage(request))
			return smallPage(tr.Lang, "<h1>"+escapeHTML(tr.T("embed.goneTitle", nil))+"</h1><p>"+escapeHTML(tr.T("embed.gone", nil))+"</p>", 404), nil
		}
		session := ""
		if token != nil {
			if session, err = rt.embedSession(ctx, token.ID); err != nil {
				return nil, err
			}
		}
		status := 410
		if session != "" {
			status = 200
		}
		return web.NewResponse(status, []byte(dashboardPage(rt.base, "", "", rt.options.GeoCredit, false, "", &embedded{session: session, origin: origin}, "", "")),
			"content-type", "text/html; charset=utf-8", "cache-control", "no-store",
			"content-security-policy", strings.Replace(dashboardCSP, "frame-ancestors 'none'", "frame-ancestors "+origin, 1),
			"referrer-policy", "no-referrer", "x-robots-tag", "noindex"), nil
	}
	if m := sharePage.FindStringSubmatch(path); m != nil && request.Method == "GET" {
		if err := r.Init(ctx); err != nil {
			return nil, err
		}
		var share *ShareRow
		if shareID.MatchString(m[1]) {
			var err error
			if share, err = r.Store.ShareByID(ctx, m[1]); err != nil {
				return nil, err
			}
		}
		if share == nil {
			tr := NewTranslator(acceptedLanguage(request))
			return smallPage(tr.Lang, "<h1>"+escapeHTML(tr.T("share.goneTitle", nil))+"</h1><p>"+escapeHTML(tr.T("share.gone", nil))+"</p>", 404), nil
		}
		return web.NewResponse(200, []byte(dashboardPage(rt.base, share.ID, "", rt.options.GeoCredit, false, "", nil, "", "")),
			"content-type", "text/html; charset=utf-8", "cache-control", "no-store", "content-security-policy", dashboardCSP, "x-frame-options", "DENY",
			// The share id is the key; never send it on to another site.
			"referrer-policy", "no-referrer", "x-robots-tag", "noindex"), nil
	}
	if (path == "/" || path == "") && request.Method == "GET" {
		given, _ := queryValue(u, "token")
		if given != "" && rt.tokenSet && constantTimeEqual(given, rt.token) {
			q := u.SearchParams()
			q.Delete("token")
			u.SetSearchParams(q)
			secure := ""
			if u.Protocol == "https:" {
				secure = "; Secure"
			}
			return web.NewResponse(303, nil, "location", u.Pathname+u.Search,
				"set-cookie", tokenCookie+"="+cookieValue(rt.token)+"; Path="+firstNonEmpty(rt.base, "/")+"; HttpOnly; SameSite=Lax; Max-Age=2592000"+secure), nil
		}
		// The page itself holds no data; the API it calls checks access and the page explains how to sign in when it is refused.
		// Inside a CMS, its admin, on this same origin, shows the whole dashboard in a frame; nothing else may.
		csp, frame := dashboardCSP, "DENY"
		if rt.options.CMS != "" {
			csp, frame = strings.Replace(dashboardCSP, "frame-ancestors 'none'", "frame-ancestors 'self'", 1), "SAMEORIGIN"
		}
		csrf := ""
		if rt.options.CSRF != nil {
			csrf = rt.options.CSRF()
		}
		return web.NewResponse(200, []byte(dashboardPage(rt.base, "", rt.signOut, rt.options.GeoCredit, rt.web != nil, rt.signIn, nil, rt.options.CMS, csrf)),
			"content-type", "text/html; charset=utf-8", "cache-control", "no-store", "content-security-policy", csp, "x-frame-options", frame, "referrer-policy", "same-origin"), nil
	}
	return Coded("Not found", "not_found", 404, nil), nil
}

// dateParse is Date.parse for the forms log readers send: ISO 8601, with or without a zone.
func dateParse(text string) (float64, bool) {
	for _, layout := range dateLayouts {
		if t, err := parseTime(layout, text); err == nil {
			return float64(t), true
		}
	}
	return math.NaN(), false
}
