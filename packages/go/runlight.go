package runlight

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"os"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"runlight.sh/go/internal/assets"
	"runlight.sh/go/internal/assistant"
	"runlight.sh/go/internal/js"
	"runlight.sh/go/internal/mail"
	"runlight.sh/go/internal/web"
	"runlight.sh/go/internal/whatwg"
)

// Request is an incoming request, shaped like the Fetch API's: an absolute
// URL, a method, headers, a body, and the address it came from.
type Request = web.Request

// Response is an answer, shaped like the Fetch API's.
type Response = web.Response

// Headers are request or response headers, matched without regard to case.
type Headers = web.Headers

// Fetcher makes outgoing requests, the stand-in for fetch(). Every
// request Runlight makes to another server goes through the one in Options.
type Fetcher = web.Fetcher

// FetchInit is what a Fetcher is asked to do.
type FetchInit = web.FetchInit

// SiteOptions describe one site set in code.
type SiteOptions struct {
	// ID is stable and stored with every row. "" is "default" for the first site.
	ID string `json:"id,omitempty"`
	// Name defaults to the first hostname, else "My site".
	Name string `json:"name,omitempty"`
	// Hostnames belong to this site, without www. With one site, none means
	// any hostname. With several, each site needs at least one.
	Hostnames []string `json:"hostnames,omitempty"`
	// Timezone is an IANA timezone for reports, such as "Europe/London". "" is UTC.
	Timezone string `json:"timezone,omitempty"`
}

// Options configure a Runlight.
type Options struct {
	Store *Store
	// Site is the site this install counts. Ignored when Sites is given.
	Site *SiteOptions
	// Sites are several sites in one install, told apart by hostname.
	Sites []SiteOptions
	// ManagedSites keeps sites in the database, added, changed, and deleted
	// in the dashboard, as the standalone server does. Site and Sites are ignored.
	ManagedSites bool
	// Geo looks up a location for an IP when the platform sends no location headers.
	Geo GeoLookup
	// IgnoreProxy reads only the connection's address, for an app nothing
	// sits in front of. Otherwise the client IP comes from forwarding
	// headers: the last X-Forwarded-For entry, which the nearest proxy
	// wrote, then X-Real-IP, then CF-Connecting-IP. Left at the default,
	// the headers count only on a connection from this computer or a
	// private network, where proxies and load balancers connect from, so a
	// client that reaches the app straight from the internet cannot choose
	// its own address.
	IgnoreProxy bool
	// ProxyHeader names the one forwarding header to read, from anywhere,
	// such as "cf-connecting-ip" behind Cloudflare and another proxy.
	ProxyHeader string
	// TrustProxy reads the default forwarding headers from anywhere, for a
	// CDN that connects from public addresses.
	TrustProxy bool
	// LinkPath is where short links on the app's own domain live, as
	// {LinkPath}/{slug}. "" is "/go".
	LinkPath string
	// Mail is how email reports, invites, and sign-in links are sent: a mail
	// service in code, such as {"service": "resend", "apiKey": ..., "from": ...},
	// which the dashboard shows and cannot change. For a mailer of the app's
	// own, AppMailer takes its place. Without either, the service is set up
	// in Settings.
	Mail *js.Object
	// AppMailer is a mailer of the app's own, such as a CMS's, in place of
	// Mail. It is a default: a service saved in the dashboard takes its
	// place, and removing that service goes back to it.
	AppMailer *AppMailer
	// MailServices are the ids of the mail services Settings offers and
	// saves, such as every service but "smtp" in an app that cannot keep
	// connections of its own open. nil offers every service; an empty list
	// offers none. A service saved earlier that is not in the list counts as
	// none, so the app's mailer, if there is one, sends instead.
	MailServices []string
	// Secret encrypts the keys kept in the database. nil reads the
	// RUNLIGHT_SECRET environment variable, then RUNLIGHT_TOKEN.
	Secret *string
	// RateLimit is tracker requests allowed per visitor address per minute,
	// counted in memory by each process. nil is 120; 0 or less turns the limit off.
	RateLimit *int
	// Now is the clock, in epoch milliseconds, for tests.
	Now func() int64
	// Fetcher makes every outgoing request. nil is a net/http one.
	Fetcher Fetcher
	// LocalInstalls lets a connected install be at http://localhost or
	// http://127.0.0.1, for trying a hub and an app on one machine. Default
	// false: otherwise anyone who can add a site could have this server ask
	// services on its own machine, so other installs must be public https
	// addresses.
	LocalInstalls bool
	// UpdateAgentRanges downloads the address lists AI companies publish, at
	// most once a day during the scheduled check, so requests that name an
	// agent are checked against current addresses. Default false: the lists
	// that came with this version are used, and Runlight makes no requests of
	// its own for them.
	UpdateAgentRanges bool
	// Logf reports what goes wrong where nothing can answer for it. nil logs to standard error.
	Logf func(format string, args ...any)
}

// Remote is another Runlight install a site is read from: its address, its
// token there, and its own id for the site.
type Remote struct {
	URL       string   `json:"url"`
	Token     string   `json:"token"`
	Site      string   `json:"site"`
	Hostnames []string `json:"hostnames"`
	// Scope is manage when the token may change the site's settings there; older connections read only.
	Scope string `json:"scope,omitempty"`
}

// RemoteInfo is what a connected install last said about its site, and
// whether it answered this server at all.
type RemoteInfo struct {
	LastSeen *int64
	// RetentionMonths is unknown (Known false) while the install cannot be reached.
	RetentionMonths      *int64
	RetentionMonthsKnown bool
	// PrivacySignals is whether the install drops hits that ask not to be tracked; nil when it does not say.
	PrivacySignals *bool
	// Vitals is whether the install measures Core Web Vitals for the site; nil when it does not say.
	Vitals *bool
	// Connection is ok, refused, or unreachable.
	Connection string
	at         int64
}

// LinkDomainCheck is a path on every link domain that answers when the
// domain reaches this Runlight.
const LinkDomainCheck = "/.well-known/runlight-link-domain"

// rollupVersion is raised whenever what a rolled-up day holds changes.
const rollupVersion = 3

// rollupBatch is days of rollups built per site in one scheduled check.
const rollupBatch = 10

// remoteMaxBytes is the most a connected install's list of sites may weigh.
const remoteMaxBytes = 2 * 1024 * 1024

// meteredRollupBatch is fewer days a check on a database that caps statements per request.
const meteredRollupBatch = 4

const rollupDelayMs = 2 * 3_600_000

// RetentionMonths are the choices for how long a site keeps its visits.
var RetentionMonths = []int64{6, 12, 24, 36, 60}

// SessionIdleMs is thirty minutes without a request, which ends a session.
const SessionIdleMs = 30 * 60 * 1000

var siteID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func siteRow(options SiteOptions, index int) (SiteRow, error) {
	timezone := options.Timezone
	if timezone == "" {
		timezone = "UTC"
	}
	if !IsTimezone(timezone) {
		return SiteRow{}, fmt.Errorf("Runlight: unknown timezone %q", timezone)
	}
	id := options.ID
	if id == "" && index == 0 {
		id = "default"
	}
	if id == "" || !siteID.MatchString(id) {
		return SiteRow{}, fmt.Errorf("Runlight: site id %q must be letters, digits, dots, dashes, or underscores", id)
	}
	name := options.Name
	if name == "" {
		name = "My site"
		if len(options.Hostnames) > 0 {
			name = options.Hostnames[0]
		}
	}
	hostnames := []string{}
	for _, h := range options.Hostnames {
		hostnames = append(hostnames, StripWww(h))
	}
	return SiteRow{ID: id, Name: name, Hostnames: hostnames, Timezone: timezone}, nil
}

// envValue is an environment variable, trimmed, and false when it is empty.
func envValue(name string) (string, bool) {
	v := strings.TrimSpace(os.Getenv(name))
	return v, v != ""
}

// shortestSecret is the shortest a secret or token can be without being worth guessing.
const shortestSecret = 32

var (
	warnedMu    sync.Mutex
	warnedShort = map[string]bool{}
)

// warnIfShort says once a process, for each of the secret and the token, when one is short enough to guess.
// Runlight still runs, since refusing would stop an install that ran before this was checked.
func warnIfShort(logf func(format string, args ...any), name, value string) {
	if value == "" || js.Length16(value) >= shortestSecret {
		return
	}
	warnedMu.Lock()
	said := warnedShort[name]
	warnedShort[name] = true
	warnedMu.Unlock()
	if said {
		return
	}
	does := "Anyone who guesses it has the whole API"
	if name == "secret" {
		does = "It signs every session and encrypts the saved mail and assistant keys"
	}
	logf("Runlight: the %s is only %d characters long. %s. Use %d or more random characters, such as the output of: openssl rand -hex 32", name, js.Length16(value), does, shortestSecret)
}

// SettingsError is a setting refused, such as a site's domain or the
// assistant's service, as a code the dashboard says in its own words.
type SettingsError struct{ CodedError }

func (*SettingsError) isRangeError() {}

func settingsError(message, code string, params ...string) error {
	return &SettingsError{coded(message, code, params...)}
}

// emailPattern is what passes for an email address: something@somewhere.tld,
// with no spaces, quotes, or angle brackets.
var emailPattern = emailMatcher{regexp.MustCompile(`^[^\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}@<>"]+@[^\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}@<>"]+\.[^\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}@<>"]+$`)}

// EmailMax is the longest an address is read: no real one is longer.
const EmailMax = 320

type emailMatcher struct{ pattern *regexp.Regexp }

// MatchString reports whether a value passes for an email address; anything over EmailMax is refused before the pattern reads it.
func (m emailMatcher) MatchString(value string) bool {
	return len16(value) <= EmailMax && m.pattern.MatchString(value)
}

type salts struct {
	day       string
	today     string
	yesterday string
	hasYest   bool
}

// Runlight is one install: its store, its sites, and everything that
// records and reads visits.
type Runlight struct {
	// Store keeps the tables.
	Store *Store
	// ManagedSites says sites are managed in the dashboard.
	ManagedSites bool
	// Links creates, changes, deletes, and imports short links.
	Links *Links
	// LinkPath is where links on the app's own domain are served, such as "/go".
	LinkPath string
	// Secret encrypts the keys kept in the database; "" (HasSecret false)
	// leaves them readable, and the dashboard says so.
	Secret    string
	HasSecret bool
	// LocalInstalls says a connected install may be on this machine, at http://localhost or http://127.0.0.1.
	LocalInstalls bool

	now     func() int64
	fetcher Fetcher
	logf    func(format string, args ...any)
	geo     GeoLookup
	trust   string // "" none, "*" the defaults, or one header's name
	limit   *rateLimit
	// fetchLimit is AI agent fetches allowed per address per minute, ten times the tracker's limit, since a crawler reads fast.
	fetchLimit *rateLimit
	mailCode   *js.Object
	appMailer  *AppMailer
	readyMu    sync.Mutex
	ready      bool
	initing    *initRun
	checkMu    sync.Mutex
	checking   *checkRun
	pruneMu    sync.Mutex
	turnsMu    sync.Mutex
	turns      map[string]*turn
	optimized  int64
	// freshenedAt is when statistics were last checked for staleness, which reports do at most hourly.
	freshenedAt int64
	freshenMu   sync.Mutex
	// mailServices are the mail services Settings offers and saves, in the order of mail.Services.
	mailServices []mail.Service
	// trustPrivate is true when the trust was left at its default, which believes forwarding headers only
	// from a private address.
	trustPrivate bool
	// warnDirect is true until a public address has sent forwarding headers
	// that the default trust did not believe, and been warned about once.
	warnDirect atomic.Bool
	// observing counts AI agent fetches the Observer is still recording.
	observing         atomic.Int32
	updateAgentRanges bool
	// agentRanges is the agents' address lists in use: downloaded ones from the database when there are
	// any, else those that came with this version.
	agentRanges atomic.Pointer[rangeLists]

	// busy counts work running after the answer, which Idle waits for. A
	// WaitGroup cannot take an Add while a Wait is going on, and requests
	// start work at any time.
	busyMu   sync.Mutex
	busyDone *sync.Cond
	busy     int

	mu          sync.Mutex
	configured  []SiteRow
	overrides   map[string]*js.Object
	remotes     map[string]Remote
	remoteOrder []string
	remoteSeen  map[string]RemoteInfo
	signals     map[string]signalSetting
	vitals      map[string]signalSetting
	routeBases  map[string]bool
	linkDomains *linkDomainCache
	salts       map[string]salts
}

