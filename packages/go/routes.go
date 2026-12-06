package runlight

import (
	"context"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"runlight.sh/go/internal/assets"
	"runlight.sh/go/internal/js"
	"runlight.sh/go/internal/web"
	"runlight.sh/go/internal/whatwg"
)

// Access is what a request may do: everything, everything but the
// install-wide controls (a member), read only, or nothing.
type Access string

const (
	// AccessNone refuses the request.
	AccessNone Access = ""
	// AccessFull is full access, as the owner.
	AccessFull Access = "full"
	// AccessMember changes everything but the install-wide controls (the
	// mail service, the assistant's settings, and deleting a site).
	AccessMember Access = "member"
	// AccessRead reads every site's stats and changes nothing, as an API token can.
	AccessRead Access = "read"
)

// RoutesOptions configure the dashboard and API.
type RoutesOptions struct {
	// BasePath is where the routes are mounted. nil is "/runlight".
	BasePath *string
	// Token is required to read stats. Send it as Authorization: Bearer
	// <token>, or open the dashboard once with ?token=<token> and a cookie is
	// set. nil reads RUNLIGHT_TOKEN. Without one, the dashboard and API are
	// open only when NODE_ENV is development, and answer 503 everywhere else.
	Token *string
	// Open leaves the dashboard and API open everywhere, for example behind
	// your own auth middleware. Token is then ignored.
	Open bool
	// Authorize is your own check instead of a token.
	Authorize func(ctx context.Context, request *Request) Access
	// CronSecret is also accepted as a bearer token on POST /api/check, so a
	// platform cron can run scheduled work. nil reads CRON_SECRET.
	CronSecret *string
	// ObserveKey lets another site report AI agent fetches to POST
	// /api/observe without the dashboard token. nil reads RUNLIGHT_OBSERVE_KEY.
	ObserveKey *string
	// SignOut is a link to sign out, shown in the dashboard's footer.
	SignOut string
	// SignIn is where to sign in: an app connecting over OAuth sends the
	// owner here first, and the dashboard links here when a session ends.
	SignIn string
	// Accounts turns on sign-in accounts for the dashboard.
	Accounts bool
	// AccountsWeb is the accounts the standalone server passes in.
	AccountsWeb *AccountsWeb
	// GeoCredit credits DB-IP in the dashboard's footer, as its free location data asks.
	GeoCredit bool
	// CMS is the CMS that adds the script to every page, such as "WordPress", when Runlight runs inside one.
	// The dashboard then says so in place of the steps to add the script, and pages of the same origin, the CMS's
	// own admin, may show the whole dashboard in a frame. The WordPress, Drupal, and Craft plugins set it.
	CMS string
	// CSRF is a token the dashboard sends back with every change it makes, in an x-runlight-csrf header, and the
	// OAuth consent form in a csrf field, for an Authorize that checks where a change comes from, as a CMS checks
	// its own forms. Asked for each time the dashboard or the form is shown. The WordPress plugin gives a nonce.
	CSRF func() string
	// Origin is the address people open the app at, such as
	// https://example.com. A link domain can never be its host, and links in
	// email reports point there, whatever Host header a request carries.
	Origin string
	// OwnHosts are more names the dashboard is reached at, which can never be link domains either.
	OwnHosts func(ctx context.Context) []string
	// AccountOf is the account a request comes from, so the tokens someone
	// makes and the apps they connect are noted against them.
	AccountOf func(ctx context.Context, request *Request) string
	// TokenMade notes who made a token. False when they can no longer make one, which takes it back.
	TokenMade func(ctx context.Context, token TokenRow, by string) bool
	// TokensOf is the ids of the tokens an account made, so a member sees and revokes only their own.
	TokensOf func(ctx context.Context, by string) (map[string]bool, error)
}

// Routes are the dashboard and its API, the tracker's endpoint, and the
// pages that go with them.
type Routes struct {
	r          *Runlight
	options    RoutesOptions
	base       string
	token      string
	tokenSet   bool
	open       bool
	cronSecret string
	observeKey string
	origin     string
	web        *AccountsWeb
	signIn     string
	signOut    string
	accountOf  func(ctx context.Context, request *Request) string
	tokenMade  func(ctx context.Context, token TokenRow, by string) bool
	tokensOf   func(ctx context.Context, by string) (map[string]bool, error)
	oauth      *oauthHost

	mu         sync.Mutex
	warned     bool
	sampleSent map[string]int64
	// mailSent is when each site's test emails and samples of the last hour went out, and the install's test
	// emails, which belong to no site.
	mailSent map[string][]int64
	asked    map[string]*askCount
	trackers map[string]trackerScript
}

type askCount struct {
	at   []int64
	open int
}

type trackerScript struct {
	body string
	etag string
	at   int64
}

// call is one request's own state: whether a manage token or a member made it.
type call struct {
	ctx     context.Context
	req     *Request
	managed *TokenRow
	member  bool
}

// Routes are the dashboard and API on this install.
func (r *Runlight) Routes(options RoutesOptions) (*Routes, error) {
	base := "/runlight"
	if options.BasePath != nil {
		base = *options.BasePath
	}
	rt := &Routes{r: r, options: options, base: normaliseBase(base), sampleSent: map[string]int64{}, mailSent: map[string][]int64{}, asked: map[string]*askCount{}, trackers: map[string]trackerScript{}}
	switch {
	case options.Open:
		rt.open = true
	case options.Token != nil:
		rt.token, rt.tokenSet = *options.Token, *options.Token != ""
	default:
		rt.token, rt.tokenSet = envValue("RUNLIGHT_TOKEN")
	}
	warnIfShort(r.logf, "token", rt.token)
	if options.CronSecret != nil {
		rt.cronSecret = *options.CronSecret
	} else {
		rt.cronSecret, _ = envValue("CRON_SECRET")
	}
	if options.ObserveKey != nil {
		rt.observeKey = *options.ObserveKey
	} else {
		rt.observeKey, _ = envValue("RUNLIGHT_OBSERVE_KEY")
	}
	if options.Origin != "" {
		u, err := whatwg.Parse(options.Origin)
		if err != nil {
			return nil, fmt.Errorf("Runlight: origin %q is not a URL", options.Origin)
		}
		rt.origin = u.Origin()
	}
	// A link domain leaves these paths to the app, so the dashboard stays reachable on every name.
	r.mu.Lock()
	r.routeBases[firstNonEmpty(rt.base, "/")] = true
	r.mu.Unlock()

	// Accounts: the standalone server passes its own, and an app turns them on with true. Sessions need a
	// secret that outlives the process; in development without one, a made-up one does, so a restart signs
	// everyone out. An app left open on purpose is treated like development here.
	openSetup := rt.open || (!rt.tokenSet && isDevelopment())
	secret, hasSecret := r.Secret, r.HasSecret
	if !hasSecret && openSetup {
		secret, hasSecret = randomID(32), true
	}
	switch {
	case options.AccountsWeb != nil:
		rt.web = options.AccountsWeb
	case options.Accounts && hasSecret:
		first := FirstAccount{Mode: "locked"}
		if rt.tokenSet {
			first = FirstAccount{Mode: "token", Token: rt.token}
		} else if openSetup {
			first = FirstAccount{Mode: "open"}
		}
		web := AccountsWebOptions{Runlight: r, Secret: secret, Base: rt.base, Now: r.now, FirstAccount: first, Forgot: "https://runlight.sh/docs/configuration/#accounts"}
		if rt.origin != "" {
			origin := rt.origin
			web.Home = func(context.Context) string { return origin }
		}
		rt.web = NewAccountsWeb(web)
	}
	rt.signIn = options.SignIn
	if rt.signIn == "" && rt.web != nil {
		rt.signIn = rt.base + "/login"
	}
	rt.signOut = options.SignOut
	if rt.signOut == "" && rt.web != nil {
		rt.signOut = rt.base + "/logout"
	}
	rt.accountOf = options.AccountOf
	if rt.accountOf == nil && rt.web != nil {
		rt.accountOf = rt.web.AccountOf
	}
	rt.tokenMade = options.TokenMade
	if rt.tokenMade == nil && rt.web != nil {
		rt.tokenMade = rt.web.TokenMade
	}
	rt.tokensOf = options.TokensOf
	if rt.tokensOf == nil && rt.web != nil {
		rt.tokensOf = rt.web.TokensOf
	}
	rt.oauth = &oauthHost{
		r:    r,
		base: rt.base,
		isOwner: func(ctx context.Context, request *Request) bool {
			return rt.canRead(&call{ctx: ctx, req: request}) == canFull
		},
		// An account kept to one site connects no apps either, so it is told so rather than sent to sign in again.
		isSiteOnly: func(ctx context.Context, request *Request) bool { return rt.siteKept(&call{ctx: ctx, req: request}) },
		isReader: func(ctx context.Context, request *Request) bool {
			if rt.siteKept(&call{ctx: ctx, req: request}) {
				return true
			}
			if options.Authorize != nil {
				return options.Authorize(ctx, request) == AccessRead
			}
			if rt.web != nil {
				return rt.web.Access(ctx, request) == AccessRead
			}
			return false
		},
		// Whether Runlight's own accounts are on, so an app's sign-in acts as the person who allowed it. Without them it
		// acts as the owner.
		personal:  rt.web != nil,
		signIn:    rt.signIn,
		accountOf: rt.accountOf,
		tokenMade: rt.tokenMade,
		csrf:      options.CSRF,
	}
	return rt, nil
}