type linkDomainCache struct {
	at      int64
	domains map[string]bool
	// failed says the database could not be read, so these are the domains known before, kept a few seconds.
	failed bool
}

// linkDomainsFailedMs is how long a failed read of the link domains is remembered before the database is asked again.
const linkDomainsFailedMs = 5_000

// initRun is init under way, which every caller waits on rather than starting another.
type initRun struct {
	done chan struct{}
	err  error
}

type checkRun struct {
	done   chan struct{}
	result CheckResult
	err    error
}

type turn struct {
	mu    sync.Mutex
	users int
}

// trackerWait is the longest a tracker hit waits for the tables while another process creates or upgrades them.
var trackerWait = 10 * time.Second

// New makes a Runlight.
func New(options Options) (*Runlight, error) {
	if options.Store == nil {
		return nil, errors.New(`Runlight: pass a store, such as runlight.NewStore(runlight.SQLite(db))`)
	}
	r := &Runlight{
		Store:             options.Store,
		ManagedSites:      options.ManagedSites,
		LocalInstalls:     options.LocalInstalls,
		updateAgentRanges: options.UpdateAgentRanges,
		now:               options.Now,
		fetcher:           options.Fetcher,
		logf:              options.Logf,
		geo:               options.Geo,
		mailCode:          options.Mail,
		appMailer:         options.AppMailer,
		turns:             map[string]*turn{},
		overrides:         map[string]*js.Object{},
		remotes:           map[string]Remote{},
		remoteSeen:        map[string]RemoteInfo{},
		signals:           map[string]signalSetting{},
		vitals:            map[string]signalSetting{},
		routeBases:        map[string]bool{},
		salts:             map[string]salts{},
	}
	if r.now == nil {
		r.now = func() int64 { return time.Now().UnixMilli() }
	}
	if r.fetcher == nil {
		r.fetcher = web.HTTPFetcher{}
	}
	r.agentRanges.Store(&bundledRanges)
	if r.logf == nil {
		logger := log.New(os.Stderr, "", 0)
		r.logf = logger.Printf
	}
	var configured []SiteOptions
	if !r.ManagedSites {
		switch {
		case len(options.Sites) > 0:
			configured = options.Sites
		case options.Site != nil:
			configured = []SiteOptions{*options.Site}
		default:
			configured = []SiteOptions{{}}
		}
	}
	r.configured = []SiteRow{}
	seen := map[string]bool{}
	for i, s := range configured {
		row, err := siteRow(s, i)
		if err != nil {
			return nil, err
		}
		r.configured = append(r.configured, row)
		seen[row.ID] = true
	}
	if len(r.configured) > 1 {
		for _, site := range r.configured {
			if len(site.Hostnames) == 0 {
				return nil, errors.New("Runlight: with several sites, give each one its hostnames")
			}
		}
	}
	if len(seen) != len(r.configured) {
		return nil, errors.New("Runlight: two sites share an id")
	}
	switch {
	case options.IgnoreProxy:
		r.trust = ""
	case options.ProxyHeader != "":
		r.trust = strings.ToLower(options.ProxyHeader)
	default:
		r.trust = "*"
		r.trustPrivate = !options.TrustProxy
		r.warnDirect.Store(r.trustPrivate)
	}
	perMinute := 120
	if options.RateLimit != nil {
		perMinute = *options.RateLimit
	}
	// 0, or anything that is not a positive number, means no limit, never a limit of nothing.
	if perMinute > 0 {
		r.limit = newRateLimit(perMinute, r.now)
		r.fetchLimit = newRateLimit(perMinute*10, r.now)
	}
	if app := r.appMailer; app != nil {
		switch {
		case r.mailCode != nil:
			return nil, errors.New("Runlight: pass Mail or AppMailer, not both")
		case app.Send == nil:
			return nil, errors.New("Runlight: the app's mailer needs a Send function")
		case !emailPattern.MatchString(app.From):
			return nil, errors.New("Runlight: the app's mailer needs a from address, like reports@example.com")
		}
		copied := *app
		r.appMailer = &copied
	}
	for _, id := range options.MailServices {
		if mailService(id) == nil {
			return nil, fmt.Errorf(`Runlight: MailServices names "%s", which is not a mail service`, id)
		}
	}
	r.mailServices = mail.Services
	if options.MailServices != nil {
		r.mailServices = []mail.Service{}
		for _, s := range mail.Services {
			if slices.Contains(options.MailServices, s.ID) {
				r.mailServices = append(r.mailServices, s)
			}
		}
	}
	r.Links = &Links{r: r}
	r.LinkPath = "/" + strings.Trim(firstNonEmpty(options.LinkPath, "/go"), "/")
	if options.Secret != nil {
		r.Secret, r.HasSecret = *options.Secret, true
	} else if v, ok := envValue("RUNLIGHT_SECRET"); ok {
		r.Secret, r.HasSecret = v, true
	} else if v, ok := envValue("RUNLIGHT_TOKEN"); ok {
		r.Secret, r.HasSecret = v, true
	}
	warnIfShort(r.logf, "secret", r.Secret)
	return r, nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// Now is the clock, in epoch milliseconds.
func (r *Runlight) Now() int64 { return r.now() }

// freshenStatistics gathers planner statistics again if the events have
// outgrown them, at most once an hour, so an app that never runs the
// scheduled check still reads its reports with statistics that fit its data.
func (r *Runlight) freshenStatistics(ctx context.Context) {
	r.freshenMu.Lock()
	due := r.now()-r.freshenedAt >= 3_600_000
	if due {
		r.freshenedAt = r.now()
	}
	r.freshenMu.Unlock()
	if due {
		r.Store.Optimize(ctx, true)
	}
}

// Fetcher is what every outgoing request goes through.
func (r *Runlight) Fetcher() Fetcher { return r.fetcher }

// Init creates tables and records the configured sites. Runs once.
func (r *Runlight) Init(ctx context.Context) error {
	run := r.initRun(ctx)
	if run == nil {
		return nil
	}
	select {
	case <-run.done:
		return run.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// initRun is init under way, started if it is not, or nil once it has finished. It goes on when the caller
// that started it leaves, so a request giving up on it does not stop it for the next one.
func (r *Runlight) initRun(ctx context.Context) *initRun {
	r.readyMu.Lock()
	defer r.readyMu.Unlock()
	if r.ready {
		return nil
	}
	if r.initing == nil {
		run := &initRun{done: make(chan struct{})}
		r.initing = run
		go func() {
			var err error
			func() {
				// A panic is the caller's error, as it would be had init run on the caller's goroutine.
				defer func() {
					if p := recover(); p != nil {
						err = fmt.Errorf("panic: %v", p)
					}
				}()
				err = r.init(context.WithoutCancel(ctx))
			}()
			r.readyMu.Lock()
			r.ready = err == nil
			r.initing = nil
			r.readyMu.Unlock()
			run.err = err
			close(run.done)
		}()
	}
	return r.initing
}

// readyWithin reports whether Init finished within wait; false while it is still waiting, such as on another
// process creating the tables. Its errors are returned.
func (r *Runlight) readyWithin(ctx context.Context, wait time.Duration) (bool, error) {
	run := r.initRun(ctx)
	if run == nil {
		return true, nil
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-run.done:
		return run.err == nil, run.err
	case <-timer.C:
		return false, nil
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

func (r *Runlight) init(ctx context.Context) error {
	if err := r.Store.Migrate(ctx); err != nil {
		return err
	}
	// A database that never had its statistics gathered gets them now, before any report is read, rather
	// than at the first scheduled check, which an app may never run.
	r.Store.Optimize(ctx, true)
	if r.ManagedSites {
		sites, err := r.Store.Sites(ctx)
		if err != nil {
			return err
		}
		r.mu.Lock()
		r.configured = sites
		r.mu.Unlock()
		if err := r.loadRemotes(ctx); err != nil {
			return err
		}
	}
	for _, site := range r.configuredSites() {
		if err := r.Store.UpsertSite(ctx, site, r.now()); err != nil {
			return err
		}
	}
	overrides, _, err := r.Store.SiteOverrides(ctx)
	if err != nil {
		return err
	}
	r.mu.Lock()
	r.overrides = overrides
	r.mu.Unlock()
	// A process starting with a timezone set in code is the newest word on it: if the code changed it,
	// the days built in the old one are cleared here, once, and never by a process still running.
	for _, site := range r.Sites() {
		if _, remote := r.Remote(site.ID); remote {
			continue
		}
		stored, ok, err := r.Store.Setting(ctx, "rollup-zone:"+site.ID)
		if err != nil {
			return err
		}
		zone := ""
		if ok {
			if parsed, err := js.Parse(stored); err == nil {
				zone = js.String(js.Dig(parsed, "zone"))
			} else {
				return err
			}
		}
		if !ok {
			if err := r.Store.SetSetting(ctx, "rollup-zone:"+site.ID, ptr(js.Stringify(js.NewObject("zone", site.Timezone, "since", 0)))); err != nil {
				return err
			}
		} else if zone != site.Timezone {
			if _, err := r.zoneChanged(ctx, site.ID, site.Timezone); err != nil {
				return err
			}
		}
	}
	return nil
}

func ptr[T any](v T) *T { return &v }

func (r *Runlight) configuredSites() []SiteRow {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]SiteRow(nil), r.configured...)
}

// Sites are the sites, with any settings changed in the dashboard applied.
func (r *Runlight) Sites() []SiteRow {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]SiteRow, len(r.configured))
	for i, site := range r.configured {
		if o := r.overrides[site.ID]; o != nil {
			if v, ok := o.Get("name"); ok {
				site.Name = js.String(v)
			}
			if v, ok := o.Get("timezone"); ok {
				site.Timezone = js.String(v)
			}
		}
		out[i] = site
	}
	return out
}

var (
	hostScheme   = regexp.MustCompile(`^https?://`)
	hostTail     = regexp.MustCompile(`[/:].*$`)
	hostSplit    = regexp.MustCompile(`[\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff},]+`)
	domainLabel  = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)
	httpsInstall = regexp.MustCompile(`^https://[^/]+`)
	localInstall = regexp.MustCompile(`^http://(localhost|127\.0\.0\.1)(:\d+)?(/|$)`)
	hostIDLetter = regexp.MustCompile(`[^A-Za-z0-9._-]`)
	// leadingNonAlnum is what a site id never starts with.
	leadingNonAlnum = regexp.MustCompile(`^[^A-Za-z0-9]+`)
)

// isDomainName is DOMAIN_NAME.test(value): a domain name of 1 to 253 characters.
func isDomainName(value string) bool {
	return len16(value) >= 1 && len16(value) <= 253 && domainLabel.MatchString(value)
}

// IsDomainName reports whether a value is a domain name of 1 to 253 characters, such as example.com.
func IsDomainName(value string) bool { return isDomainName(value) }

// hostnamesFor checks a list of hostnames for a managed site: at least one,
// each a domain, none taken.
func (r *Runlight) hostnamesFor(input any, except string) ([]string, error) {
	var raw []string
	if list, ok := input.([]any); ok {
		for _, h := range list {
			raw = append(raw, js.String(h))
		}
	} else {
		text := ""
		if input != nil {
			if _, u := input.(js.Undefined); !u {
				text = js.String(input)
			}
		}
		raw = hostSplit.Split(text, -1)
	}
	hostnames := []string{}
	seen := map[string]bool{}
	for _, h := range raw {
		host := StripWww(hostTail.ReplaceAllString(hostScheme.ReplaceAllString(jsTrim(h), ""), ""))
		if host != "" && !seen[host] {
			seen[host] = true
			hostnames = append(hostnames, host)
		}
	}
	if len(hostnames) == 0 {
		return nil, settingsError("Add the site's domain, like example.com", "site_domain_needed")
	}
	for _, host := range hostnames {
		if !isDomainName(host) && host != "localhost" {
			return nil, settingsError(`"`+host+`" is not a domain name`, "site_domain_invalid", "host", host)
		}
		for _, site := range r.configuredSites() {
			if site.ID == except {
				continue
			}
			for _, h := range site.Hostnames {
				if h == host {
					return nil, settingsError(host+" already belongs to "+site.Name, "site_domain_taken", "host", host, "site", site.Name)
				}
			}
		}
	}
	return hostnames, nil
}