// Base is where the routes are mounted, "" for the root.
func (rt *Routes) Base() string { return rt.base }

// canResult is what canRead found.
type canResult int

const (
	canNo canResult = iota
	canFull
	canUnconfigured
	canReadOnly
)

// canRead says whether this request acts as the owner. canReadOnly is
// someone signed in who may only read, such as a viewer.
func (rt *Routes) sessionScope(c *call) (*User, error) {
	if rt.web != nil {
		return rt.web.SignedIn(c.ctx, c.req)
	}
	return nil, nil
}

// siteKept is whether a request comes from an account kept to one site.
func (rt *Routes) siteKept(c *call) bool {
	scoped, err := rt.sessionScope(c)
	return err == nil && scoped != nil && scoped.Site != ""
}

// restricted is whether a request reaches one site's settings and nothing of the install's: a hub's manage
// token, or an account kept to one site. Neither is taken at its word about where this app lives, since the
// Host of a request is the caller's to choose.
func (rt *Routes) restricted(c *call) bool {
	return c.managed != nil || rt.siteKept(c)
}

func (rt *Routes) canRead(c *call) canResult {
	if c.managed != nil {
		return canFull
	}
	// An app signed in where there are no accounts was allowed by the owner, so it acts as the owner.
	if rt.web == nil {
		app, err := rt.appToken(c)
		if err != nil {
			return canNo
		}
		if app != nil {
			if now := rt.r.now(); app.LastUsedAt == nil || now-*app.LastUsedAt > 60_000 {
				if err := rt.r.Store.TouchToken(c.ctx, app.ID, now); err != nil {
					return canNo
				}
			}
			return canFull
		}
	}
	if rt.options.Authorize != nil || rt.web != nil {
		// A script's bearer token still has full access beside the sign-ins.
		given := bearer(c.req)
		if rt.options.Authorize == nil && rt.tokenSet && given != "" && constantTimeEqual(given, rt.token) {
			return canFull
		}
		scoped, err := rt.sessionScope(c)
		if err != nil {
			return canNo
		}
		if scoped != nil && scoped.Site != "" && strings.HasPrefix(strings.TrimPrefix(c.req.Parsed().Pathname, rt.base), "/oauth/") {
			return canNo
		}
		var answer Access
		if rt.options.Authorize != nil {
			answer = rt.options.Authorize(c.ctx, c.req)
		} else {
			answer = rt.web.Access(c.ctx, c.req)
		}
		// A member changes things like an owner, apart from the few controls adminOnly names.
		if answer == AccessMember {
			c.member = true
		}
		switch answer {
		case AccessRead:
			return canReadOnly
		case AccessFull, AccessMember:
			return canFull
		}
		return canNo
	}
	if rt.open {
		return canFull
	}
	if !rt.tokenSet {
		// Fails closed: only a process that says it is in development runs open.
		if !isDevelopment() {
			return canUnconfigured
		}
		rt.mu.Lock()
		if !rt.warned {
			rt.warned = true
			rt.r.logf("Runlight: no RUNLIGHT_TOKEN set, so the dashboard is open because NODE_ENV is development. Anywhere else it answers 503 until a token is set.")
		}
		rt.mu.Unlock()
		return canFull
	}
	given := bearer(c.req)
	if given != "" && constantTimeEqual(given, rt.token) {
		return canFull
	}
	cookie := readCookie(c.req, tokenCookie)
	if cookie != "" && constantTimeEqual(cookie, cookieValue(rt.token)) {
		return canFull
	}
	return canNo
}

// apiToken is an API token from the bearer header: read-only, and maybe limited to one site. An app's
// sign-in (the account scope) is not one: it acts as a person, so it is answered as a sign-in (appToken).
func (rt *Routes) apiToken(c *call) (*TokenRow, error) {
	given := bearer(c.req)
	if !strings.HasPrefix(given, tokenPrefix) {
		return nil, nil
	}
	if err := rt.r.Init(c.ctx); err != nil {
		return nil, err
	}
	row, err := rt.r.Store.TokenByHash(c.ctx, sha256Hex(given))
	if err != nil || row == nil || row.Scope == "account" {
		return nil, err
	}
	now := rt.r.now()
	// At most once a minute, so a busy assistant does not write on every call.
	if row.LastUsedAt == nil || now-*row.LastUsedAt > 60_000 {
		if err := rt.r.Store.TouchToken(c.ctx, row.ID, now); err != nil {
			return nil, err
		}
	}
	return row, nil
}

// appToken is an app's sign-in from the bearer header: a token Sign in with Runlight made, which acts as the
// account that allowed it. Where there are accounts, the account side answers who that is; where there are
// none, only the owner could allow it, so it acts as the owner.
func (rt *Routes) appToken(c *call) (*TokenRow, error) {
	given := bearer(c.req)
	if !strings.HasPrefix(given, tokenPrefix) {
		return nil, nil
	}
	if err := rt.r.Init(c.ctx); err != nil {
		return nil, err
	}
	row, err := rt.r.Store.TokenByHash(c.ctx, sha256Hex(given))
	if err != nil || row == nil || row.Scope != "account" {
		return nil, err
	}
	return row, nil
}

// readerResult is who may read stats: the owner (full), an API token or a
// read-only sign-in (token), or nobody (no, or unconfigured).
type readerResult struct {
	full         bool
	token        *TokenRow
	unconfigured bool
}

func (a readerResult) refused() bool { return !a.full && a.token == nil }

func (rt *Routes) reader(c *call) (readerResult, error) {
	token, err := rt.apiToken(c)
	if err != nil {
		return readerResult{}, err
	}
	if token != nil {
		// A key for the dashboard inside a CMS gets tickets and reads nothing itself.
		if token.Scope == "embed" {
			return readerResult{}, nil
		}
		return readerResult{token: token}, nil
	}
	access := rt.canRead(c)
	if rt.options.Authorize != nil || rt.web != nil {
		// A read-only sign-in reads like an API token for every site.
		if access == canReadOnly {
			return readerResult{token: &TokenRow{Scope: "read"}}, nil
		}
		return readerResult{full: access == canFull}, nil
	}
	return readerResult{full: access == canFull, unconfigured: access == canUnconfigured}, nil
}

// originNeeded is the refusal for a hub that asks for something only safe once this app knows its own address.
// mailPerHour is the most test emails and samples a site sends in an hour, and test emails the install sends,
// whoever asks.
const (
	mailPerHour = 20
	hourMs      = 3_600_000
)

// takeMail takes one of the mails a site may send in an hour, giving back a func that returns it, or nil when
// they are used up. A member can add a site's reports and send each a sample, so the minute between samples
// alone would still let them send without end. The caller holds rt.mu, so the minute and the hour are taken
// together.
func (rt *Routes) takeMail(key string, now int64) func() {
	sent := []int64{}
	for _, at := range rt.mailSent[key] {
		if now-at < hourMs {
			sent = append(sent, at)
		}
	}
	if len(sent) >= mailPerHour {
		rt.mailSent[key] = sent
		return nil
	}
	rt.mailSent[key] = append(sent, now)
	return func() {
		rt.mu.Lock()
		defer rt.mu.Unlock()
		list := rt.mailSent[key]
		if i := slices.Index(list, now); i >= 0 {
			rt.mailSent[key] = slices.Delete(list, i, i+1)
		}
	}
}

func mailHourly() *Response {
	return Coded(strconv.Itoa(mailPerHour)+" test emails and samples went out in the last hour. Try again later.", "mail_hourly", 429, params("count", strconv.Itoa(mailPerHour)))
}

func originNeeded() *Response {
	return Coded("Set this Runlight's own address first (RUNLIGHT_URL on the server, or origin in routes()), so a connected hub can add link domains and email reports.", "origin_needed", 400, nil)
}

func denied(result canResult) *Response {
	switch result {
	case canReadOnly:
		return Coded("Only an owner can change this", "owner_only", 403, nil)
	case canUnconfigured:
		return Coded("Set RUNLIGHT_TOKEN, or pass token or authorize to routes(). Without one, Runlight only runs open when NODE_ENV is development.", "token_unset", 503, nil)
	}
	return Coded("Unauthorized", "unauthorized", 401, nil)
}

func deniedReader(a readerResult) *Response {
	if a.unconfigured {
		return denied(canUnconfigured)
	}
	return denied(canNo)
}

func (rt *Routes) querySite(u *whatwg.URL) (SiteRow, *Response) {
	id, _ := queryValue(u, "site")
	site, ok := rt.r.Site(id)
	if !ok {
		return SiteRow{}, Coded("Unknown site", "unknown_site", 404, nil)
	}
	return site, nil
}

type readQuery struct {
	query    Query
	rng      Range
	compared *Range
}

func optionalQuery(u *whatwg.URL, name string) *string {
	if v, ok := queryValue(u, name); ok {
		return &v
	}
	return nil
}

// clicks is for the short link reports, whose "all" reaches back to the oldest click as well as the oldest visit.
func (rt *Routes) readQuery(ctx context.Context, u *whatwg.URL, site SiteRow, clicks ...bool) (*readQuery, *Response, error) {
	q := u.SearchParams()
	filters := []Filter{}
	raws := q.GetAll("filter")
	if len(raws) > MaxFilters {
		return nil, Coded(fmt.Sprintf("Use at most %d filters at once.", MaxFilters), "filters_max", 400, params("max", fmt.Sprint(MaxFilters))), nil
	}
	for _, raw := range raws {
		filter := ParseFilter(raw)
		if filter == nil {
			return nil, Coded(`Bad filter "`+raw+`". Use dimension:is|not|contains:value.`, "filter_bad", 400, params("filter", raw)), nil
		}
		filters = append(filters, *filter)
	}
	now := rt.r.now()
	firstDate := ""
	if period, _ := q.Get("period"); period == "all" {
		first, err := rt.r.Store.FirstSeen(ctx, site.ID)
		if err != nil {
			return nil, nil, err
		}
		// Clicks imported as daily counts belong to no visit, and may be older than any.
		if len(clicks) > 0 && clicks[0] {
			clicked, err := rt.r.Store.FirstClick(ctx, site.ID)
			if err != nil {
				return nil, nil, err
			}
			if clicked != nil && (first == nil || *clicked < *first) {
				first = clicked
			}
		}
		if first != nil {
			firstDate = LocalDate(*first, site.Timezone)
		}
	}
	rng := ResolveRange(RangeInput{Period: optionalQuery(u, "period"), From: optionalQuery(u, "from"), To: optionalQuery(u, "to"), Interval: optionalQuery(u, "interval")}, site.Timezone, now, firstDate)
	if rng == nil {
		return nil, Coded("Bad date range. Use period, or from and to as YYYY-MM-DD.", "range_bad", 400, nil), nil
	}
	query := Query{Site: site.ID, From: rng.From, To: rng.To, Filters: filters}
	// compare=false is the older spelling of off.
	raw, ok := q.Get("compare")
	if !ok {
		raw = "previous"
	}
	mode := raw
	if raw == "false" {
		mode = "off"
	}
	if mode != "previous" && mode != "year" && mode != "custom" && mode != "off" {
		return nil, Coded(`Bad compare "`+raw+`". Use previous, year, custom, or off.`, "compare_bad", 400, params("compare", raw)), nil
	}
	compared := CompareRange(*rng, mode, site.Timezone, q.Value("compare_from"), q.Value("compare_to"))
	if mode == "custom" && compared == nil {
		return nil, Coded("Bad comparison range. Use compare_from and compare_to as YYYY-MM-DD.", "compare_range_bad", 400, nil), nil
	}
	return &readQuery{query: query, rng: *rng, compared: compared}, nil, nil
}

// readJSON is the request's JSON object, or the refusal.
func readJSON(request *Request) (*js.Object, *Response) {
	// A form posted from another site cannot carry this content type without CORS.
	if !isJSON(request) {
		return nil, Coded("Send JSON", "send_json", 415, nil)
	}
	body, err := request.JSON()
	if o, ok := body.(*js.Object); err == nil && ok {
		return o, nil
	}
	return nil, Coded("Send a JSON object", "send_object", 400, nil)
}

// maxDomain is the longest domain name there can be.
const maxDomain = 253

var (
	domainScheme = regexp.MustCompile(`^https?://`)
	domainPath   = regexp.MustCompile(`/.*$`)
	checkPath    = regexp.MustCompile(`^/api/link-domains/([^/]+)/check$`)
	domainOne    = regexp.MustCompile(`^/api/link-domains/([^/]+)$`)
	importPath   = regexp.MustCompile(`^/api/links/import/([a-z]+)$`)
	linkPathRe   = regexp.MustCompile(`^/api/links/([a-f0-9]+)$`)
)

func (rt *Routes) linksAPI(c *call, path string, u *whatwg.URL) (*Response, error) {
	ctx, request := c.ctx, c.req
	if err := rt.r.Init(ctx); err != nil {
		return nil, err
	}
	site, refused := rt.querySite(u)
	if refused != nil {
		return refused, nil
	}
	answer, err := rt.linksRoutes(c, path, u, site)
	if err != nil {
		var le *LinkError
		if errors.As(err, &le) {
			return Coded(le.Message, le.Code, 400, le.Params), nil
		}
		if isRangeError(err) {
			return Coded(err.Error(), "unknown_link", 404, nil), nil
		}
		return nil, err
	}
	if answer != nil {
		return answer, nil
	}
	_ = request
	return Coded("Not found", "not_found", 404, nil), nil
}

func (rt *Routes) siteDomains(ctx context.Context, site string) ([]string, error) {
	list, err := rt.r.Store.LinkDomains(ctx)
	if err != nil {
		return nil, err
	}
	out := []string{}
	for _, d := range list {
		if d.Site == site {
			out = append(out, d.Domain)
		}
	}
	return out, nil
}

// checkLinkDomain is the checks a link domain passes before a site gets it, from Settings or from an import:
// the name as it is kept, or the refusal to send.
func (rt *Routes) checkLinkDomain(c *call, u *whatwg.URL, site, value string) (string, *Response, error) {
	ctx, request := c.ctx, c.req
	domain := lower(jsTrim(value))
	// Anything longer than a domain name can be is refused before a pattern reads it.
	if len16(domain) > maxDomain {
		return "", Coded("That is not a domain name", "domain_invalid", 400, nil), nil
	}
	domain = domainScheme.ReplaceAllString(domain, "")
	domain = domainPath.ReplaceAllString(domain, "")
	domain = strings.TrimRight(domain, ".")
	domain = strings.TrimPrefix(domain, "www.")
	if !isDomainName(domain) {
		return "", Coded("That is not a domain name", "domain_invalid", 400, nil), nil
	}
	if privateName(domain) || web.ResolvesPrivately(ctx, domain) {
		return "", Coded(domain+" is not a public domain name. Use one that browsers anywhere can reach.", "domain_not_public", 400, params("domain", domain)), nil
	}
	// A link domain answers every path on it, so it must never be where the dashboard or a counted site
	// lives. The request's own Host is the caller's to choose, so the configured address and the names
	// people signed in from count too. A hub cannot know every name this app answers on, so it adds none
	// until the app knows its own address.
	if rt.restricted(c) && rt.origin == "" {
		return "", originNeeded(), nil
	}
	own := []string{}
	if rt.origin != "" {
		own = append(own, whatwg.MustParse(rt.origin).Host())
	}
	for _, name := range []string{"host", "x-forwarded-host"} {
		if v := request.Header.Get(name); v != "" {
			own = append(own, v)
		}
	}
	if h := u.Host(); h != "" {
		own = append(own, h)
	}
	if rt.options.OwnHosts != nil {
		own = append(own, rt.options.OwnHosts(ctx)...)
	}
	taken := map[string]bool{}
	for _, h := range own {
		taken[HostName(h)] = true
	}
	for _, s := range rt.r.Sites() {
		for _, h := range s.Hostnames {
			taken[h] = true
		}
		if remote, ok := rt.r.Remote(s.ID); ok {
			for _, h := range remote.Hostnames {
				taken[h] = true
			}
		}
	}
	if taken[domain] {
		return "", Coded(domain+" is where this dashboard or one of your sites lives. Use a separate domain or subdomain for short links, such as go."+domain+".", "domain_in_use", 400, params("domain", domain)), nil
	}
	// A name under another site's, such as t.a.com for a.com or www.a.com, would serve redirects on that site's
	// name, so only someone who can reach every site adds one: a member of one site on a shared install, or a hub,
	// cannot. Their own site's names are theirs to use, as go.example.com is for example.com.
	if rt.restricted(c) {
		for _, s := range rt.r.Sites() {
			if s.ID == site {
				continue
			}
			hosts := append([]string(nil), s.Hostnames...)
			if remote, ok := rt.r.Remote(s.ID); ok {
				hosts = append(hosts, remote.Hostnames...)
			}
			for _, h := range hosts {
				if host := HostName(h); strings.HasSuffix(domain, "."+host) {
					return "", Coded(domain+" is under "+host+", which belongs to another site. Only someone with access to that site can add it.", "domain_other_site", 403, params("domain", domain, "host", host)), nil
				}
			}
		}
	}
	list, err := rt.r.Store.LinkDomains(ctx)
	if err != nil {
		return "", nil, err
	}
	for _, d := range list {
		if d.Domain == domain && d.Site != site {
			return "", Coded(domain+" already belongs to another site", "domain_taken", 409, params("domain", domain)), nil
		}
	}
	return domain, nil, nil
}