func (r *Runlight) loadRemotes(ctx context.Context) error {
	settings, err := r.Store.SettingsStartingWith(ctx, "remote:")
	if err != nil {
		return err
	}
	remotes := map[string]Remote{}
	order := []string{}
	for _, s := range settings {
		opened, ok := r.unseal(s.Value)
		if !ok {
			continue
		}
		parsed, err := js.Parse(opened)
		if err != nil {
			return err
		}
		remote := Remote{URL: js.String(js.Dig(parsed, "url")), Token: js.String(js.Dig(parsed, "token")), Site: js.String(js.Dig(parsed, "site")), Hostnames: []string{}}
		for _, h := range js.Arr(js.Dig(parsed, "hostnames")) {
			remote.Hostnames = append(remote.Hostnames, js.String(h))
		}
		if v, ok := js.Dig(parsed, "scope").(string); ok {
			remote.Scope = v
		}
		id := strings.TrimPrefix(s.Key, "remote:")
		remotes[id] = remote
		order = append(order, id)
	}
	r.mu.Lock()
	r.remotes = remotes
	r.remoteOrder = order
	r.mu.Unlock()
	return nil
}

// Remote is the install a site is read from, when it is counted elsewhere.
func (r *Runlight) Remote(id string) (Remote, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	remote, ok := r.remotes[id]
	return remote, ok
}

func (r *Runlight) hasRemotes() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.remotes) > 0
}

// RemoteLastSeen is when a connected install's site last had a visit, asked at most once a minute.
func (r *Runlight) RemoteLastSeen(ctx context.Context, id string) *int64 {
	info := r.RemoteInfo(ctx, id)
	if info == nil {
		return nil
	}
	return info.LastSeen
}

// RemoteInfo is what a connected install says about its site: its last
// visit and how long it keeps visits, asked at most once a minute. nil for
// a site that is not connected.
func (r *Runlight) RemoteInfo(ctx context.Context, id string) *RemoteInfo {
	remote, ok := r.Remote(id)
	if !ok {
		return nil
	}
	r.mu.Lock()
	cached, have := r.remoteSeen[id]
	r.mu.Unlock()
	if have && r.now()-cached.at < 60_000 {
		return &cached
	}
	info := RemoteInfo{Connection: "unreachable"}
	if have {
		info.LastSeen = cached.LastSeen
	}
	// What comes back is kept for every reader for a minute, so it is asked for within its own time limit,
	// not the asking request's: a request that went away must not leave the install looking unreachable.
	answer, err := r.installFetch(context.WithoutCancel(ctx), remote.URL+"/api/sites", FetchInit{Headers: web.NewHeaders("authorization", "Bearer "+remote.Token), Timeout: 8 * time.Second, MaxBytes: remoteMaxBytes})
	if err == nil {
		if answer.Status == 401 || answer.Status == 403 {
			info.Connection = "refused"
		}
		if body, err := answer.JSON(); err == nil {
			for _, s := range js.Arr(js.Dig(body, "sites")) {
				if js.Dig(s, "id") == remote.Site {
					info = RemoteInfo{Connection: "ok", RetentionMonthsKnown: true}
					if v, ok := js.Dig(s, "lastSeen").(float64); ok {
						info.LastSeen = i64(int64(v))
					}
					if v, ok := js.Dig(s, "retentionMonths").(float64); ok {
						info.RetentionMonths = i64(int64(v))
					}
					if o, ok := s.(*js.Object); ok {
						if v, has := o.Get("privacySignals"); has {
							info.PrivacySignals = ptr(v == true)
						}
						if v, has := o.Get("vitals"); has {
							info.Vitals = ptr(v == true)
						}
					}
					break
				}
			}
		}
	}
	info.at = r.now()
	r.mu.Lock()
	r.remoteSeen[id] = info
	r.mu.Unlock()
	return &info
}

// ForgetRemoteInfo forgets what a connected install said, after a change made through it.
func (r *Runlight) ForgetRemoteInfo(id string) {
	r.mu.Lock()
	delete(r.remoteSeen, id)
	r.mu.Unlock()
}

// revokeRemoteToken asks a connected install to delete the token this
// server holds for it. A failure leaves it listed there.
func (r *Runlight) revokeRemoteToken(ctx context.Context, remote Remote) {
	_, _ = r.installFetch(ctx, remote.URL+"/api/token", FetchInit{Method: "DELETE", Headers: web.NewHeaders("authorization", "Bearer "+remote.Token), Timeout: 5 * time.Second})
}

// installAddress is whether an address can be another Runlight install's:
// https, or, with local, an install on this machine, which only code can allow.
func installAddress(url string, local bool) bool {
	return httpsInstall.MatchString(url) || (local && localInstall.MatchString(url))
}

// installFetch fetches from another Runlight install, which someone signed
// in named: a public address as web.PublicFetch fetches it, with no redirect
// followed, so a token sent there goes nowhere else. With LocalInstalls, an
// install on this machine is fetched as it is, still without following a
// redirect.
func (r *Runlight) installFetch(ctx context.Context, url string, init FetchInit) (*Response, error) {
	if r.LocalInstalls && localInstall.MatchString(url) {
		init.Redirect = "manual"
		return r.fetcher.Fetch(ctx, url, init)
	}
	return web.PublicFetch(ctx, r.fetcher, url, init, 0)
}

// sortSites keeps sites by name, as localeCompare orders them.
func sortSites(sites []SiteRow) {
	sort.SliceStable(sites, func(i, j int) bool { return assistant.LocaleCompare(sites[i].Name, sites[j].Name) < 0 })
}

// addRemoteSite connects a site counted by another Runlight (an app's own
// install) so this server shows it too. Takes the install's address, as its
// dashboard is (https://example.com/runlight), and an API token made there.
func (r *Runlight) addRemoteSite(ctx context.Context, input *js.Object, name any) (SiteRow, error) {
	url := strings.TrimRight(jsTrim(field(input, "url")), "/")
	if !installAddress(url, r.LocalInstalls) {
		return SiteRow{}, settingsError("Enter the install's address, like https://example.com/runlight", "connect_url")
	}
	token := jsTrim(field(input, "token"))
	if token == "" {
		return SiteRow{}, settingsError("Enter an API token from that install", "install_token")
	}
	auth := web.NewHeaders("authorization", "Bearer "+token)
	answer, err := r.installFetch(ctx, url+"/api/sites", FetchInit{Headers: auth, Timeout: 10 * time.Second, MaxBytes: remoteMaxBytes})
	if err != nil {
		if errors.Is(err, web.ErrBodyTooLong) {
			answer = &Response{Status: 200, Header: &Headers{}}
		} else {
			return SiteRow{}, settingsError("Could not reach "+url, "unreachable", "host", whatwg.MustParse(url).Host())
		}
	}
	if answer.Status == 401 || answer.Status == 403 {
		return SiteRow{}, settingsError("That install refused the token", "install_refused")
	}
	body, _ := answer.JSON()
	sites := js.Arr(js.Dig(body, "sites"))
	if !answer.OK() || len(sites) == 0 {
		return SiteRow{}, settingsError(url+" did not answer like a Runlight install", "connect_not_runlight", "url", url)
	}
	// What the token may do there; an install from before manage tokens has no /api/token and reads only.
	scope := "read"
	tokenSite := ""
	if about, err := r.installFetch(ctx, url+"/api/token", FetchInit{Headers: auth, Timeout: 10 * time.Second, MaxBytes: remoteMaxBytes}); err == nil && about.OK() {
		if info, err := about.JSON(); err == nil {
			if js.Dig(info, "scope") == "manage" {
				scope = "manage"
			}
			if v := js.Dig(info, "site"); v != nil {
				tokenSite = js.String(v)
			}
		}
	}
	want := tokenSite
	if want == "" {
		want = js.String(undefinedIfMissing(input, "site", input.Value("site")))
	}
	there := sites[0]
	for _, s := range sites {
		if js.Dig(s, "id") == want {
			there = s
			break
		}
	}
	// Checked before anything is saved: a site there has an id and a name, as text.
	thereID, isID := js.Dig(there, "id").(string)
	thereName, isName := js.Dig(there, "name").(string)
	if !isID || thereID == "" || len16(thereID) > 64 || !isName {
		return SiteRow{}, settingsError(url+" did not answer like a Runlight install", "connect_not_runlight", "url", url)
	}
	// An install's answer is read as given: a site without a list of hostnames has none.
	hostnames := []string{}
	for _, h := range js.Arr(js.Dig(there, "hostnames")) {
		if s, ok := h.(string); ok && s != "" {
			hostnames = append(hostnames, s)
		}
	}
	// Connecting the same site again (to allow changes, or with a new token) updates it in place.
	r.mu.Lock()
	order := append([]string(nil), r.remoteOrder...)
	r.mu.Unlock()
	for _, existing := range order {
		known, _ := r.Remote(existing)
		if known.URL == url && known.Site == thereID {
			updated := known
			updated.Token, updated.Scope, updated.Hostnames = token, scope, hostnames
			if known.Token != token {
				r.revokeRemoteToken(ctx, known)
			}
			sealed, err := r.seal(js.Stringify(updated))
			if err != nil {
				return SiteRow{}, err
			}
			if err := r.Store.SetSetting(ctx, "remote:"+existing, &sealed); err != nil {
				return SiteRow{}, err
			}
			r.mu.Lock()
			r.remotes[existing] = updated
			delete(r.remoteSeen, existing)
			r.mu.Unlock()
			site, _ := r.Site(existing)
			return site, nil
		}
	}
	first := whatwg.MustParse(url).Host()
	if len(hostnames) > 0 {
		first = hostnames[0]
	}
	host := lower(leadingNonAlnum.ReplaceAllString(hostIDLetter.ReplaceAllString(first, "-"), ""))
	if host == "" {
		host = "site"
	}
	id := head16(host, 56)
	for n := 2; r.hasSite(id); n++ {
		id = fmt.Sprintf("%s-%d", head16(host, 56), n)
	}
	siteName := head16(jsTrim(stringOf(name)), 80)
	if siteName == "" {
		siteName = head16(jsTrim(thereName), 80)
	}
	if siteName == "" {
		siteName = host
	}
	timezone := js.String(js.Dig(there, "timezone"))
	if !IsTimezone(timezone) {
		timezone = "UTC"
	}
	// No hostnames: tracker hits never land on a site that is counted elsewhere.
	site := SiteRow{ID: id, Name: siteName, Hostnames: []string{}, Timezone: timezone}
	remote := Remote{URL: url, Token: token, Site: thereID, Hostnames: hostnames, Scope: scope}
	if err := r.Store.UpsertSite(ctx, site, r.now()); err != nil {
		return SiteRow{}, err
	}
	sealed, err := r.seal(js.Stringify(remote))
	if err != nil {
		return SiteRow{}, err
	}
	if err := r.Store.SetSetting(ctx, "remote:"+id, &sealed); err != nil {
		return SiteRow{}, err
	}
	r.mu.Lock()
	r.remotes[id] = remote
	r.remoteOrder = append(r.remoteOrder, id)
	r.configured = append(r.configured, site)
	sortSites(r.configured)
	r.mu.Unlock()
	return site, nil
}

// stringOf is String(value ?? "").
func stringOf(v any) string {
	if v == nil {
		return ""
	}
	if _, u := v.(js.Undefined); u {
		return ""
	}
	return js.String(v)
}

func (r *Runlight) hasSite(id string) bool {
	for _, site := range r.configuredSites() {
		if site.ID == id {
			return true
		}
	}
	return false
}

var nonIDChar = regexp.MustCompile(`[^a-z0-9._-]`)