func (rt *Routes) linksRoutes(c *call, path string, u *whatwg.URL, site SiteRow) (*Response, error) {
	ctx, request := c.ctx, c.req
	if path == "/api/link-domains" {
		if request.Method == "GET" {
			domains, err := rt.siteDomains(ctx, site.ID)
			if err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("domains", domains), 200), nil
		}
		if request.Method == "POST" {
			body, refused := readJSON(request)
			if refused != nil {
				return refused, nil
			}
			domain, refused, err := rt.checkLinkDomain(c, u, site.ID, field(body, "domain"))
			if err != nil || refused != nil {
				return refused, err
			}
			if err := rt.r.Store.AddLinkDomain(ctx, domain, site.ID, rt.r.now()); err != nil {
				return nil, err
			}
			rt.r.ForgetLinkDomains()
			return jsonAnswer(js.NewObject("domain", domain), 201), nil
		}
	}
	if m := checkPath.FindStringSubmatch(path); m != nil && request.Method == "GET" {
		domain, ok := decodeURIComponent(m[1])
		if !ok {
			return Coded("Unknown domain", "unknown_domain", 404, nil), nil
		}
		domains, err := rt.siteDomains(ctx, site.ID)
		if err != nil {
			return nil, err
		}
		if !contains(domains, domain) {
			return Coded("Unknown domain", "unknown_domain", 404, nil), nil
		}
		// Where the domain should point, for the setup steps: this server's name, and its public addresses
		// for a bare domain, which takes an A record. A server reached by its address has no name to give.
		own := u.Hostname
		if rt.origin != "" {
			own = whatwg.MustParse(rt.origin).Hostname
		}
		target := js.NewObject("host", own, "addresses", web.PublicAddresses(ctx, own))
		result := func(code, reason string, p *js.Object) *Response {
			out := js.NewObject("domain", domain, "working", code == "", "reason", reason, "target", target)
			if code != "" {
				out.Set("code", code)
				if p != nil {
					out.Set("params", p)
				}
			}
			return jsonAnswer(out, 200)
		}
		if !isDomainName(domain) || privateName(domain) {
			return result("check_not_public", "is not a public domain name", nil), nil
		}
		// Only a public address is fetched, whatever the name resolves to now, so the check cannot be pointed
		// into a private network.
		answer, err := web.PublicFetch(ctx, rt.r.fetcher, "https://"+domain+LinkDomainCheck, FetchInit{Headers: &Headers{}, Timeout: 5 * time.Second, MaxBytes: linkCheckBytes, Truncate: true}, 0)
		if err != nil {
			// A refused private address answers as a closed port does, so the check tells nothing about a private network.
			if web.IsTimeout(err) {
				return result("check_timeout", "timed out", nil), nil
			}
			return result("check_https", "could not connect over HTTPS", nil), nil
		}
		body, _ := answer.JSONWithin(linkCheckBytes)
		if answer.OK() && js.Dig(body, "runlight") == true && js.Dig(body, "domain") == domain {
			return result("", "", nil), nil
		}
		if answer.OK() {
			return result("check_not_runlight", "answered, but not from Runlight", nil), nil
		}
		return result("check_status", fmt.Sprintf("answered %d", answer.Status), params("status", fmt.Sprint(answer.Status))), nil
	}
	if m := domainOne.FindStringSubmatch(path); m != nil && request.Method == "DELETE" {
		domain, ok := decodeURIComponent(m[1])
		if !ok {
			return Coded("Unknown domain", "unknown_domain", 404, nil), nil
		}
		domains, err := rt.siteDomains(ctx, site.ID)
		if err != nil {
			return nil, err
		}
		if !contains(domains, domain) {
			return Coded("Unknown domain", "unknown_domain", 404, nil), nil
		}
		if err := rt.r.Store.RemoveLinkDomain(ctx, domain); err != nil {
			return nil, err
		}
		rt.r.ForgetLinkDomains()
		return jsonAnswer(js.NewObject("ok", true), 200), nil
	}
	if path == "/api/links" {
		if request.Method == "GET" {
			read, refused, err := rt.readQuery(ctx, u, site, true)
			if err != nil || refused != nil {
				return refused, err
			}
			links, err := rt.r.Store.Links(ctx, site.ID, read.rng.From, read.rng.To)
			if err != nil {
				return nil, err
			}
			// Links on a removed domain are served from the app's own path until it is added back.
			domains, err := rt.siteDomains(ctx, site.ID)
			if err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("prefix", u.Origin()+rt.r.LinkPath, "domains", domains, "links", links), 200), nil
		}
		if request.Method == "POST" {
			body, refused := readJSON(request)
			if refused != nil {
				return refused, nil
			}
			pick := func(key string) *string {
				v, ok := body.Get(key)
				if !ok {
					return nil
				}
				return ptr(js.String(v))
			}
			link, err := rt.r.Links.Create(ctx, site.ID, LinkInput{URL: field(body, "url"), Name: pick("name"), Slug: pick("slug"), Domain: pick("domain")})
			if err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("link", link), 201), nil
		}
	}
	// One step of an import from another shortener; the page calls again with the cursor.
	if m := importPath.FindStringSubmatch(path); m != nil && request.Method == "POST" {
		body, refused := readJSON(request)
		if refused != nil {
			return refused, nil
		}
		credentials := map[string]string{}
		order := []string{}
		if cred, ok := body.Value("credentials").(*js.Object); ok {
			cred.Each(func(k string, v any) {
				credentials[k] = js.String(v)
				order = append(order, k)
			})
		}
		var cursor *string
		if s, ok := body.Value("cursor").(string); ok {
			cursor = &s
		}
		done := js.ToNumber(undefinedIfMissing(body, "done", body.Value("done")))
		if math.IsNaN(done) {
			done = 0
		}
		// An imported link's domain passes the same checks as one added in Settings, or the link comes over without it.
		linkDomain := func(_ context.Context, domain string) (string, error) {
			checked, refused, err := rt.checkLinkDomain(c, u, site.ID, domain)
			if err != nil || refused != nil {
				return "", err
			}
			return checked, nil
		}
		step, err := ImportStep(ctx, rt.r, site.ID, m[1], credentials, cursor, done, linkDomain)
		if err != nil {
			if isImportError(err) {
				return refusedAnswer(err, "import_failed", 400), nil
			}
			return nil, err
		}
		return jsonAnswer(step, 200), nil
	}
	if path == "/api/links/import" && request.Method == "POST" {
		body, refused := readJSON(request)
		if refused != nil {
			return refused, nil
		}
		list, ok := body.Value("rows").([]any)
		if !ok {
			return Coded("Send rows as a list", "rows_needed", 400, nil), nil
		}
		// Rows that are not objects (null, a number) are dropped rather than failing the import.
		rows := []*js.Object{}
		for _, row := range list {
			if o, ok := row.(*js.Object); ok {
				rows = append(rows, o)
			}
		}
		if len(rows) > 5000 {
			rows = rows[:5000]
		}
		result, err := rt.r.Links.Import(ctx, site.ID, rows)
		if err != nil {
			return nil, err
		}
		return jsonAnswer(result, 200), nil
	}
	if m := linkPathRe.FindStringSubmatch(path); m != nil {
		id := m[1]
		if request.Method == "GET" {
			link, err := rt.r.Store.LinkByID(ctx, id)
			if err != nil {
				return nil, err
			}
			if link == nil || link.Site != site.ID {
				return Coded("Unknown link", "unknown_link", 404, nil), nil
			}
			read, refused, err := rt.readQuery(ctx, u, site, true)
			if err != nil || refused != nil {
				return refused, err
			}
			rng := read.rng
			series, err := rt.r.Store.LinkSeries(ctx, site.ID, id, Buckets(rng, site.Timezone))
			if err != nil {
				return nil, err
			}
			by := func(dimension string) ([]BreakdownRow, error) {
				return rt.r.Store.LinkBreakdown(ctx, site.ID, id, rng.From, rng.To, dimension, 10)
			}
			out := js.NewObject("link", link, "range", rangeOut(rng, site.Timezone))
			clicks := int64(0)
			for _, p := range series {
				clicks += p.Clicks
			}
			out.Set("clicks", clicks)
			out.Set("series", series)
			for _, pair := range [][2]string{{"sources", "source"}, {"referrers", "referrer"}, {"countries", "country"}, {"devices", "device"}, {"browsers", "browser"}} {
				rows, err := by(pair[1])
				if err != nil {
					return nil, err
				}
				out.Set(pair[0], rows)
			}
			return jsonAnswer(out, 200), nil
		}
		owned, err := rt.r.Store.LinkByID(ctx, id)
		if err != nil {
			return nil, err
		}
		if owned == nil || owned.Site != site.ID {
			return Coded("Unknown link", "unknown_link", 404, nil), nil
		}
		if request.Method == "PATCH" {
			body, refused := readJSON(request)
			if refused != nil {
				return refused, nil
			}
			pick := func(key string) *string {
				v, ok := body.Get(key)
				if !ok {
					return nil
				}
				return ptr(js.String(v))
			}
			link, err := rt.r.Links.Update(ctx, id, pick("url"), pick("name"), pick("slug"), pick("domain"))
			if err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("link", link), 200), nil
		}
		if request.Method == "DELETE" {
			if err := rt.r.Links.Remove(ctx, id); err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("ok", true), 200), nil
		}
	}
	return nil, nil
}

func rangeOut(rng Range, timezone string) *js.Object {
	return js.NewObject("from", rng.FromDate, "to", rng.ToDate, "interval", rng.Interval, "timezone", timezone)
}

// pickKey is the key picker tickets are signed with, made on first use and kept in the database for every process.
func (rt *Routes) pickKey(ctx context.Context) (string, error) {
	if err := rt.r.Init(ctx); err != nil {
		return "", err
	}
	// Written only if no other request wrote one first, so nothing signed with a key that lost goes stale.
	return rt.r.Store.SettingOrAdd(ctx, "pick-key", func() string { return randomID(32) })
}

// pickBack is where a picker sends its choice: the relay page on the dashboard's origin, and the nonce the
// dashboard tab that started the pick listens for.
type pickBack struct{ url, nonce string }

// pickTarget is what a picker ticket names.
type pickTarget struct {
	origin, site string
	back         *pickBack
}

// pickTicket lets the picker, on site's pages, send its choice to origin, the dashboard that asked, for half
// an hour. With back it sends it there, to the relay page, which hands it to the dashboard tab that made the
// nonce; without it, as an older dashboard asks, to the tab that opened the site.
func (rt *Routes) pickTicket(ctx context.Context, origin, site string, back *pickBack) (string, error) {
	key, err := rt.pickKey(ctx)
	if err != nil {
		return "", err
	}
	payload := fmt.Sprintf("%d.%s.%s", rt.r.now()+pickTicketMs, hexText(site), hexText(origin))
	if back != nil {
		payload += "." + hexText(back.url) + "." + back.nonce
	}
	return payload + "." + hmacHex(key, payload), nil
}

// ticketPattern is a picker ticket. RE2 counts to 1000 at most, so the return address, 2 to 2048 hex
// digits, is any length here and measured after.
var ticketPattern = regexp.MustCompile(`^(\d+)\.([a-f0-9]{2,512})\.([a-f0-9]{2,512})(?:\.([a-f0-9]+)\.([a-f0-9]{32}))?\.([a-f0-9]{64})$`)

// pickTarget is what a picker ticket names, or nil when it is not one this
// install signed or has run out.
func (rt *Routes) pickTarget(ctx context.Context, ticket string) (*pickTarget, error) {
	parts := ticketPattern.FindStringSubmatch(ticket)
	if parts == nil || (parts[4] != "" && (len(parts[4]) < 2 || len(parts[4]) > 2048)) || js.Number(parts[1]) < float64(rt.r.now()) {
		return nil, nil
	}
	key, err := rt.pickKey(ctx)
	if err != nil {
		return nil, err
	}
	if !constantTimeEqual(parts[6], hmacHex(key, ticket[:strings.LastIndexByte(ticket, '.')])) {
		return nil, nil
	}
	origin := unhexText(parts[3])
	if !originPattern.MatchString(origin) {
		return nil, nil
	}
	if parts[4] == "" {
		return &pickTarget{origin: origin, site: unhexText(parts[2])}, nil
	}
	back := unhexText(parts[4])
	if !pickReturnPattern.MatchString(back) || !strings.HasPrefix(back, origin+"/") {
		return nil, nil
	}
	return &pickTarget{origin: origin, site: unhexText(parts[2]), back: &pickBack{back, parts[5]}}, nil
}

// embedKey is the key embed tickets and sessions are signed with, made on first use and kept in the database for every process.
func (rt *Routes) embedKey(ctx context.Context) (string, error) {
	if err := rt.r.Init(ctx); err != nil {
		return "", err
	}
	// Written only if no other request wrote one first, so nothing signed with a key that lost goes stale.
	return rt.r.Store.SettingOrAdd(ctx, "embed-key", func() string { return randomID(32) })
}

// embedToken is an embed token that still exists, for a site that still does.
func (rt *Routes) embedToken(ctx context.Context, id string) (*TokenRow, error) {
	tokens, err := rt.r.Store.Tokens(ctx)
	if err != nil {
		return nil, err
	}
	for _, t := range tokens {
		if t.ID == id {
			if _, known := rt.r.Site(t.Site); t.Scope == "embed" && known {
				return &t, nil
			}
			return nil, nil
		}
	}
	return nil, nil
}

// embedTicket is a ticket for one load of the embedded dashboard, signed with when it runs out, a nonce, and
// the admin origin that may frame it. The nonce is kept, with the token it was made for, until the ticket is used.
func (rt *Routes) embedTicket(ctx context.Context, origin, token string) (string, int64, error) {
	now := rt.r.now()
	// Tickets nobody used are cleared as new ones are made.
	kept, err := rt.r.Store.SettingsStartingWith(ctx, "embed-ticket:")
	if err != nil {
		return "", 0, err
	}
	for _, s := range kept {
		if js.Number(strings.Split(s.Value, ".")[0]) < float64(now) {
			if err := rt.r.Store.SetSetting(ctx, s.Key, nil); err != nil {
				return "", 0, err
			}
		}
	}
	expiresAt := now + embedTicketMs
	nonce := randomID(16)
	value := fmt.Sprintf("%d.%s", expiresAt, token)
	if err := rt.r.Store.SetSetting(ctx, "embed-ticket:"+nonce, &value); err != nil {
		return "", 0, err
	}
	key, err := rt.embedKey(ctx)
	if err != nil {
		return "", 0, err
	}
	payload := fmt.Sprintf("%d.%s.%s", expiresAt, nonce, hexText(origin))
	return payload + "." + hmacHex(key, "ticket."+payload), expiresAt, nil
}

var (
	embedTicketPattern  = regexp.MustCompile(`^(\d{1,15})\.([a-f0-9]{32})\.([a-f0-9]{2,512})\.([a-f0-9]{64})$`)
	embedSessionPattern = regexp.MustCompile(`^(\d{1,15})\.([a-f0-9]{24})\.([a-f0-9]{64})$`)
)

// redeemEmbed is what a ticket this install signed names: always its origin, and its token only the first
// time it is used before it runs out. False for anything else.
func (rt *Routes) redeemEmbed(ctx context.Context, ticket string) (string, *TokenRow, bool, error) {
	parts := embedTicketPattern.FindStringSubmatch(ticket)
	if parts == nil {
		return "", nil, false, nil
	}
	key, err := rt.embedKey(ctx)
	if err != nil {
		return "", nil, false, err
	}
	if !constantTimeEqual(parts[4], hmacHex(key, "ticket."+parts[1]+"."+parts[2]+"."+parts[3])) {
		return "", nil, false, nil
	}
	origin := unhexText(parts[3])
	if !originPattern.MatchString(origin) {
		return "", nil, false, nil
	}
	// A ticket works once: it is gone before anything else is checked.
	kept, has, err := rt.r.Store.TakeSetting(ctx, "embed-ticket:"+parts[2])
	if err != nil {
		return "", nil, false, err
	}
	var token *TokenRow
	if has && js.Number(parts[1]) >= float64(rt.r.now()) {
		id := ""
		if pieces := strings.Split(kept, "."); len(pieces) > 1 {
			id = pieces[1]
		}
		if token, err = rt.embedToken(ctx, id); err != nil {
			return "", nil, false, err
		}
	}
	return origin, token, true, nil
}

// embedSession is a session for an embedded dashboard, which its page sends with every read, signed with
// when it runs out and its token.
func (rt *Routes) embedSession(ctx context.Context, token string) (string, error) {
	key, err := rt.embedKey(ctx)
	if err != nil {
		return "", err
	}
	payload := fmt.Sprintf("%d.%s", rt.r.now()+embedSessionMs, token)
	return payload + "." + hmacHex(key, "session."+payload), nil
}