// AddSite adds a site, when sites are managed in the dashboard: one counted
// here, or one connected from another install.
func (r *Runlight) AddSite(ctx context.Context, input *js.Object) (SiteRow, error) {
	if err := r.Init(ctx); err != nil {
		return SiteRow{}, err
	}
	if !r.ManagedSites {
		return SiteRow{}, settingsError("Sites are set in code", "sites_in_code")
	}
	if remote, ok := input.Value("remote").(*js.Object); ok {
		return r.addRemoteSite(ctx, remote, undefinedIfMissing(input, "name", input.Value("name")))
	}
	hostnames, err := r.hostnamesFor(undefinedIfMissing(input, "hostnames", input.Value("hostnames")), "")
	if err != nil {
		return SiteRow{}, err
	}
	name := jsTrim(field(input, "name"))
	if name == "" {
		name = hostnames[0]
	}
	if len16(name) > 80 {
		return SiteRow{}, settingsError("A site name is 1 to 80 characters", "site_name")
	}
	timezone := "UTC"
	if v, ok := input.Get("timezone"); ok && v != nil {
		timezone = js.String(v)
	}
	if !IsTimezone(timezone) {
		return SiteRow{}, settingsError(`Unknown timezone "`+timezone+`"`, "unknown_timezone", "timezone", timezone)
	}
	stem := head16(nonIDChar.ReplaceAllString(hostnames[0], "-"), 56)
	id := stem
	for n := 2; r.hasSite(id); n++ {
		id = fmt.Sprintf("%s-%d", stem, n)
	}
	site := SiteRow{ID: id, Name: name, Hostnames: hostnames, Timezone: timezone}
	if err := r.Store.UpsertSite(ctx, site, r.now()); err != nil {
		return SiteRow{}, err
	}
	r.mu.Lock()
	r.configured = append(r.configured, site)
	sortSites(r.configured)
	r.mu.Unlock()
	return site, nil
}

// DeleteSite deletes a site and everything recorded for it, when sites are
// managed in the dashboard.
func (r *Runlight) DeleteSite(ctx context.Context, id string) error {
	if err := r.Init(ctx); err != nil {
		return err
	}
	if !r.ManagedSites {
		return settingsError("Sites are set in code", "sites_in_code")
	}
	if !r.hasSite(id) {
		return settingsError("Unknown site", "unknown_site")
	}
	if err := r.Store.DeleteSite(ctx, id); err != nil {
		return err
	}
	for _, key := range []string{"retention:", "signals:", "vitals:", "observe-key:", "rollup-zone:", "orphans-swept:"} {
		if err := r.Store.SetSetting(ctx, key+id, nil); err != nil {
			return err
		}
	}
	r.mu.Lock()
	delete(r.signals, id)
	delete(r.vitals, id)
	r.mu.Unlock()
	// A site made again with the same id starts its Umami import from the beginning.
	imports, err := r.Store.SettingsStartingWith(ctx, "import:umami-visits:"+id+":")
	if err != nil {
		return err
	}
	for _, s := range imports {
		if err := r.Store.SetSetting(ctx, s.Key, nil); err != nil {
			return err
		}
	}
	// A connected install keeps its own data; only the connection goes, and its token there with it.
	if remote, ok := r.Remote(id); ok {
		r.revokeRemoteToken(ctx, remote)
		r.mu.Lock()
		delete(r.remotes, id)
		for i, k := range r.remoteOrder {
			if k == id {
				r.remoteOrder = append(r.remoteOrder[:i], r.remoteOrder[i+1:]...)
				break
			}
		}
		r.mu.Unlock()
		if err := r.Store.SetSetting(ctx, "remote:"+id, nil); err != nil {
			return err
		}
	}
	r.mu.Lock()
	kept := []SiteRow{}
	for _, site := range r.configured {
		if site.ID != id {
			kept = append(kept, site)
		}
	}
	r.configured = kept
	delete(r.overrides, id)
	r.mu.Unlock()
	return nil
}

// SitePatch is a change to a site: a nil field is left as it is. Retention
// applies only when HasRetention is set, and a nil Retention then keeps everything.
type SitePatch struct {
	Name         any
	Timezone     any
	Hostnames    any
	HasRetention bool
	Retention    *float64
	// PrivacySignals is true or false; nil leaves it as it is.
	PrivacySignals any
	// Vitals is true or false, whether the site measures Core Web Vitals; nil leaves it as it is.
	Vitals any
}

// UpdateSite changes a site's name, timezone, or retention from the dashboard.
// Stored apart from the settings in code, which keep being written on every
// start. A managed site has no settings in code, so its changes, hostnames
// too, go to its row. Every field is checked before anything changes, since a
// new timezone clears the built days and a shorter retention deletes visits,
// and pruning starts only once saved.
func (r *Runlight) UpdateSite(ctx context.Context, id string, patch SitePatch) (SiteRow, error) {
	if err := r.Init(ctx); err != nil {
		return SiteRow{}, err
	}
	var current *SiteRow
	for _, site := range r.configuredSites() {
		if site.ID == id {
			s := site
			current = &s
			break
		}
	}
	if current == nil {
		return SiteRow{}, settingsError("Unknown site", "unknown_site")
	}
	name := ""
	if patch.Name != nil {
		name = jsTrim(js.String(patch.Name))
		if name == "" || len16(name) > 80 {
			return SiteRow{}, settingsError("A site name is 1 to 80 characters", "site_name")
		}
	}
	timezone := ""
	if patch.Timezone != nil {
		timezone = js.String(patch.Timezone)
		if !IsTimezone(timezone) {
			return SiteRow{}, settingsError(`Unknown timezone "`+timezone+`"`, "unknown_timezone", "timezone", timezone)
		}
	}
	var hostnames []string
	_, remote := r.Remote(id)
	hasHostnames := r.ManagedSites && patch.Hostnames != nil && !remote
	if hasHostnames {
		var err error
		if hostnames, err = r.hostnamesFor(patch.Hostnames, id); err != nil {
			return SiteRow{}, err
		}
	}
	if patch.HasRetention {
		if err := r.checkRetention(id, patch.Retention); err != nil {
			return SiteRow{}, err
		}
	}
	if patch.PrivacySignals != nil {
		if err := r.checkPrivacySignals(id, patch.PrivacySignals); err != nil {
			return SiteRow{}, err
		}
	}
	if patch.Vitals != nil {
		if err := r.checkVitals(id, patch.Vitals); err != nil {
			return SiteRow{}, err
		}
	}
	if patch.Timezone != nil {
		if site, ok := r.Site(id); !ok || timezone != site.Timezone {
			if _, err := r.zoneChanged(ctx, id, timezone); err != nil {
				return SiteRow{}, err
			}
		}
	}
	if r.ManagedSites {
		next := *current
		if patch.Name != nil {
			next.Name = name
		}
		if patch.Timezone != nil {
			next.Timezone = timezone
		}
		if hasHostnames {
			next.Hostnames = hostnames
		}
		if err := r.Store.UpsertSite(ctx, next, r.now()); err != nil {
			return SiteRow{}, err
		}
		r.mu.Lock()
		for i, site := range r.configured {
			if site.ID == id {
				r.configured[i] = next
			}
		}
		r.mu.Unlock()
	} else {
		r.mu.Lock()
		next := r.overrides[id].Clone()
		r.mu.Unlock()
		if next == nil {
			next = &js.Object{}
		}
		if patch.Name != nil {
			next.Set("name", name)
		}
		if patch.Timezone != nil {
			next.Set("timezone", timezone)
		}
		if err := r.Store.SetSiteOverrides(ctx, id, next); err != nil {
			return SiteRow{}, err
		}
		r.mu.Lock()
		r.overrides[id] = next
		r.mu.Unlock()
	}
	if patch.HasRetention {
		if err := r.SetRetention(ctx, id, patch.Retention); err != nil {
			return SiteRow{}, err
		}
	}
	if on, ok := patch.PrivacySignals.(bool); ok {
		if err := r.SetPrivacySignals(ctx, id, on); err != nil {
			return SiteRow{}, err
		}
	}
	if on, ok := patch.Vitals.(bool); ok {
		if err := r.SetVitals(ctx, id, on); err != nil {
			return SiteRow{}, err
		}
	}
	site, _ := r.Site(id)
	return site, nil
}

// Vitals is whether a site measures Core Web Vitals. Off unless it is turned on: its tracker then has the
// code that measures them built in, which makes it a little larger (see assets.Build.TrackerVitalsBytes).
func (r *Runlight) Vitals(ctx context.Context, site string) (bool, error) {
	value, ok, err := r.Store.Setting(ctx, "vitals:"+site)
	if err != nil {
		return false, err
	}
	return ok && value == "1", nil
}

func (r *Runlight) checkVitals(site string, on any) error {
	_, known := r.Site(site)
	if _, remote := r.Remote(site); !known || remote {
		return settingsError("Unknown site", "unknown_site")
	}
	if _, ok := on.(bool); !ok {
		return settingsError("vitals is true or false", "vitals_bad")
	}
	return nil
}

// SetVitals turns measuring Core Web Vitals on or off for a site.
func (r *Runlight) SetVitals(ctx context.Context, site string, on bool) error {
	if err := r.checkVitals(site, on); err != nil {
		return err
	}
	var value *string
	if on {
		value = ptr("1")
	}
	if err := r.Store.SetSetting(ctx, "vitals:"+site, value); err != nil {
		return err
	}
	r.mu.Lock()
	delete(r.vitals, site)
	r.mu.Unlock()
	return nil
}

// measuresVitals is the setting as vitals hits read it, kept for half a minute so each costs no query.
func (r *Runlight) measuresVitals(ctx context.Context, site string) (bool, error) {
	now := r.now()
	r.mu.Lock()
	cached, have := r.vitals[site]
	r.mu.Unlock()
	if have && now-cached.at < 30_000 {
		return cached.on, nil
	}
	on, err := r.Vitals(ctx, site)
	if err != nil {
		return false, err
	}
	r.mu.Lock()
	r.vitals[site] = signalSetting{at: now, on: on}
	r.mu.Unlock()
	return on, nil
}

// PrivacySignals is whether a site drops hits from browsers that ask not to be tracked, with Do Not Track
// (DNT: 1) or Global Privacy Control (Sec-GPC: 1). Off unless it is turned on; the tracker's data-dnt
// stands down in such a browser before it sends anything, and this catches every other hit.
func (r *Runlight) PrivacySignals(ctx context.Context, site string) (bool, error) {
	value, ok, err := r.Store.Setting(ctx, "signals:"+site)
	if err != nil {
		return false, err
	}
	return ok && value == "1", nil
}

func (r *Runlight) checkPrivacySignals(site string, on any) error {
	_, known := r.Site(site)
	if _, remote := r.Remote(site); !known || remote {
		return settingsError("Unknown site", "unknown_site")
	}
	if _, ok := on.(bool); !ok {
		return settingsError("privacySignals is true or false", "privacy_signals_bad")
	}
	return nil
}

// SetPrivacySignals turns on or off dropping hits that ask not to be tracked.
func (r *Runlight) SetPrivacySignals(ctx context.Context, site string, on bool) error {
	if err := r.checkPrivacySignals(site, on); err != nil {
		return err
	}
	var value *string
	if on {
		value = ptr("1")
	}
	if err := r.Store.SetSetting(ctx, "signals:"+site, value); err != nil {
		return err
	}
	r.mu.Lock()
	delete(r.signals, site)
	r.mu.Unlock()
	return nil
}

// signalSetting is the setting as tracker hits read it, kept for half a minute so a hit asking not to be
// tracked costs no query.
type signalSetting struct {
	at int64
	on bool
}

func (r *Runlight) honoursSignals(ctx context.Context, site string) (bool, error) {
	now := r.now()
	r.mu.Lock()
	cached, have := r.signals[site]
	r.mu.Unlock()
	if have && now-cached.at < 30_000 {
		return cached.on, nil
	}
	on, err := r.PrivacySignals(ctx, site)
	if err != nil {
		return false, err
	}
	r.mu.Lock()
	r.signals[site] = signalSetting{at: now, on: on}
	r.mu.Unlock()
	return on, nil
}

// asksNotToTrack is whether a request carries Do Not Track or Global Privacy Control, the browser's ask
// not to be tracked.
func asksNotToTrack(request *Request) bool {
	return jsTrim(request.Header.Get("sec-gpc")) == "1" || jsTrim(request.Header.Get("dnt")) == "1"
}