// embedReader is the embed token a session this install signed was made for, while it lasts and the token still exists.
func (rt *Routes) embedReader(ctx context.Context, session string) (*TokenRow, error) {
	parts := embedSessionPattern.FindStringSubmatch(session)
	if parts == nil || js.Number(parts[1]) < float64(rt.r.now()) {
		return nil, nil
	}
	key, err := rt.embedKey(ctx)
	if err != nil {
		return nil, err
	}
	if !constantTimeEqual(parts[3], hmacHex(key, "session."+parts[1]+"."+parts[2])) {
		return nil, nil
	}
	return rt.embedToken(ctx, parts[2])
}

// trackerScript is the tracker with click rules inside, rebuilt when goals change. With ?site= it carries
// only that site's rules, so one site's visitors never see another site's domains or goals.
func (rt *Routes) trackerScript(ctx context.Context, siteID *string) (trackerScript, error) {
	key := ""
	if siteID != nil {
		key = *siteID
	}
	rt.mu.Lock()
	cached, ok := rt.trackers[key]
	rt.mu.Unlock()
	if ok && rt.r.now()-cached.at < 60_000 {
		return cached, nil
	}
	if err := rt.r.Init(ctx); err != nil {
		return trackerScript{}, err
	}
	sites := []SiteRow{}
	switch {
	case siteID != nil:
		for _, s := range rt.r.Sites() {
			if s.ID == *siteID {
				sites = append(sites, s)
			}
		}
	case rt.r.ManagedSites:
	default:
		sites = rt.r.Sites()
	}
	goals, err := rt.r.Store.Goals(ctx, "")
	if err != nil {
		return trackerScript{}, err
	}
	rules := js.Stringify(ClickRules(sites, goals))
	// With Core Web Vitals on, the build that measures them. A script for every site of an app's own install
	// has them when any of its sites does, and the others' vitals are let go when they come in.
	tracker, hash := assets.Tracker, assets.Build.TrackerHash
	for _, s := range sites {
		on, err := rt.r.Vitals(ctx, s.ID)
		if err != nil {
			return trackerScript{}, err
		}
		if on {
			tracker, hash = assets.TrackerVitals, assets.Build.TrackerVitalsHash
			break
		}
	}
	body := strings.Replace(tracker, rulesPlaceholder, rules, 1)
	script := trackerScript{body: body, etag: `"` + hash + "-" + sha256Hex(rules)[:8] + `"`, at: rt.r.now()}
	// One entry per site at most; a query naming no real site gets the empty script without filling the map.
	if siteID == nil || len(sites) > 0 {
		rt.mu.Lock()
		rt.trackers[key] = script
		rt.mu.Unlock()
	}
	return script, nil
}

func (rt *Routes) clearTrackers() {
	rt.mu.Lock()
	rt.trackers = map[string]trackerScript{}
	rt.mu.Unlock()
}

func (rt *Routes) goalWrites(c *call, path string, u *whatwg.URL) (*Response, error) {
	ctx, request := c.ctx, c.req
	if err := rt.r.Init(ctx); err != nil {
		return nil, err
	}
	site, refused := rt.querySite(u)
	if refused != nil {
		return refused, nil
	}
	existing, err := rt.r.Store.Goals(ctx, site.ID)
	if err != nil {
		return nil, err
	}
	id := ""
	var before *GoalRow
	if path != "/api/goals" {
		// An id with broken escapes is one no goal has.
		decoded, ok := decodeURIComponent(path[len("/api/goals/"):])
		if !ok {
			return Coded("Unknown goal", "unknown_goal", 404, nil), nil
		}
		id = decoded
		for i := range existing {
			if existing[i].ID == id {
				before = &existing[i]
			}
		}
		if before == nil {
			return Coded("Unknown goal", "unknown_goal", 404, nil), nil
		}
	}
	rt.clearTrackers()
	if request.Method == "DELETE" {
		if err := rt.r.Store.DeleteGoal(ctx, id); err != nil {
			return nil, err
		}
		return jsonAnswer(js.NewObject("ok", true), 200), nil
	}
	body, refusedBody := readJSON(request)
	if refusedBody != nil {
		return refusedBody, nil
	}
	goal, err := GoalFrom(body, site.ID, existing, rt.r.now(), id)
	if err != nil {
		var ge *GoalError
		if errors.As(err, &ge) {
			return refusedAnswer(err, "goal_invalid", 400), nil
		}
		return nil, err
	}
	if err := rt.r.Store.SaveGoal(ctx, goal, before); err != nil {
		return nil, err
	}
	status := 201
	if id != "" {
		status = 200
	}
	return jsonAnswer(js.NewObject("goal", goal), status), nil
}

func reportView(r ReportRow) *js.Object {
	return js.NewObject("id", r.ID, "site", r.Site, "email", r.Email, "frequency", r.Frequency, "lang", r.Lang, "lastSentAt", r.LastSentAt, "createdAt", r.CreatedAt)
}

var reportPath = regexp.MustCompile(`^/api/reports/([a-f0-9]{24})(/send)?$`)

// textOrEmpty is a JSON value as `value ?? ""` writes it in a template.
func textOrEmpty(v any) string {
	if v == nil {
		return ""
	}
	return js.String(v)
}

func (rt *Routes) mailAPI(c *call, path string, u *whatwg.URL) (*Response, error) {
	if err := rt.r.Init(c.ctx); err != nil {
		return nil, err
	}
	answer, err := rt.mailRoutes(c, path, u)
	if err != nil {
		if me := mailErrorOf(err); me != nil {
			return Coded(me.Message, me.Code, 400, me.Params), nil
		}
		return nil, err
	}
	return answer, nil
}