// Retention is how many months of visits a site keeps, or nil to keep everything (the default).
func (r *Runlight) Retention(ctx context.Context, site string) (*int64, error) {
	value, ok, err := r.Store.Setting(ctx, "retention:"+site)
	if err != nil {
		return nil, err
	}
	n := js.ToNumber(nil)
	if ok {
		n = js.Number(value)
	}
	for _, m := range RetentionMonths {
		if float64(m) == n {
			return i64(m), nil
		}
	}
	return nil, nil
}

func (r *Runlight) checkRetention(site string, months *float64) error {
	_, known := r.Site(site)
	if _, remote := r.Remote(site); !known || remote {
		return settingsError("Unknown site", "unknown_site")
	}
	allowed := months == nil
	if months != nil {
		for _, m := range RetentionMonths {
			if float64(m) == *months {
				allowed = true
			}
		}
	}
	if !allowed {
		list := retentionList()
		return settingsError("Keep visits for "+list+" months, or forever", "retention_bad", "months", list)
	}
	return nil
}

// SetRetention sets how many months of visits a site keeps; nil keeps everything.
func (r *Runlight) SetRetention(ctx context.Context, site string, months *float64) error {
	if err := r.checkRetention(site, months); err != nil {
		return err
	}
	var value *string
	if months != nil {
		value = ptr(js.FormatNumber(*months))
	}
	if err := r.Store.SetSetting(ctx, "retention:"+site, value); err != nil {
		return err
	}
	// Deleting a long history takes a while, so it runs in pieces after the answer, with tracking going on between them.
	r.prune(func(ctx context.Context) error { return r.applyRetention(ctx, site) })
	return nil
}

func retentionList() string {
	parts := make([]string, len(RetentionMonths))
	for i, m := range RetentionMonths {
		parts[i] = fmt.Sprint(m)
	}
	return strings.Join(parts, ", ")
}

// prune runs retention work after the answer, one piece of it at a time.
func (r *Runlight) prune(fn func(ctx context.Context) error) {
	r.start()
	go func() {
		defer r.finish()
		defer r.recovered("could not apply retention")
		r.pruneMu.Lock()
		defer r.pruneMu.Unlock()
		if err := fn(context.Background()); err != nil {
			r.logf("Runlight: could not apply retention %v", err)
		}
	}()
}

// later runs work after the answer, such as an email a right password
// should not wait for; Idle waits for it.
func (r *Runlight) later(fn func(ctx context.Context)) {
	r.start()
	go func() {
		defer r.finish()
		defer r.recovered("work after an answer failed")
		fn(context.Background())
	}()
}

// recovered keeps a panic in work running beside the requests from ending the app Runlight is part of: it
// is logged, as the same panic in a request is. Deferred by each such goroutine.
func (r *Runlight) recovered(what string) {
	if p := recover(); p != nil && r.logf != nil {
		r.logf("Runlight: %s: panic: %v", what, p)
	}
}

// start counts one more piece of work running after the answer.
func (r *Runlight) start() {
	r.busyMu.Lock()
	r.busy++
	r.busyMu.Unlock()
}

// finish counts one piece of work done, and wakes Idle when none is left.
func (r *Runlight) finish() {
	r.busyMu.Lock()
	r.busy--
	if r.busy == 0 && r.busyDone != nil {
		r.busyDone.Broadcast()
	}
	r.busyMu.Unlock()
}

// Idle waits for work still running after the answer, such as retention; shutdown and tests wait for it.
func (r *Runlight) Idle() {
	r.busyMu.Lock()
	defer r.busyMu.Unlock()
	if r.busyDone == nil {
		r.busyDone = sync.NewCond(&r.busyMu)
	}
	for r.busy > 0 {
		r.busyDone.Wait()
	}
}

// zoneChanged clears a site's built days for a new timezone. Visitor ids
// recorded before the change were made per day of the old timezone, and
// could count one person twice in a new day, so only days that start after
// the change are built; earlier ones are always counted visit by visit.
func (r *Runlight) zoneChanged(ctx context.Context, id, timezone string) (int64, error) {
	since := r.now()
	if err := r.Store.ClearRollups(ctx, id, RollupRange{}); err != nil {
		return 0, err
	}
	return since, r.Store.SetSetting(ctx, "rollup-zone:"+id, ptr(js.Stringify(js.NewObject("zone", timezone, "since", since))))
}

// rollupSince is since when a site's days may be built: 0 for always, or
// when its timezone last changed. False when this process holds a different
// timezone than the one on record, such as an older copy still running
// during a deploy.
func (r *Runlight) rollupSince(ctx context.Context, site SiteRow) (int64, bool, error) {
	stored, ok, err := r.Store.Setting(ctx, "rollup-zone:"+site.ID)
	if err != nil {
		return 0, false, err
	}
	if !ok {
		return 0, true, r.Store.SetSetting(ctx, "rollup-zone:"+site.ID, ptr(js.Stringify(js.NewObject("zone", site.Timezone, "since", 0))))
	}
	zone, err := js.Parse(stored)
	if err != nil {
		return 0, false, err
	}
	if js.String(js.Dig(zone, "zone")) != site.Timezone {
		return 0, false, nil
	}
	return int64(js.Num(js.Dig(zone, "since"))), true, nil
}

// BuildRollups adds up each site's finished days, so long ranges read a row
// a day instead of every visit. A day is built two hours after it ends in
// the site's timezone, once late engagement has landed, and at most ten
// days a run, so a long history fills in over a few runs.
func (r *Runlight) BuildRollups(ctx context.Context) (int, error) {
	// Days rolled up by an earlier way of counting are cleared once, and built again below.
	version, _, err := r.Store.Setting(ctx, "rollup-version")
	if err != nil {
		return 0, err
	}
	if version != fmt.Sprint(rollupVersion) {
		for _, site := range r.Sites() {
			if err := r.Store.ClearRollups(ctx, site.ID, RollupRange{}); err != nil {
				return 0, err
			}
		}
		if err := r.Store.SetSetting(ctx, "rollup-version", ptr(fmt.Sprint(rollupVersion))); err != nil {
			return 0, err
		}
	}
	built := 0
	now := r.now()
	batch := rollupBatch
	if r.Store.metered() {
		batch = meteredRollupBatch
	}
	for _, site := range r.Sites() {
		if _, remote := r.Remote(site.ID); remote {
			continue
		}
		first, err := r.Store.FirstSeen(ctx, site.ID)
		if err != nil {
			return built, err
		}
		if first == nil {
			continue
		}
		cutoffP, err := r.RetentionCutoff(ctx, site.ID)
		if err != nil {
			return built, err
		}
		cutoff := int64(0)
		if cutoffP != nil {
			cutoff = *cutoffP
		}
		since, ok, err := r.rollupSince(ctx, site)
		if err != nil {
			return built, err
		}
		if !ok {
			continue
		}
		done, err := r.Store.RollupDays(ctx, site.ID)
		if err != nil {
			return built, err
		}
		today := LocalDate(now, site.Timezone)
		made := 0
		// Newest first, so recent ranges speed up before a long history is done.
		for day := AddDays(today, -1); day >= LocalDate(max(*first, cutoff), site.Timezone) && made < batch; day = AddDays(day, -1) {
			if done[day] {
				continue
			}
			start := StartOf(day, site.Timezone, 0)
			end := StartOf(AddDays(day, 1), site.Timezone, 0)
			if start < since {
				break
			}
			if now < end+rollupDelayMs || start < cutoff {
				continue
			}
			if err := r.Store.BuildRollupDay(ctx, site.ID, day, start, end); err != nil {
				// Another process building the same day at once loses nothing: the day is there either way.
				if days, _ := r.Store.RollupDays(ctx, site.ID); !days[day] {
					r.logf("Runlight: could not add up %s for %s %v", day, site.ID, err)
				}
			} else {
				made++
			}
		}
		built += made
	}
	return built, nil
}

// RetentionCutoff is the oldest moment a site keeps visits from, or nil when it keeps everything.
func (r *Runlight) RetentionCutoff(ctx context.Context, site string) (*int64, error) {
	months, err := r.Retention(ctx, site)
	if err != nil || months == nil {
		return nil, err
	}
	// Six months before August 31st is February 28th (or 29th), not March 2nd: the day is kept within its month.
	now := r.now()
	days := js.FloorDiv(now, 86_400_000)
	rest := now - days*86_400_000
	y, m, d := js.CivilFromDays(days)
	month := m - 1 - *months
	_, _, last := js.CivilFromDays(js.FloorDiv(js.DateUTC(y, month+1, 0, 0, 0, 0, 0), 86_400_000))
	return i64(js.DateUTC(y, month, min(d, last), 0, 0, 0, 0) + rest), nil
}

// applyRetention deletes visits older than each site's retention allows. Cheap when there is nothing to delete.
func (r *Runlight) applyRetention(ctx context.Context, only string) error {
	for _, site := range r.Sites() {
		if _, remote := r.Remote(site.ID); (only != "" && site.ID != only) || remote {
			continue
		}
		cutoff, err := r.RetentionCutoff(ctx, site.ID)
		if err != nil {
			return err
		}
		if cutoff == nil {
			continue
		}
		if err := r.Store.DropBefore(ctx, site.ID, *cutoff); err != nil {
			return err
		}
		// Earlier versions let an event join its visit days late, so retention could leave such an event behind
		// once its visit was gone. They are swept once; events can no longer join a visit that late.
		if _, swept, err := r.Store.Setting(ctx, "orphans-swept:"+site.ID); err != nil {
			return err
		} else if !swept {
			if err := r.Store.DropOrphans(ctx, site.ID, *cutoff, r.now()); err != nil {
				return err
			}
			if err := r.Store.SetSetting(ctx, "orphans-swept:"+site.ID, ptr("1")); err != nil {
				return err
			}
		}
	}
	return nil
}

// Site is the site with an id, or with "" the first.
func (r *Runlight) Site(id string) (SiteRow, bool) {
	sites := r.Sites()
	if id == "" {
		if len(sites) == 0 {
			return SiteRow{}, false
		}
		return sites[0], true
	}
	for _, site := range sites {
		if site.ID == id {
			return site, true
		}
	}
	return SiteRow{}, false
}

// SiteFor is the site a page belongs to, by its hostname and the id the tracker gave ("" for none).
func (r *Runlight) SiteFor(hostname, id string) (SiteRow, bool) {
	host := StripWww(hostname)
	// A site counted by another install never takes hits here.
	if r.hasRemotes() {
		local := []SiteRow{}
		for _, site := range r.Sites() {
			if _, remote := r.Remote(site.ID); !remote {
				local = append(local, site)
			}
		}
		if id != "" {
			if _, remote := r.Remote(id); remote {
				return SiteRow{}, false
			}
		}
		return siteForAmong(local, host, id)
	}
	return siteForAmong(r.Sites(), host, id)
}

func contains(list []string, value string) bool {
	for _, v := range list {
		if v == value {
			return true
		}
	}
	return false
}

func siteForAmong(sites []SiteRow, host, id string) (SiteRow, bool) {
	if id != "" {
		for _, site := range sites {
			if site.ID == id {
				return site, len(site.Hostnames) == 0 || contains(site.Hostnames, host)
			}
		}
		return SiteRow{}, false
	}
	if len(sites) == 1 {
		only := sites[0]
		return only, len(only.Hostnames) == 0 || contains(only.Hostnames, host)
	}
	for _, site := range sites {
		if contains(site.Hostnames, host) {
			return site, true
		}
	}
	return SiteRow{}, false
}

var localName = regexp.MustCompile(`\.(localhost|local|test)$`)

// setupSite is a test from a developer's own machine while a site is being
// set up. A site with no visits yet accepts hits from localhost and .local
// or .test names, so the install screen confirms it works; after its first
// visit they are ignored again.
func (r *Runlight) setupSite(ctx context.Context, hostname, id string) (SiteRow, bool, error) {
	host := strings.TrimSuffix(strings.TrimPrefix(lower(hostname), "["), "]")
	if !(host == "localhost" || host == "127.0.0.1" || host == "::1" || localName.MatchString(host)) {
		return SiteRow{}, false, nil
	}
	var site SiteRow
	var ok bool
	if id != "" {
		site, ok = r.Site(id)
	} else if sites := r.Sites(); len(sites) == 1 {
		site, ok = sites[0], true
	}
	if _, remote := r.Remote(site.ID); !ok || remote {
		return SiteRow{}, false, nil
	}
	last, err := r.Store.LastSeen(ctx, site.ID)
	if err != nil {
		return SiteRow{}, false, err
	}
	return site, last == nil, nil
}

func lastEntry(value string) (string, bool) {
	parts := strings.Split(value, ",")
	for i := len(parts) - 1; i >= 0; i-- {
		if p := strings.TrimSpace(parts[i]); p != "" {
			return p, true
		}
	}
	return "", false
}

// ClientIP is the visitor's address, for the daily visitor hash and the
// rate limit. Behind a proxy it comes from a header: by default the last
// X-Forwarded-For entry, which the nearest proxy wrote and a client cannot
// choose, then X-Real-IP and CF-Connecting-IP.
func (r *Runlight) ClientIP(request *Request) string {
	if r.trusts(request) {
		h := request.Header
		var forwarded string
		var ok bool
		switch r.trust {
		case "*":
			if v, has := h.Lookup("x-forwarded-for"); has {
				forwarded, ok = lastEntry(v)
			}
			if !ok {
				forwarded, ok = h.Lookup("x-real-ip")
			}
			if !ok {
				forwarded, ok = h.Lookup("cf-connecting-ip")
			}
		case "x-forwarded-for":
			if v, has := h.Lookup("x-forwarded-for"); has {
				forwarded, ok = lastEntry(v)
			}
		default:
			forwarded, ok = h.Lookup(r.trust)
		}
		if ok && strings.TrimSpace(forwarded) != "" {
			return bareAddress(strings.TrimSpace(forwarded))
		}
	}
	return request.RemoteAddress
}

var (
	bracketedAddress = regexp.MustCompile(`^\[([^\]]*)\](?::\d+)?$`)
	v4WithPort       = regexp.MustCompile(`^\d{1,3}(?:\.\d{1,3}){3}:\d+$`)
)

// bareAddress is a forwarded address without its port: "203.0.113.7:51234" (as Azure App Service sends) and
// "[2001:db8::1]:443" are the address alone.
func bareAddress(value string) string {
	if m := bracketedAddress.FindStringSubmatch(value); m != nil {
		return m[1]
	}
	if v4WithPort.MatchString(value) {
		return value[:strings.LastIndex(value, ":")]
	}
	return value
}

// trusts is whether a request's forwarding headers count. Left at its default, the trust believes them only on
// a connection from this computer or a private network, or one whose address the app did not pass on, since a
// client reaching the server straight from the internet could write them itself.
func (r *Runlight) trusts(request *Request) bool {
	if r.trust == "" {
		return false
	}
	if !r.trustPrivate || request.RemoteAddress == "" || !web.PublicAddress(request.RemoteAddress) {
		return true
	}
	// Said once: a CDN that connects from public addresses needs the trust set, or its visitors all look alike.
	h := request.Header
	if r.warnDirect.Load() && (h.Has("x-forwarded-for") || h.Has("x-real-ip") || h.Has("cf-connecting-ip")) && r.warnDirect.CompareAndSwap(true, false) {
		r.logf("Runlight: a request came from a public address with forwarding headers, which are not believed by default, since a client could write them itself and choose its own address. Behind a CDN that connects from public addresses, such as Cloudflare in front of this server, set ProxyHeader to the header it sets (cf-connecting-ip) or TrustProxy to true.")
	}
	return false
}

// currentSalts are today's salt in a site's timezone and, if it still
// exists, yesterday's. Salts follow the site's own days, as its reports do,
// so a visitor is one visitor for the whole of that site's day.
func (r *Runlight) currentSalts(ctx context.Context, now int64, timezone string) (salts, error) {
	day := LocalDate(now, timezone)
	r.mu.Lock()
	cached, ok := r.salts[timezone]
	r.mu.Unlock()
	if ok && cached.day == day {
		return cached, nil
	}
	today, err := r.Store.Salt(ctx, day, randomSalt())
	if err != nil {
		return salts{}, err
	}
	yesterday, has, err := r.Store.SaltIfExists(ctx, AddDays(day, -1))
	if err != nil {
		return salts{}, err
	}
	// Kept before old salts go, so dropping yesterday's from the store drops it from here too.
	s := salts{day: day, today: today, yesterday: yesterday, hasYest: has}
	r.mu.Lock()
	r.salts[timezone] = s
	r.mu.Unlock()
	if err := r.dropOldSalts(ctx, now); err != nil {
		r.mu.Lock()
		delete(r.salts, timezone)
		r.mu.Unlock()
		return salts{}, err
	}
	// As the drop step left it, with yesterday's gone when the store let it go.
	r.mu.Lock()
	if cached, ok := r.salts[timezone]; ok && cached.day == day {
		s = cached
	}
	r.mu.Unlock()
	return s, nil
}

// dropOldSalts deletes every salt no visit can still use. A day's salt counts visitors while it is that day in a
// site's timezone, and after midnight only while a visit that began that day there is still going, since it
// carries on under the visitor it began with. So a salt lasts its day and the visits that run past it.
func (r *Runlight) dropOldSalts(ctx context.Context, now int64) error {
	var zones []string
	sitesOf := map[string][]string{}
	for _, site := range r.Sites() {
		if _, seen := sitesOf[site.Timezone]; !seen {
			zones = append(zones, site.Timezone)
		}
		sitesOf[site.Timezone] = append(sitesOf[site.Timezone], site.ID)
	}
	if len(zones) == 0 {
		return nil
	}
	needed := []string{}
	need := func(day string) {
		if !slices.Contains(needed, day) {
			needed = append(needed, day)
		}
	}
	for _, timezone := range zones {
		today := LocalDate(now, timezone)
		need(today)
		yesterday := AddDays(today, -1)
		open, err := r.Store.VisitOpen(ctx, sitesOf[timezone], StartOf(yesterday, timezone, 0), StartOf(today, timezone, 0), now-SessionIdleMs)
		if err != nil {
			return err
		}
		if open {
			need(yesterday)
			continue
		}
		// Nor is it kept here: no visit is left for it to find.
		r.mu.Lock()
		if cached, ok := r.salts[timezone]; ok && cached.day == today {
			cached.yesterday, cached.hasYest = "", false
			r.salts[timezone] = cached
		}
		r.mu.Unlock()
	}
	return r.Store.DropSaltsExcept(ctx, needed)
}

// forwardedHost is the host a proxy says the request was for, read only
// when proxy headers are trusted, as the client's address is.
func (r *Runlight) forwardedHost(request *Request) (string, bool) {
	return r.ForwardedHost(request)
}

// ForwardedHost is the host a proxy says the request was for, and whether it said one: read only when proxy
// headers are trusted, as the client's address is, so a client that reaches the app straight from the
// internet cannot name the host itself.
func (r *Runlight) ForwardedHost(request *Request) (string, bool) {
	if !r.trusts(request) {
		return "", false
	}
	return request.Header.Lookup("x-forwarded-host")
}

var busyError = regexp.MustCompile(`(?i)timeout exceeded when trying to connect|connection timeout|no MySQL connection was free|SQLITE_BUSY|database is locked`)

// Collect handles one tracker request. It never fails its caller: bad input is dropped quietly, and a hit the
// store could not take is logged. The error it returns is always nil, and is kept for callers written before.
func (r *Runlight) Collect(ctx context.Context, request *Request) error {
	// Analytics must never break the app it counts for.
	defer func() {
		if p := recover(); p != nil {
			r.logf("Runlight: could not record an event panic: %v", p)
		}
	}()
	if err := r.take(ctx, request); err != nil {
		r.logf("Runlight: could not record an event %v", err)
	}
	return nil
}

func (r *Runlight) take(ctx context.Context, request *Request) error {
	if length := js.Number(request.Header.Get("content-length")); length > MaxBody {
		return nil
	}
	// Read no more than a tracker hit can be, whatever the length header says (or when there is none).
	if len(request.Body) > MaxBody {
		return nil
	}
	payload := ParsePayload(request.Text())
	if payload == nil {
		return nil
	}
	ua := request.Header.Get("user-agent")
	if AiAgentOf(ua) != nil || IsBot(ua) {
		return nil
	}
	if r.limit != nil && !r.limit.allow(r.ClientIP(request)) {
		return nil
	}
	// While another process creates or upgrades the tables (an index on a big table takes a while), a hit
	// waits a moment at most and is then dropped, rather than holding its request until that is done.
	if ready, err := r.readyWithin(ctx, trackerWait); !ready {
		return err
	}
	// A database too busy to take the hit right now (every pooled connection held by long reports, or
	// another process writing the SQLite file) gets it a little later, at the time it arrived.
	now := r.now()
	done := &progress{}
	for attempt := 1; ; attempt++ {
		err := r.record(ctx, payload, request, now, done)
		if err == nil || attempt >= 3 || !busyError.MatchString(err.Error()) {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(time.Duration(500*attempt) * time.Millisecond):
		}
	}
}

// progress is how far recording a hit got: its visit, and which of its writes went in. A hit tried again after
// a write failed skips the ones before it, so a visit's counts never take the same hit twice.
type progress struct {
	session *OpenSession
	touched bool
	engaged bool
}

func (r *Runlight) record(ctx context.Context, payload *Payload, request *Request, now int64, done *progress) error {
	// Managed sites load from the database in init(), so it must come first.
	if err := r.Init(ctx); err != nil {
		return err
	}
	site, ok := r.SiteFor(payload.URL.Hostname, payload.Site)
	if !ok {
		var err error
		site, ok, err = r.setupSite(ctx, payload.URL.Hostname, payload.Site)
		if err != nil || !ok {
			return err
		}
	}
	// A browser that asks not to be tracked, on a site that honours it, is dropped like a bot.
	if asksNotToTrack(request) {
		if on, err := r.honoursSignals(ctx, site.ID); err != nil || on {
			return err
		}
	}
	if payload.Kind == "engagement" {
		return r.engagement(ctx, site, payload, now, done)
	}
	if payload.Kind == "vitals" {
		return r.recordVitals(ctx, site, payload, now)
	}
	page := ParsePage(payload.URL)
	session := done.session
	reopen := true
	if payload.Kind == "event" && payload.PageviewID != "" {
		pageview, err := r.Store.Pageview(ctx, site.ID, payload.PageviewID)
		if err != nil {
			return err
		}
		// An event joins its page's visit unless that visit began longer ago than reports look for its rows
		// (a tab left open for days); it then starts a visit of its own, as any later activity would.
		if pageview != nil && now-pageview.StartedAt < EventTailMs {
			if session == nil {
				session = &OpenSession{ID: pageview.Session, Visitor: pageview.Visitor}
			}
			// A visit idle past the 30 minutes stays ended: the event counts in it without reopening it.
			reopen = now-pageview.LastAt <= SessionIdleMs
			if now-pageview.StartedAt > 3_600_000 {
				if err := r.Store.TouchedOldVisit(ctx, site.ID, pageview.StartedAt, now-rollupDelayMs+3_600_000); err != nil {
					return err
				}
			}
		}
	}
	if session == nil {
		screen := ""
		if payload.ScreenWidth != nil && payload.ScreenHeight != nil && *payload.ScreenWidth != 0 && *payload.ScreenHeight != 0 {
			screen = fmt.Sprintf("%dx%d", *payload.ScreenWidth, *payload.ScreenHeight)
		}
		var err error
		session, err = r.sessionFor(ctx, site, request, page, payload.Referrer, now, payload.ScreenWidth, screen, payload.Language)
		if err != nil {
			return err
		}
	}
	done.session = session
	if !done.touched {
		if err := r.Store.TouchSession(ctx, session.ID, now, payload.Kind, page.Path, reopen); err != nil {
			return err
		}
		done.touched = true
	}
	title, name := "", ""
	if payload.Kind == "pageview" {
		title = payload.Title
	}
	if payload.Kind == "event" {
		name = payload.Name
	}
	return r.Store.InsertEvent(ctx, EventRow{Site: site.ID, Ts: now, Kind: payload.Kind, Visitor: session.Visitor, Session: session.ID, Pageview: payload.PageviewID,
		Path: page.Path, Hostname: page.Hostname, Title: title, Name: name, Props: payload.Props})
}