func (rt *Routes) mailRoutes(c *call, path string, u *whatwg.URL) (*Response, error) {
	ctx, request := c.ctx, c.req
	if path == "/api/mail" {
		switch request.Method {
		case "GET":
			return rt.mailView(c)
		case "PUT":
			body, refused := readJSON(request)
			if refused != nil {
				return refused, nil
			}
			if err := rt.r.SaveMailSettings(ctx, body); err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("ok", true), 200), nil
		case "DELETE":
			if err := rt.r.SaveMailSettings(ctx, nil); err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("ok", true), 200), nil
		}
		return Coded("Method not allowed", "method_not_allowed", 405, nil), nil
	}
	if path == "/api/mail/test" && request.Method == "POST" {
		body, refused := readJSON(request)
		if refused != nil {
			return refused, nil
		}
		to := jsTrim(field(body, "to"))
		if !emailPattern.MatchString(to) {
			return Coded("Enter an email address to send the test to", "test_email", 400, nil), nil
		}
		settings, err := rt.r.MailSettings(ctx)
		if err != nil {
			return nil, err
		}
		if settings == nil {
			return Coded("Set up a mail service first", "mail_unset", 400, nil), nil
		}
		// One test a minute through each mail service, as samples are held, so the button cannot flood an inbox
		// or use up a service's quota; one just set up can be tried at once.
		tested := "test:" + textOrEmpty(settings.Value("source")) + ":" + textOrEmpty(settings.Value("service"))
		at := rt.r.now()
		rt.mu.Lock()
		before, sent := rt.sampleSent[tested]
		if sent && at-before < 60_000 {
			rt.mu.Unlock()
			return Coded("A test went out a moment ago. Wait a minute and try again.", "test_soon", 429, nil), nil
		}
		// Tests belong to no site, so the install's own hour counts them.
		release := rt.takeMail("test", at)
		if release == nil {
			rt.mu.Unlock()
			return mailHourly(), nil
		}
		// The minute is taken before the test goes out, so of tests asked for at once only one is sent.
		rt.sampleSent[tested] = at
		rt.mu.Unlock()
		lang := "en"
		if v, ok := body.Get("lang"); ok && v != nil {
			lang = js.String(v)
		}
		tr := NewTranslator(lang)
		name := mailServiceName(js.String(settings.Value("service")))
		if settings.Value("source") == "app" {
			name = js.String(settings.Value("via"))
		}
		text := tr.T("email.test.body", Vars{"service": name})
		if err := rt.r.SendMail(ctx, MailMessage{To: to, Subject: tr.T("email.test.subject", nil), Text: text, HTML: emailLogo(firstNonEmpty(rt.origin, u.Origin())+rt.base) + `<p style="font-family:sans-serif;font-size:15px">` + escapeHTML(text) + `</p>`}); err != nil {
			// Given back when it failed, so a test can be tried again as soon as the setting is fixed.
			rt.mu.Lock()
			if rt.sampleSent[tested] == at {
				if sent {
					rt.sampleSent[tested] = before
				} else {
					delete(rt.sampleSent, tested)
				}
			}
			rt.mu.Unlock()
			release()
			return nil, err
		}
		return jsonAnswer(js.NewObject("ok", true), 200), nil
	}

	site, refused := rt.querySite(u)
	if refused != nil {
		return refused, nil
	}
	if path == "/api/reports" {
		if request.Method == "GET" {
			reports, err := rt.r.Store.Reports(ctx, site.ID)
			if err != nil {
				return nil, err
			}
			views := []any{}
			for _, r := range reports {
				views = append(views, reportView(r))
			}
			return jsonAnswer(js.NewObject("reports", views, "languages", Languages()), 200), nil
		}
		if request.Method == "POST" {
			body, refused := readJSON(request)
			if refused != nil {
				return refused, nil
			}
			email := lower(jsTrim(field(body, "email")))
			if !emailPattern.MatchString(email) {
				return Coded("Enter an email address", "email_invalid", 400, nil), nil
			}
			frequency := "weekly"
			if body.Value("frequency") == "monthly" {
				frequency = "monthly"
			}
			existing, err := rt.r.Store.Reports(ctx, site.ID)
			if err != nil {
				return nil, err
			}
			for _, r := range existing {
				if r.Email == email && r.Frequency == frequency {
					return Coded(email+" already gets the "+frequency+" report", "report_exists", 400, params("email", email)), nil
				}
			}
			if len(existing) >= 50 {
				return Coded("A site can send to at most 50 addresses", "report_limit", 400, nil), nil
			}
			// Links in the email point back to the configured address, or else to this dashboard at the address
			// the request came to. An address in the body is never used, so whoever adds a report cannot point
			// its links somewhere else. A report made from a hub needs the configured address, where its
			// unsubscribe link answers, since the Host its request names is the hub's to choose.
			if rt.restricted(c) && rt.origin == "" {
				return originNeeded(), nil
			}
			home := firstNonEmpty(rt.origin, u.Origin()) + rt.base
			// A period already due counts as sent, so a report added mid-week first goes out on the next Monday, as the form says.
			now := rt.r.now()
			due := LastPeriod(frequency, now, site.Timezone)
			lang := "en"
			if l := js.String(undefinedIfMissing(body, "lang", body.Value("lang"))); contains(Languages(), l) {
				lang = l
			}
			last := ""
			if now >= due.DueAt {
				last = due.Key
			}
			report := ReportRow{ID: randomID(12), Site: site.ID, Email: email, Frequency: frequency, Lang: lang, Token: randomID(16), Origin: home, LastPeriod: last, CreatedAt: now}
			if err := rt.r.Store.InsertReport(ctx, report); err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("report", reportView(report)), 201), nil
		}
		return Coded("Method not allowed", "method_not_allowed", 405, nil), nil
	}
	m := reportPath.FindStringSubmatch(path)
	var report *ReportRow
	if m != nil {
		var err error
		if report, err = rt.r.Store.ReportBy(ctx, "id", m[1]); err != nil {
			return nil, err
		}
	}
	if report == nil || report.Site != site.ID {
		return Coded("Unknown report", "unknown_report", 404, nil), nil
	}
	if m[2] != "" && request.Method == "POST" {
		// A sample at most once a minute per site, so the send button cannot be used to flood an inbox, and adding
		// reports again, or deleting one and adding it back, does not start a new count. A hub sends one every ten
		// minutes for the whole site.
		key, wait := "sample:"+site.ID, int64(60_000)
		if c.managed != nil {
			key, wait = "site:"+site.ID, 600_000
		}
		rt.mu.Lock()
		last, sent := rt.sampleSent[key]
		if sent && rt.r.now()-last < wait {
			rt.mu.Unlock()
			if c.managed != nil {
				return Coded("A connected hub can send one sample every ten minutes. Wait a few minutes and try again.", "sample_soon_hub", 429, nil), nil
			}
			return Coded("A sample went out a moment ago. Wait a minute and try again.", "sample_soon", 429, nil), nil
		}
		if rt.takeMail("site:"+site.ID, rt.r.now()) == nil {
			rt.mu.Unlock()
			return mailHourly(), nil
		}
		rt.sampleSent[key] = rt.r.now()
		rt.mu.Unlock()
		if err := rt.r.DeliverReport(ctx, *report, site, nil); err != nil {
			return nil, err
		}
		return jsonAnswer(js.NewObject("ok", true), 200), nil
	}
	if m[2] == "" && request.Method == "DELETE" {
		if err := rt.r.Store.DeleteReport(ctx, report.ID); err != nil {
			return nil, err
		}
		return jsonAnswer(js.NewObject("ok", true), 200), nil
	}
	return Coded("Method not allowed", "method_not_allowed", 405, nil), nil
}

var reportToken = regexp.MustCompile(`^[a-f0-9]{32}$`)

// unsubscribePage is a plain page for unsubscribing: a button, so a link scanner opening the URL changes nothing.
func (rt *Routes) unsubscribePage(ctx context.Context, request *Request, token string) (*Response, error) {
	if err := rt.r.Init(ctx); err != nil {
		return nil, err
	}
	var report *ReportRow
	if reportToken.MatchString(token) {
		var err error
		if report, err = rt.r.Store.ReportBy(ctx, "token", token); err != nil {
			return nil, err
		}
	}
	var site SiteRow
	found := false
	if report != nil {
		site, found = rt.r.Site(report.Site)
	}
	lang := "en"
	if report != nil {
		lang = report.Lang
	}
	tr := NewTranslator(lang)
	page := func(body string, status int) *Response { return smallPage(tr.Lang, body, status) }
	if !found {
		return page("<h1>"+escapeHTML(tr.T("email.unsub.goneTitle", nil))+"</h1><p>"+escapeHTML(tr.T("email.unsub.gone", nil))+"</p>", 404), nil
	}
	if request.Method == "POST" {
		if err := rt.r.Store.DeleteReport(ctx, report.ID); err != nil {
			return nil, err
		}
		return page("<h1>"+escapeHTML(tr.T("email.unsub.doneTitle", nil))+"</h1><p>"+escapeHTML(tr.T("email.unsub.done", Vars{"site": site.Name, "email": report.Email}))+"</p>", 200), nil
	}
	return page("<h1>"+escapeHTML(tr.T("email.unsub.title", Vars{"site": site.Name}))+"</h1><p>"+escapeHTML(tr.T("email.unsub.body", Vars{"email": report.Email}))+`</p><form method="post"><button type="submit">`+escapeHTML(tr.T("email.unsubscribe", nil))+"</button></form>", 200), nil
}

func (rt *Routes) sharesAPI(c *call, path string, u *whatwg.URL) (*Response, error) {
	ctx, request := c.ctx, c.req
	if err := rt.r.Init(ctx); err != nil {
		return nil, err
	}
	site, refused := rt.querySite(u)
	if refused != nil {
		return refused, nil
	}
	view := func(share ShareRow) *js.Object {
		o := js.ToValue(share).(*js.Object)
		o.Set("path", rt.base+"/share/"+share.ID)
		return o
	}
	if path == "/api/shares" {
		if request.Method == "GET" {
			shares, err := rt.r.Store.Shares(ctx, site.ID)
			if err != nil {
				return nil, err
			}
			views := []any{}
			for _, s := range shares {
				views = append(views, view(s))
			}
			return jsonAnswer(js.NewObject("shares", views), 200), nil
		}
		if request.Method == "POST" {
			body, refused := readJSON(request)
			if refused != nil {
				return refused, nil
			}
			share := ShareRow{ID: randomID(16), Site: site.ID, Name: head16(jsTrim(field(body, "name")), 100), CreatedAt: rt.r.now()}
			if err := rt.r.Store.InsertShare(ctx, share); err != nil {
				return nil, err
			}
			return jsonAnswer(js.NewObject("share", view(share)), 201), nil
		}
		return Coded("Method not allowed", "method_not_allowed", 405, nil), nil
	}
	id, ok := decodeURIComponent(path[len("/api/shares/"):])
	if !ok {
		return Coded("Unknown share", "unknown_share", 404, nil), nil
	}
	var share *ShareRow
	if shareID.MatchString(id) {
		var err error
		if share, err = rt.r.Store.ShareByID(ctx, id); err != nil {
			return nil, err
		}
	}
	if share == nil || share.Site != site.ID {
		return Coded("Unknown share", "unknown_share", 404, nil), nil
	}
	if request.Method == "PATCH" {
		body, refused := readJSON(request)
		if refused != nil {
			return refused, nil
		}
		name := head16(jsTrim(field(body, "name")), 100)
		if err := rt.r.Store.RenameShare(ctx, share.ID, name); err != nil {
			return nil, err
		}
		renamed := *share
		renamed.Name = name
		return jsonAnswer(js.NewObject("share", view(renamed)), 200), nil
	}
	if request.Method == "DELETE" {
		if err := rt.r.Store.DeleteShare(ctx, share.ID); err != nil {
			return nil, err
		}
		return jsonAnswer(js.NewObject("ok", true), 200), nil
	}
	return Coded("Method not allowed", "method_not_allowed", 405, nil), nil
}

// linkCheckBytes is the most of a link domain's answer read, which is a few words.
const linkCheckBytes = 16 << 10