// sessionFor is the visitor's open session on a site, or a new one
// attributed to this request. Shared by tracker hits and short link clicks.
func (r *Runlight) sessionFor(ctx context.Context, site SiteRow, request *Request, page Page, referrer string, now int64, screenWidth *int, screen, language string) (*OpenSession, error) {
	ua := request.Header.Get("user-agent")
	ip := r.ClientIP(request)
	s, err := r.currentSalts(ctx, now, site.Timezone)
	if err != nil {
		return nil, err
	}
	today := visitorHash(s.today, site.ID, ip, ua)
	candidates := []string{today}
	if s.hasYest && s.yesterday != "" {
		candidates = append(candidates, visitorHash(s.yesterday, site.ID, ip, ua))
	}
	// One visitor's requests often arrive together (a pageview and the event right after it). Taking turns
	// per visitor means only the first opens a session and the rest find it, instead of each opening its own.
	unlock := r.oneAtATime(site.ID + ":" + today)
	defer unlock()
	open, err := r.Store.OpenSession(ctx, site.ID, candidates, now-SessionIdleMs)
	if err != nil || open != nil {
		return open, err
	}
	session := &OpenSession{ID: randomID(12), Visitor: today}
	attribution := Attribute(page, referrer, site.Hostnames)
	hints := ClientHints{}
	if v, ok := request.Header.Lookup("sec-ch-ua"); ok {
		hints.Brands = &v
	}
	if v, ok := request.Header.Lookup("sec-ch-ua-mobile"); ok {
		hints.Mobile = &v
	}
	if v, ok := request.Header.Lookup("sec-ch-ua-platform"); ok {
		hints.Platform = &v
	}
	parsed := ParseClient(ua, hints, screenWidth)
	location := LocateTrusting(request.Header, ip, r.geo, r.trusts(request))
	err = r.Store.InsertSession(ctx, SessionRow{
		ID: session.ID, Site: site.ID, Visitor: session.Visitor, StartedAt: now, Hostname: page.Hostname,
		ReferrerHost: attribution.ReferrerHost, ReferrerPath: attribution.ReferrerPath, Source: attribution.Source, Channel: attribution.Channel,
		UtmSource: page.Utm.Source, UtmMedium: page.Utm.Medium, UtmCampaign: page.Utm.Campaign, UtmTerm: page.Utm.Term, UtmContent: page.Utm.Content,
		Country: location.Country, Region: location.Region, City: location.City,
		Browser: parsed.Browser, BrowserVersion: parsed.BrowserVersion, OS: parsed.OS, OSVersion: parsed.OSVersion, Device: parsed.Device,
		Screen: screen, Language: language,
	})
	if err != nil {
		return session, err
	}
	// Another process may have opened this visitor's visit at the same moment: both go on with the earlier.
	return r.Store.SettleOpenSession(ctx, site.ID, candidates, now-SessionIdleMs, *session)
}

// linkDomainSet is the link domains, read at most every 30 seconds. It is asked on every request of the app
// Runlight is part of, so a database that cannot be read never fails it: the domains known before stand (none,
// when there were none), and the database is left alone for a few seconds before it is asked again.
func (r *Runlight) linkDomainSet(ctx context.Context) map[string]bool {
	now := r.now()
	r.mu.Lock()
	cache := r.linkDomains
	r.mu.Unlock()
	if cache != nil && ((!cache.failed && now-cache.at < 30_000) || (cache.failed && now-cache.at < linkDomainsFailedMs)) {
		return cache.domains
	}
	list, err := r.readLinkDomains(ctx)
	if err != nil {
		known := map[string]bool{}
		if cache != nil {
			known = cache.domains
		}
		// A request that went away says nothing about the database, so it is not remembered.
		if ctx.Err() == nil {
			r.logf("Runlight: could not read the link domains, so none are answered for a few seconds %v", err)
			r.mu.Lock()
			r.linkDomains = &linkDomainCache{at: now, domains: known, failed: true}
			r.mu.Unlock()
		}
		return known
	}
	domains := map[string]bool{}
	for _, d := range list {
		domains[d.Domain] = true
	}
	r.mu.Lock()
	r.linkDomains = &linkDomainCache{at: now, domains: domains}
	r.mu.Unlock()
	return domains
}

// readLinkDomains reads the link domains from the database, a panic in the app's own Db included as an error.
func (r *Runlight) readLinkDomains(ctx context.Context) (list []LinkDomain, err error) {
	defer func() {
		if p := recover(); p != nil {
			list, err = nil, fmt.Errorf("panic: %v", p)
		}
	}()
	if err := r.Init(ctx); err != nil {
		return nil, err
	}
	return r.Store.LinkDomains(ctx)
}

// ForgetLinkDomains clears the cached link domains after one is added or removed.
func (r *Runlight) ForgetLinkDomains() {
	r.mu.Lock()
	r.linkDomains = nil
	r.mu.Unlock()
}

// oneAtATime takes the turn for a key, and gives back its release: work
// with the same key runs one after another.
func (r *Runlight) oneAtATime(key string) func() {
	r.turnsMu.Lock()
	t, ok := r.turns[key]
	if !ok {
		t = &turn{}
		r.turns[key] = t
	}
	t.users++
	r.turnsMu.Unlock()
	t.mu.Lock()
	return func() {
		t.mu.Unlock()
		r.turnsMu.Lock()
		t.users--
		if t.users == 0 {
			delete(r.turns, key)
		}
		r.turnsMu.Unlock()
	}
}

func notFoundText() *Response {
	return web.NewResponse(404, []byte("Not found"), "content-type", "text/plain; charset=utf-8")
}

// LinkHandler handles {LinkPath}/{slug} on the app's own domain.
func (r *Runlight) LinkHandler() func(ctx context.Context, request *Request) *Response {
	return func(ctx context.Context, request *Request) *Response {
		path := request.Parsed().Pathname
		slug := ""
		if strings.HasPrefix(path, r.LinkPath+"/") {
			// A slug with broken escapes is one no link has.
			if decoded, ok := decodeURIComponent(path[len(r.LinkPath)+1:]); ok {
				slug = decoded
			}
		}
		if slug != "" && !strings.Contains(slug, "/") {
			found, err := r.Redirect(ctx, request, slug, "")
			if err != nil {
				return internalError(r, err)
			}
			if found != nil {
				return found
			}
		}
		return notFoundText()
	}
}

// internalError is what an unexpected failure answers: the error goes to
// the log, and the caller gets a plain 500.
func internalError(r *Runlight, err error) *Response {
	r.logf("Runlight: %v", err)
	return web.NewResponse(500, []byte("Internal Server Error"), "content-type", "text/plain; charset=utf-8")
}

// LinkDomainResponse is, for middleware, the answer for a request on a link
// domain added in Settings (such as t.example.com): /{slug} there is the
// redirect, and anything else a 404. nil for every other host, so the app
// carries on as normal, and for the dashboard's own paths, so its owner can
// always reach it to remove the domain.
func (r *Runlight) LinkDomainResponse(ctx context.Context, request *Request) (*Response, error) {
	u := request.Parsed()
	// A forwarded host only counts behind a proxy that sets it; otherwise any client could pick one.
	given, ok := r.forwardedHost(request)
	if !ok {
		given, ok = request.Header.Lookup("host")
	}
	if !ok {
		given = u.Host()
	}
	host := StripWww(strings.Split(strings.TrimSpace(strings.Split(given, ",")[0]), ":")[0])
	if !r.linkDomainSet(ctx)[host] {
		return nil, nil
	}
	// Lets the dashboard confirm that requests to this domain reach Runlight.
	if u.Pathname == LinkDomainCheck {
		return web.NewResponse(200, []byte(js.Stringify(js.NewObject("runlight", true, "domain", host))), "content-type", "application/json", "cache-control", "no-store"), nil
	}
	r.mu.Lock()
	bases := []string{}
	for b := range r.routeBases {
		bases = append(bases, b)
	}
	r.mu.Unlock()
	if len(bases) == 0 {
		bases = []string{"/runlight"}
	}
	for _, base := range bases {
		if base != "/" && (u.Pathname == base || strings.HasPrefix(u.Pathname, base+"/")) {
			return nil, nil
		}
	}
	slug, _ := decodeURIComponent(u.Pathname[1:])
	if slug != "" && !strings.Contains(slug, "/") {
		found, err := r.Redirect(ctx, request, slug, host)
		if err != nil {
			return nil, err
		}
		if found != nil {
			return found, nil
		}
	}
	return notFoundText(), nil
}

// Redirect answers a request for a short link: a redirect to its
// destination, with the click recorded like a visit (source, place, device,
// and any campaign tags on the short URL) but kept out of visitor and
// pageview counts. Bots are redirected and not counted. domain is the link
// domain the request came in on, or "" for the app's own link path, which
// answers for every link. nil when no link fits.
func (r *Runlight) Redirect(ctx context.Context, request *Request, slug, domain string) (*Response, error) {
	if err := r.Init(ctx); err != nil {
		return nil, err
	}
	u := request.Parsed()
	given, ok := r.forwardedHost(request)
	if !ok {
		given, ok = request.Header.Lookup("host")
	}
	if !ok {
		given = u.Host()
	}
	host := StripWww(strings.Split(given, ":")[0])
	link, err := r.Store.LinkBySlug(ctx, slug)
	if err != nil {
		return nil, err
	}
	// The app's own link path answers for every link, so a link whose domain was removed keeps working; a
	// link domain answers only for its own links.
	if link == nil || (domain != "" && link.Domain != domain) {
		return nil, nil
	}
	site, ok := r.Site(link.Site)
	if !ok {
		site, ok = r.Site("")
	}
	ua := request.Header.Get("user-agent")
	// Past the tracker's limit for one address a click still redirects, and is not counted.
	if ok && AiAgentOf(ua) == nil && !IsBot(ua) && request.Method == "GET" && (r.limit == nil || r.limit.allow(r.ClientIP(request))) {
		if err := r.recordClick(ctx, request, u, site, link, host); err != nil {
			// A failed count must never break the redirect.
			r.logf("Runlight: could not record a link click %v", err)
		}
	}
	return web.NewResponse(302, nil, "location", link.URL, "cache-control", "no-store", "referrer-policy", "no-referrer-when-downgrade"), nil
}

func (r *Runlight) recordClick(ctx context.Context, request *Request, u *whatwg.URL, site SiteRow, link *LinkRow, host string) error {
	now := r.now()
	language := strings.Split(request.Header.Get("accept-language"), ",")[0]
	language = head16(jsTrim(strings.Split(language, ";")[0]), 35)
	referer := request.Header.Get("referer")
	session, err := r.sessionFor(ctx, site, request, ParsePage(u), referer, now, nil, "", language)
	if err != nil {
		return err
	}
	if err := r.Store.TouchSession(ctx, session.ID, now, "click", u.Pathname, true); err != nil {
		return err
	}
	return r.Store.InsertEvent(ctx, EventRow{Site: site.ID, Ts: now, Kind: "click", Visitor: session.Visitor, Session: session.ID,
		Path: head16(u.Pathname, 1000), Hostname: host, Name: link.Slug, Link: link.ID})
}

func (r *Runlight) engagement(ctx context.Context, site SiteRow, payload *Payload, now int64, done *progress) error {
	if payload.EngagedMs <= 0 {
		return nil
	}
	pageview, err := r.Store.Pageview(ctx, site.ID, payload.PageviewID)
	if err != nil {
		return err
	}
	// Reports look for a visit's rows only so long after it began, so later time on it is let go.
	if pageview == nil || now-pageview.StartedAt >= EventTailMs {
		return nil
	}
	if !done.engaged {
		if err := r.Store.AddEngagement(ctx, pageview.Session, payload.EngagedMs); err != nil {
			return err
		}
		done.engaged = true
	}
	// Only a visit that began more than an hour ago can belong to a day that is already added up.
	if now-pageview.StartedAt > 3_600_000 {
		if err := r.Store.TouchedOldVisit(ctx, site.ID, pageview.StartedAt, now-rollupDelayMs+3_600_000); err != nil {
			return err
		}
	}
	return r.Store.InsertEvent(ctx, EventRow{Site: site.ID, Ts: now, Kind: "engagement", Visitor: pageview.Visitor, Session: pageview.Session,
		Pageview: payload.PageviewID, Path: pageview.Path, Hostname: pageview.Hostname, EngagedMs: payload.EngagedMs, Scroll: payload.Scroll})
}