// viewerDaily is how many questions each viewer may ask the assistant a day, as an owner set it.
func (rt *Routes) viewerDaily(ctx context.Context) (float64, error) {
	saved, ok, err := rt.r.Store.Setting(ctx, "assistant-viewer-daily")
	if err != nil || !ok {
		return viewerDailyDefault, err
	}
	return js.Number(saved), nil
}

// askTurn counts a question to the assistant, which spends the owner's AI
// credit, or refuses it: past thirty an hour or two at once for anyone, and
// past the owner's daily number for a viewer. Returns how to finish.
func (rt *Routes) askTurn(ctx context.Context, who string, owner bool) (*Response, func(), error) {
	now := rt.r.now()
	// The check and the count happen together, so questions asked at once
	// cannot all pass the check before any of them is counted.
	rt.mu.Lock()
	mine, ok := rt.asked[who]
	if !ok {
		mine = &askCount{}
	}
	kept := []int64{}
	for _, at := range mine.at {
		if now-at < 3_600_000 {
			kept = append(kept, at)
		}
	}
	mine.at = kept
	if len(mine.at) >= askPerHour || mine.open >= askAtOnce {
		rt.mu.Unlock()
		return Coded("You have asked a lot in a short time. Wait a little and ask again.", "assistant_soon", 429, nil), nil, nil
	}
	mine.at = append(mine.at, now)
	mine.open++
	rt.asked[who] = mine
	// People who stopped asking are dropped, so the map holds only the last hour's.
	if len(rt.asked) > 1000 {
		for key, value := range rt.asked {
			recent := false
			for _, at := range value.at {
				if now-at < 3_600_000 {
					recent = true
				}
			}
			if value.open == 0 && !recent {
				delete(rt.asked, key)
			}
		}
	}
	rt.mu.Unlock()
	finish := func() {
		rt.mu.Lock()
		mine.open--
		rt.mu.Unlock()
	}
	if owner {
		return nil, finish, nil
	}
	refused, err := rt.viewerAsked(ctx, who, now)
	if refused != nil || err != nil {
		// A question that was not asked gives its place back.
		rt.mu.Lock()
		mine.open--
		for i := len(mine.at) - 1; i >= 0; i-- {
			if mine.at[i] == now {
				mine.at = append(mine.at[:i], mine.at[i+1:]...)
				break
			}
		}
		rt.mu.Unlock()
		return refused, nil, err
	}
	return nil, finish, nil
}

// viewerAsked counts a viewer's question against the owner's daily number,
// or refuses it. The count is the viewer's own row for the day, and it only
// ever moves from the number read to the next one, so questions asked at once,
// here or by any process on the database, each count once.
func (rt *Routes) viewerAsked(ctx context.Context, who string, now int64) (*Response, error) {
	limit, err := rt.viewerDaily(ctx)
	if err != nil {
		return nil, err
	}
	refusal := func() *Response {
		l := js.FormatNumber(limit)
		return Coded("Viewers can ask "+l+" questions a day. Ask again tomorrow.", "assistant_daily", 429, params("limit", l))
	}
	if limit < 1 {
		return refusal(), nil
	}
	prefix := "assistant-asked:" + js.ISOString(now)[:10] + ":"
	key := prefix + who
	for range 20 {
		seen, has, err := rt.r.Store.Setting(ctx, key)
		if err != nil {
			return nil, err
		}
		if !has {
			added, err := rt.r.Store.AddSetting(ctx, key, "1")
			if err != nil {
				return nil, err
			}
			if !added {
				continue
			}
			// A viewer's first question of the day clears the days before.
			old, err := rt.r.Store.SettingsStartingWith(ctx, "assistant-asked:")
			if err != nil {
				return nil, err
			}
			for _, s := range old {
				if !strings.HasPrefix(s.Key, prefix) {
					if err := rt.r.Store.SetSetting(ctx, s.Key, nil); err != nil {
						return nil, err
					}
				}
			}
			return nil, nil
		}
		if js.Number(seen) >= limit {
			return refusal(), nil
		}
		swapped, err := rt.r.Store.SwapSetting(ctx, key, seen, js.FormatNumber(js.Number(seen)+1))
		if err != nil {
			return nil, err
		}
		if swapped {
			return nil, nil
		}
	}
	return Coded("You have asked a lot in a short time. Wait a little and ask again.", "assistant_soon", 429, nil), nil
}

var tokenPath = regexp.MustCompile(`^/api/tokens/([a-f0-9]{24})$`)

func tokenView(t TokenRow) *js.Object {
	return js.NewObject("id", t.ID, "name", t.Name, "site", t.Site, "scope", t.Scope, "hint", t.Hint, "createdAt", t.CreatedAt, "lastUsedAt", t.LastUsedAt)
}

// ownTokens are the tokens the account behind a request made: none when nothing notes who made what.
func (rt *Routes) ownTokens(c *call) (map[string]bool, error) {
	by := ""
	if rt.accountOf != nil {
		by = rt.accountOf(c.ctx, c.req)
	}
	if by == "" || rt.tokensOf == nil {
		return map[string]bool{}, nil
	}
	return rt.tokensOf(c.ctx, by)
}

func (rt *Routes) tokensAPI(c *call, path string) (*Response, error) {
	ctx, request := c.ctx, c.req
	if err := rt.r.Init(ctx); err != nil {
		return nil, err
	}
	// A member makes tokens like anyone who manages sites, but sees and revokes only the ones they made.
	var mine map[string]bool
	if c.member {
		var err error
		if mine, err = rt.ownTokens(c); err != nil {
			return nil, err
		}
	}
	if path == "/api/tokens" && request.Method == "GET" {
		tokens, err := rt.r.Store.Tokens(ctx)
		if err != nil {
			return nil, err
		}
		views := []any{}
		for _, t := range tokens {
			if mine == nil || mine[t.ID] {
				views = append(views, tokenView(t))
			}
		}
		return jsonAnswer(js.NewObject("tokens", views), 200), nil
	}
	if path == "/api/tokens" && request.Method == "POST" {
		body, refused := readJSON(request)
		if refused != nil {
			return refused, nil
		}
		name := head16(jsTrim(field(body, "name")), 100)
		if name == "" {
			return Coded("Name the token", "token_name", 400, nil), nil
		}
		site := field(body, "site")
		if _, ok := rt.r.Site(site); site != "" && !ok {
			return Coded("Unknown site", "unknown_site", 404, nil), nil
		}
		scope := "read"
		if v := body.Value("scope"); v == "manage" || v == "embed" {
			scope = v.(string)
		}
		// A token that changes every site is as strong as an admin over them, so only the owner or an admin makes one.
		if scope == "manage" && site == "" && (c.member || rt.restricted(c)) {
			return Coded("Only the owner or an admin can make a token that changes every site", "token_all_sites", 403, nil), nil
		}
		if scope == "embed" && site == "" {
			return Coded("A dashboard key is for one site. Pick the site.", "embed_site", 400, nil), nil
		}
		secret := tokenPrefix + randomID(20)
		row := TokenRow{ID: randomID(12), Name: name, Site: site, Scope: scope, Hash: sha256Hex(secret), Hint: secret[len(secret)-4:], CreatedAt: rt.r.now()}
		if err := rt.r.Store.InsertToken(ctx, row); err != nil {
			return nil, err
		}
		by := ""
		if rt.accountOf != nil {
			by = rt.accountOf(ctx, request)
		}
		if by != "" && rt.tokenMade != nil && !rt.tokenMade(ctx, row, by) {
			if _, err := rt.r.Store.DeleteToken(ctx, row.ID); err != nil {
				return nil, err
			}
			return denied(canReadOnly), nil
		}
		// The only time the token is ever shown.
		return jsonAnswer(js.NewObject("token", tokenView(row), "secret", secret), 201), nil
	}
	if m := tokenPath.FindStringSubmatch(path); m != nil && request.Method == "DELETE" {
		if mine != nil && !mine[m[1]] {
			return Coded("Unknown token", "unknown_token", 404, nil), nil
		}
		ok, err := rt.r.Store.DeleteToken(ctx, m[1])
		if err != nil {
			return nil, err
		}
		if ok {
			return jsonAnswer(js.NewObject("ok", true), 200), nil
		}
		return Coded("Unknown token", "unknown_token", 404, nil), nil
	}
	return Coded("Not found", "not_found", 404, nil), nil
}

// adminOnly are the controls a member cannot change: the mail service and
// its keys, the assistant's settings, a site's agents key, and deleting a site.
func adminOnly(path, method string) bool {
	return (path == "/api/mail" && (method == "PUT" || method == "DELETE")) ||
		(path == "/api/assistant" && (method == "PUT" || method == "DELETE")) ||
		(path == "/api/assistant/limits" && method == "PUT") ||
		(path == "/api/assistant/models" && method == "POST") ||
		(path == "/api/observe-key/new" && method == "POST") ||
		(manageSite.MatchString(path) && method == "DELETE")
}