// recordVitals records a page's Core Web Vitals, on a site that measures them, against the pageview they were
// measured on. One that names no pageview Runlight recorded, or one from a visit too old for reports to look
// at, is let go.
func (r *Runlight) recordVitals(ctx context.Context, site SiteRow, payload *Payload, now int64) error {
	if payload.Vitals == nil {
		return nil
	}
	if on, err := r.measuresVitals(ctx, site.ID); err != nil || !on {
		return err
	}
	pageview, err := r.Store.Pageview(ctx, site.ID, payload.PageviewID)
	if err != nil || pageview == nil || now-pageview.StartedAt >= EventTailMs {
		return err
	}
	// At the page load's own time, however late the report came, so a page load counts on the day it happened.
	v := payload.Vitals
	return r.Store.InsertVitals(ctx, VitalsRow{Site: site.ID, Ts: pageview.Ts, Session: pageview.Session, Pageview: payload.PageviewID, Path: pageview.Path,
		LCP: v.LCP, INP: v.INP, CLS: v.CLS, FCP: v.FCP, TTFB: v.TTFB})
}

var pageExtension = regexp.MustCompile(`\.([A-Za-z0-9]+)$`)

// Observe records a request from a known AI agent. Call it from middleware
// for every page request; it ignores everything else and never fails. at is
// when a log says the page was served, or nil for now. Agents do not run
// JavaScript, so the tracker cannot see them.
//
// The request's address (ClientIP, as for tracker hits) is checked against
// the list the agent's company publishes and then dropped: only "verified",
// "mismatch", or "" is kept with the fetch.
func (r *Runlight) Observe(ctx context.Context, request *Request, at *float64) bool {
	return r.observeLogged(ctx, request, at, nil, nil)
}

// ObserveReport is Observe for a fetch a log reader or plugin reports: ip is
// the address the agent's request came from, "" when the report has none,
// and the request's own address (the reporter's) is never checked in its place.
func (r *Runlight) ObserveReport(ctx context.Context, request *Request, at *float64, ip string) bool {
	return r.observeLogged(ctx, request, at, &ip, nil)
}

// ObserveReportAs is ObserveReport with the agent's user agent given as text, in place of the request's
// header: a logged one may not be fit for a header.
func (r *Runlight) ObserveReportAs(ctx context.Context, request *Request, at *float64, ip, userAgent string) bool {
	return r.observeLogged(ctx, request, at, &ip, &userAgent)
}

func (r *Runlight) observeLogged(ctx context.Context, request *Request, at *float64, agentIP, userAgent *string) bool {
	ok, err := r.observe(ctx, request, at, agentIP, userAgent)
	if err != nil {
		// Analytics must never break the page it watches, but a failure should still be seen.
		r.logf("Runlight: could not record an AI agent fetch %v", err)
		return false
	}
	return ok
}

func (r *Runlight) observe(ctx context.Context, request *Request, at *float64, agentIP, userAgent *string) (bool, error) {
	if request.Method != "GET" {
		return false, nil
	}
	// A log reader gives the user agent as text, since a logged one may not be fit for a header.
	ua := request.Header.Get("user-agent")
	if userAgent != nil {
		ua = *userAgent
	}
	agent := AiAgentOf(ua)
	if agent == nil {
		return false, nil
	}
	u := request.Parsed()
	// Pages, not their assets.
	if m := pageExtension.FindStringSubmatch(u.Pathname); m != nil {
		switch lower(m[1]) {
		case "html", "htm", "md", "txt", "php":
		default:
			return false, nil
		}
	}
	host, ok := r.forwardedHost(request)
	if !ok {
		host, ok = request.Header.Lookup("host")
	}
	if !ok {
		host = u.Hostname
	}
	host = strings.Split(jsTrim(strings.Split(host, ",")[0]), ":")[0]
	if err := r.Init(ctx); err != nil {
		return false, err
	}
	site, ok := r.SiteFor(host, "")
	if !ok {
		return false, nil
	}
	// A fetch seen as it happens is limited per address, as tracker hits are; a log reader's report is not.
	if agentIP == nil && r.fetchLimit != nil && !r.fetchLimit.allow(r.ClientIP(request)) {
		return false, nil
	}
	// A log reader sends when the page was served. Older than a week is dropped, so a first run over an old
	// log does not land as one spike on today; a time ahead of now counts as now.
	now := r.now()
	finite := at != nil && !math.IsNaN(*at) && !math.IsInf(*at, 0)
	if finite && *at < float64(now-7*86_400_000) {
		return false, nil
	}
	ts := now
	if finite && *at <= float64(now) {
		ts = int64(math.Floor(*at))
	}
	ip := ""
	if agentIP != nil {
		ip = *agentIP
	} else {
		ip = r.ClientIP(request)
	}
	// A fetch keeps the result of the address check in title: "verified", "mismatch", or "" when there was
	// nothing to check against. The address itself is not kept.
	title := checkCompiled(agent, ip, *r.agentRanges.Load())
	return true, r.Store.InsertEvent(ctx, EventRow{Site: site.ID, Ts: ts, Kind: "fetch", Path: head16(u.Pathname, 1000), Hostname: StripWww(host),
		Title: title, Name: agent.Name, Props: js.NewObject("company", agent.Company, "kind", agent.Kind)})
}

// CheckResult is what a scheduled check did.
type CheckResult struct {
	OK      bool         `json:"ok"`
	Reports ReportsCount `json:"reports"`
}

// ReportsCount is how many email reports went out, and how many failed.
type ReportsCount struct {
	Sent   int `json:"sent"`
	Failed int `json:"failed"`
}

// Check is the scheduled upkeep, safe to run every minute. It rotates salts,
// sends the email reports that are due, deletes visits past each site's
// retention, and builds daily rollups. It also rereads sites, their
// dashboard settings, and connected installs, so a change made by another
// process sharing the database shows up here too.
func (r *Runlight) Check(ctx context.Context) (CheckResult, error) {
	// A check still running when the next is due (a long retention, say) is shared, never run twice at once.
	r.checkMu.Lock()
	run := r.checking
	if run == nil {
		run = &checkRun{done: make(chan struct{})}
		r.checking = run
		go func() {
			func() {
				// A panic is the caller's error, as it would be had the check run on the caller's goroutine.
				defer func() {
					if p := recover(); p != nil {
						run.result, run.err = CheckResult{}, fmt.Errorf("panic: %v", p)
					}
				}()
				run.result, run.err = r.runCheck(context.WithoutCancel(ctx))
			}()
			r.checkMu.Lock()
			r.checking = nil
			r.checkMu.Unlock()
			close(run.done)
		}()
	}
	r.checkMu.Unlock()
	select {
	case <-run.done:
		return run.result, run.err
	case <-ctx.Done():
		return CheckResult{}, ctx.Err()
	}
}

func (r *Runlight) runCheck(ctx context.Context) (CheckResult, error) {
	if err := r.Init(ctx); err != nil {
		return CheckResult{}, err
	}
	if r.ManagedSites {
		sites, err := r.Store.Sites(ctx)
		if err != nil {
			return CheckResult{}, err
		}
		r.mu.Lock()
		r.configured = sites
		r.mu.Unlock()
		if err := r.loadRemotes(ctx); err != nil {
			return CheckResult{}, err
		}
	}
	// A name or timezone changed in the dashboard by another process reaches this one too.
	overrides, _, err := r.Store.SiteOverrides(ctx)
	if err != nil {
		return CheckResult{}, err
	}
	r.mu.Lock()
	r.overrides = overrides
	r.mu.Unlock()
	r.refreshAgentRanges(ctx)
	r.mu.Lock()
	r.salts = map[string]salts{}
	r.mu.Unlock()
	seen := map[string]bool{}
	for _, site := range r.Sites() {
		if seen[site.Timezone] {
			continue
		}
		seen[site.Timezone] = true
		if _, err := r.currentSalts(ctx, r.now(), site.Timezone); err != nil {
			return CheckResult{}, err
		}
	}
	if err := r.dropOldSalts(ctx, r.now()); err != nil {
		return CheckResult{}, err
	}
	// Retention runs here, after any still going, rather than through Idle,
	// which steady traffic starting work after each answer could hold up.
	r.pruneMu.Lock()
	err = r.applyRetention(ctx, "")
	r.pruneMu.Unlock()
	if err != nil {
		return CheckResult{}, err
	}
	if r.now()-r.optimized >= 86_400_000 {
		r.optimized = r.now()
		r.Store.Optimize(ctx, false)
	} else {
		// Between the daily runs, a large import or a busy first day still gets statistics that fit it.
		r.Store.Optimize(ctx, true)
	}
	if _, err := r.BuildRollups(ctx); err != nil {
		return CheckResult{}, err
	}
	reports, err := r.SendReports(ctx)
	if err != nil {
		return CheckResult{}, err
	}
	return CheckResult{OK: true, Reports: reports}, nil
}

// agentRangesEvery is how often the scheduled check downloads the agents' address lists, when
// UpdateAgentRanges is on.
const agentRangesEvery = 86_400_000

// agentRangesTimeout is how long one list's download may take.
var agentRangesTimeout = 15 * time.Second

// refreshAgentRanges uses the agents' address lists downloaded by any process sharing this database, and
// downloads them again when UpdateAgentRanges is on and the last try was a day ago or more. A list that
// cannot be fetched or read keeps the copy it replaces; a failed day is not retried until the next day.
func (r *Runlight) refreshAgentRanges(ctx context.Context) {
	stored, has, err := r.Store.Setting(ctx, "agent-ranges")
	if err != nil {
		r.logf("Runlight: could not update the AI agents' address lists %v", err)
		return
	}
	// fetched is when each list was downloaded; a copy saved before it was kept has only at, for all of them.
	var saved map[string][]string
	fetched := map[string]float64{}
	savedAt := 0.0
	if has {
		if parsed, err := js.Parse(stored); err == nil && parsed != nil {
			saved = map[string][]string{}
			if o, ok := parsed.(*js.Object); ok {
				if n := js.ToNumber(o.Value("at")); !math.IsNaN(n) {
					savedAt = n
				}
				times, hasTimes := o.Value("fetched").(*js.Object)
				if lists, ok := o.Value("lists").(*js.Object); ok {
					lists.Each(func(url string, list any) {
						prefixes, ok := rangeListOf(list)
						if !ok {
							return
						}
						saved[url] = prefixes
						when := 0.0
						if hasTimes {
							if n := js.ToNumber(undefinedIfMissing(times, url, times.Value(url))); !math.IsNaN(n) {
								when = n
							}
						}
						if when == 0 && !hasTimes {
							when = savedAt
						}
						fetched[url] = when
					})
				}
			}
		}
	}
	if r.updateAgentRanges && (saved == nil || float64(r.now())-savedAt >= agentRangesEvery) {
		lists := map[string][]string{}
		for url, list := range saved {
			lists[url] = list
		}
		for _, url := range assets.AgentRangeOrder {
			if fresh, ok := downloadRangeList(ctx, r.fetcher, url, agentRangesTimeout); ok {
				lists[url] = fresh
				fetched[url] = float64(r.now())
			}
		}
		saved = lists
		value := js.Stringify(js.NewObject("at", r.now(), "lists", lists, "fetched", fetched))
		if err := r.Store.SetSetting(ctx, "agent-ranges", &value); err != nil {
			r.logf("Runlight: could not update the AI agents' address lists %v", err)
			return
		}
	}
	inUse := rangeLists{}
	for url, list := range bundledRanges {
		inUse[url] = list
	}
	// A downloaded list stands in for the one that came with this version only while it is the newer of the two.
	shipped := 0.0
	if at, ok := dateParse(assets.AgentRanges.FetchedAt); ok {
		shipped = at
	}
	newer := map[string][]string{}
	for url, list := range saved {
		if fetched[url] >= shipped {
			newer[url] = list
		}
	}
	for url, list := range compileRanges(newer) {
		inUse[url] = list
	}
	r.agentRanges.Store(&inUse)
}
