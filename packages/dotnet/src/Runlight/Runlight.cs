using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Runlight.Http;
using Runlight.Mail;
using Runlight.Store;

namespace Runlight;

/// <summary>
/// Runlight in an app: the sites it counts, the tracker endpoint's work, short links, email reports, and the
/// scheduled upkeep. A port of the TypeScript SDK's runlight.ts, by way of the PHP port's Runlight.php.
/// </summary>
/// <remarks>
/// <para>
/// A SiteRow is a JsObject: <c>id</c>, <c>name</c>, <c>hostnames</c> (a list of strings), and <c>timezone</c>.
/// A Remote (a site counted by another install) is a JsObject: <c>url</c>, <c>token</c>, <c>site</c>,
/// <c>hostnames</c>, and <c>scope</c> ("read" or "manage").
/// </para>
/// <para>
/// TypeScript runs some work after answering. Here <see cref="Later"/> queues it and <see cref="IdleAsync"/> runs
/// it, along with the retention a settings change asks for, which an adapter calls once the answer is sent.
/// Everything else runs in <see cref="CheckAsync"/>. Safe to use from several requests at once.
/// </para>
/// </remarks>
public sealed partial class Runlight
{
    /// <summary>A path on every link domain that answers when the domain reaches this Runlight.</summary>
    public const string LinkDomainCheck = "/.well-known/runlight-link-domain";

    /// <summary>Thirty minutes without a request ends a session.</summary>
    public const long SessionIdleMs = 30 * 60 * 1000;

    /// <summary>The choices for how long a site keeps its visits.</summary>
    public static readonly IReadOnlyList<long> RetentionMonths = [6, 12, 24, 36, 60];

    /// <summary>What passes for an email address: something@somewhere.tld, with no spaces, quotes, or angle brackets.</summary>
    public static readonly Regex Email = MakeEmail();

    /// <summary>The longest an address is read: no real one is longer, and the pattern is slow on a very long string.</summary>
    public const int EmailMax = 320;

    /// <summary>Whether text passes for an email address, and is no longer than one can be.</summary>
    public static bool IsEmail(string value) => value != null && value.Length <= EmailMax && Email.IsMatch(value);

    /// <summary>Raised whenever what a rolled-up day holds changes. 2: the heatmap counts visits only. 3: a page counts the views that can report time.</summary>
    private const int RollupVersion = 3;

    /// <summary>Days of rollups built per site in one scheduled check, and how long after a day ends it is built.</summary>
    private const int RollupBatch = 10;

    /// <summary>The most a connected install's list of sites may weigh; a real one is a few kilobytes.</summary>
    private const long RemoteMaxBytes = 2 * 1024 * 1024;

    private const long RollupDelayMs = 2 * 3_600_000;

    /// <summary>The longest a tracker hit waits for the tables while another process creates or upgrades them.</summary>
    public const int TrackerWaitMs = 10_000;

    private static readonly AsyncLocal<bool> InCheck = new();

    private readonly object _gate = new();
    private readonly Func<string, JsObject?>? _geo;
    private readonly ProxyTrust _trustProxy;

    /// <summary>True when TrustProxy was left at its default, which believes forwarding headers only from a private address.</summary>
    private readonly bool _trustPrivate;

    /// <summary>1 until a public address has sent forwarding headers that the default did not believe, and been warned about once.</summary>
    private int _warnDirect;

    private readonly RateLimit? _limit;

    /// <summary>AI agent fetches allowed per address per minute, ten times the tracker's limit, since a crawler reads fast.</summary>
    private readonly RateLimit? _fetchLimit;
    private readonly Func<long> _clock;
    private readonly JsObject? _mailInCode;
    private readonly ConcurrentDictionary<string, JsObject> _remoteSeen = new(StringComparer.Ordinal);

    /// <summary>Each timezone's salts for its current day, so a lookup is a map read until midnight there.</summary>
    private readonly ConcurrentDictionary<string, (string Day, string Today, string? Yesterday)> _salts = new(StringComparer.Ordinal);

    /// <summary>Work queued per key by OneAtATimeAsync, such as one visitor's session.</summary>
    private readonly Dictionary<string, Task> _turns = new(StringComparer.Ordinal);

    /// <summary>Work to do once the answer is sent, such as an email whose timing must not show in the answer.</summary>
    private readonly ConcurrentQueue<Func<Task>> _later = new();

    /// <summary>Retention work asked for and not yet done: a site's id, or null for every site.</summary>
    private readonly ConcurrentQueue<string?> _pruning = new();

    private readonly List<string> _routeBases = [];

    /// <summary>The sites as configured in code, or as kept in the database when they are managed; replaced, never changed in place.</summary>
    private List<JsObject> _configured;

    /// <summary>Sites counted by another Runlight install, read through its API with the token it gave; replaced, never changed in place.</summary>
    private Dictionary<string, JsObject> _remotes = new(StringComparer.Ordinal);

    /// <summary>Settings changed in the dashboard, by site; replaced, never changed in place.</summary>
    private Dictionary<string, JsObject> _overrides = new(StringComparer.Ordinal);

    private Task? _ready;

    /// <summary>Set once InitAsync has finished.</summary>
    private volatile bool _isReady;
    private Task<JsObject>? _checking;

    /// <summary>When planner statistics were last gathered.</summary>
    private long _optimizedAt;

    /// <summary>When statistics were last checked for staleness, which reports do at most hourly.</summary>
    private long _freshenedAt;

    /// <summary>The link domains as last read, and when: one object, swapped whole, so a reader never sees half of it.</summary>
    private sealed record LinkDomains(long At, HashSet<string> Domains);

    private volatile LinkDomains? _linkDomainCache;

    /// <summary>Each site's privacySignals setting as tracker hits read it, and when, kept for half a minute so a hit asking not to be tracked costs no query.</summary>
    private readonly ConcurrentDictionary<string, (long At, bool On)> _signalCache = new(StringComparer.Ordinal);

    /// <summary>Each site's vitals setting as vitals hits read it, and when, kept for half a minute so each costs no query.</summary>
    private readonly ConcurrentDictionary<string, (long At, bool On)> _vitalsCache = new(StringComparer.Ordinal);

    /// <summary>How soon the link domains are asked for again after the database could not give them; a test sets another.</summary>
    internal int LinkDomainRetryMs { get; set; } = 5000;

    /// <summary>Runs of <see cref="IdleAsync"/> under way, which a later call waits for.</summary>
    private readonly List<Task> _idling = [];

    /// <summary>How often the scheduled check downloads the agents' address lists, when UpdateAgentRanges is on.</summary>
    private const long AgentRangesEveryMs = 86_400_000;

    /// <summary>Whether the scheduled check downloads the agents' address lists (see RunlightOptions).</summary>
    public bool UpdateAgentRanges { get; }

    /// <summary>
    /// The agents' address lists in use: downloaded ones from the database when there are any, else those that
    /// came with this version. Replaced, never changed in place.
    /// </summary>
    private volatile IReadOnlyDictionary<string, IReadOnlyList<string>> _agentRanges = AgentCheck.Bundled;

    public Runlight(RunlightOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        Store = options.Store ?? throw new ArgumentException("Runlight: pass a store, such as Stores.Sqlite(SqliteFactory.Instance, \"./data/runlight.db\")", nameof(options));
        ManagedSites = options.ManagedSites;
        IReadOnlyList<SiteOptions> configured = ManagedSites ? [] : options.Sites is { Count: > 0 } ? options.Sites : [options.Site ?? new SiteOptions()];
        _configured = configured.Select(SiteRow).ToList();
        if (_configured.Count > 1 && _configured.Any(site => Hostnames(site).Count == 0))
        {
            throw new ArgumentException("Runlight: with several sites, give each one its hostnames", nameof(options));
        }
        if (_configured.Select(site => site.Str("id")).Distinct(StringComparer.Ordinal).Count() != _configured.Count)
        {
            throw new ArgumentException("Runlight: two sites share an id", nameof(options));
        }
        _geo = options.Geo;
        _trustProxy = options.TrustProxy ?? true;
        _trustPrivate = options.TrustProxy == null;
        _warnDirect = _trustPrivate ? 1 : 0;
        // null, 0, or anything that is not a positive number means no limit, never a limit of nothing.
        double perMinute = options.RateLimit ?? double.NaN;
        _limit = !(perMinute > 0) ? null : new RateLimit(perMinute >= long.MaxValue ? long.MaxValue : (long)Math.Floor(perMinute), () => Now());
        _fetchLimit = _limit == null ? null : new RateLimit(perMinute * 10 >= long.MaxValue ? long.MaxValue : (long)Math.Floor(perMinute * 10), () => Now());
        _clock = options.Now ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        Fetcher = options.Fetcher ?? new HttpClientFetcher();
        Links = new Links(Store, Now, InitAsync);
        LinkPath = "/" + EdgeSlashes().Replace(options.LinkPath ?? "/go", "");
        var app = options.Mail?.App;
        if (app != null && !IsEmail(app.From ?? ""))
        {
            throw new ArgumentException("Runlight: the app's mailer needs a from address, like reports@example.com", nameof(options));
        }
        AppMailer = app;
        _mailInCode = options.Mail?.Service;
        var offered = options.MailServices;
        foreach (string id in offered ?? [])
        {
            if (!Transports.Services.Any(s => s.Str("id") == id))
            {
                throw new ArgumentException("Runlight: MailServices names \"" + id + "\", which is not a mail service", nameof(options));
            }
        }
        _mailServices = offered == null ? null : Transports.Services.Where(s => offered.Contains(s.Str("id")!, StringComparer.Ordinal)).Select(s => s.Str("id")!).ToList();
        Secret = options.Secret ?? Env.Get("RUNLIGHT_SECRET") ?? Env.Get("RUNLIGHT_TOKEN");
        WarnIfShort("secret", Secret);
        LocalInstalls = options.LocalInstalls;
        UpdateAgentRanges = options.UpdateAgentRanges;
    }

    /// <summary>The shortest a secret or token can be without being worth guessing.</summary>
    public const int ShortestSecret = 32;

    private static readonly ConcurrentDictionary<string, bool> WarnedShort = new(StringComparer.Ordinal);

    /// <summary>
    /// Says once, for each of the secret and the token, when one is short enough to guess. Runlight still runs, since
    /// refusing would stop an install that ran before this was checked.
    /// </summary>
    internal static void WarnIfShort(string name, string? value) => WarnIfShort(name, value, Console.Error, WarnedShort);

    /// <summary>As <see cref="WarnIfShort(string, string?)"/>, to a writer of the caller's and with its own memory of what was said, for tests.</summary>
    internal static void WarnIfShort(string name, string? value, System.IO.TextWriter to, ConcurrentDictionary<string, bool> warned)
    {
        if (string.IsNullOrEmpty(value) || value.Length >= ShortestSecret || !warned.TryAdd(name, true))
        {
            return;
        }
        string does = name == "secret" ? "It signs every session and encrypts the saved mail and assistant keys" : "Anyone who guesses it has the whole API";
        to.WriteLine("Runlight: the " + name + " is only " + Js.Str(value.Length) + " characters long. " + does + ". Use " + Js.Str(ShortestSecret) + " or more random characters, such as the output of: openssl rand -hex 32");
    }

    public SqlStore Store { get; }

    /// <summary>Whether sites are managed in the dashboard.</summary>
    public bool ManagedSites { get; }

    /// <summary>Short links: create, change, delete, and import.</summary>
    public Links Links { get; }

    /// <summary>Where links on the app's own domain are served, such as "/go".</summary>
    public string LinkPath { get; }

    /// <summary>Encrypts the keys kept in the database; null leaves them readable, and the dashboard says so.</summary>
    public string? Secret { get; }

    /// <summary>Every outgoing request goes through it.</summary>
    public IFetcher Fetcher { get; }

    /// <summary>Whether a connected install may be on this machine, at http://localhost or http://127.0.0.1.</summary>
    public bool LocalInstalls { get; }

    /// <summary>
    /// Where the routes serve the dashboard and API, which a link domain leaves alone, without repeats.
    /// Middleware often runs apart from the routes, where none were made, so the default "/runlight" stands
    /// in there. The routes add theirs with <see cref="AddRouteBase"/>.
    /// </summary>
    public IReadOnlyList<string> RouteBases
    {
        get
        {
            lock (_routeBases)
            {
                return [.. _routeBases];
            }
        }
    }

    /// <summary>Notes where routes are mounted, once each.</summary>
    public void AddRouteBase(string mount)
    {
        lock (_routeBases)
        {
            if (!_routeBases.Contains(mount, StringComparer.Ordinal))
            {
                _routeBases.Add(mount);
            }
        }
    }

    private static JsObject SiteRow(SiteOptions options, int index)
    {
        string timezone = options.Timezone ?? "UTC";
        if (!Time.IsTimezone(timezone))
        {
            throw new ArgumentException("Runlight: unknown timezone \"" + timezone + "\"", nameof(options));
        }
        string id = options.Id ?? (index == 0 ? "default" : "");
        if (id.Length == 0 || !SiteId().IsMatch(id))
        {
            throw new ArgumentException("Runlight: site id \"" + id + "\" must be letters, digits, dots, dashes, or underscores", nameof(options));
        }
        var hostnames = options.Hostnames ?? [];
        return new JsObject
        {
            ["id"] = id,
            ["name"] = options.Name ?? (hostnames.Count > 0 ? hostnames[0] : "My site"),
            ["hostnames"] = hostnames.Select(h => (object?)Sources.StripWww(h)).ToList(),
            ["timezone"] = timezone,
        };
    }

    /// <summary>A site's hostnames, as strings.</summary>
    private static List<string> Hostnames(JsObject site) => site.Arr("hostnames")?.OfType<string>().ToList() ?? [];

    private static string Id(JsObject site) => site.Str("id") ?? "";

    private static string Zone(JsObject site) => site.Str("timezone") ?? "UTC";

    /// <summary>The clock, in milliseconds.</summary>
    public long Now() => _clock();

    // ---- mail

    /// <summary>The app's own mailer, used while no service is saved in the dashboard. Null when there is none.</summary>
    public AppMailer? AppMailer { get; }

    /// <summary>The ids of the mail services Settings offers, in Transports.Services order; null for every one.</summary>
    private readonly List<string>? _mailServices;

    /// <summary>The mail services Settings offers and saves: every one, unless <see cref="RunlightOptions.MailServices"/> names fewer. A fresh copy each time.</summary>
    public List<JsObject> MailServices => _mailServices == null ? Transports.Services : Transports.Services.Where(Offered).ToList();

    /// <summary>Whether Settings offers a service.</summary>
    private bool Offered(JsObject service) => _mailServices == null || _mailServices.Contains(service.Str("id") ?? "", StringComparer.Ordinal);

    /// <summary>
    /// The mail Runlight sends with, with <c>source</c>: a service from code, or as saved in the dashboard, or
    /// else the app's own mailer, as service "app" with its <c>via</c>. Null when there is none.
    /// </summary>
    public async Task<JsObject?> MailSettingsAsync(CancellationToken cancellationToken = default)
    {
        if (_mailInCode != null)
        {
            return _mailInCode.With(new JsObject { ["source"] = "code" });
        }
        await InitAsync(cancellationToken).ConfigureAwait(false);
        string? sealedValue = await Store.SettingAsync("mail", cancellationToken).ConfigureAwait(false);
        string? opened = string.IsNullOrEmpty(sealedValue) ? null : Mail.Secret.Unseal(sealedValue, Secret);
        var saved = string.IsNullOrEmpty(opened) ? null : Json.Parse(opened) as JsObject ?? new JsObject();
        // A service no longer offered counts as none, so it is never sent through.
        if (saved != null && (_mailServices == null || _mailServices.Contains(saved.Get("service") as string ?? "", StringComparer.Ordinal)))
        {
            return saved.With(new JsObject { ["source"] = "dashboard" });
        }
        var app = AppMailer;
        if (app == null)
        {
            return null;
        }
        var settings = new JsObject { ["service"] = "app", ["from"] = app.From };
        if (!string.IsNullOrEmpty(app.FromName))
        {
            settings["fromName"] = app.FromName;
        }
        settings["via"] = app.Via;
        settings["source"] = "app";
        return settings;
    }

    /// <summary>
    /// Saves the mail service from the dashboard. A secret field left blank keeps the saved value, so the
    /// browser never needs to see it. Null removes it.
    /// </summary>
    public async Task SaveMailSettingsAsync(JsObject? input, CancellationToken cancellationToken = default)
    {
        if (_mailInCode != null)
        {
            throw new MailError("The mail service is set in code", "mail_in_code", new JsObject());
        }
        if (input == null)
        {
            await Store.SetSettingAsync("mail", null, cancellationToken).ConfigureAwait(false);
            return;
        }
        var current = await MailSettingsAsync(cancellationToken).ConfigureAwait(false);
        var before = current?.Str("source") == "dashboard" ? current : null;
        var service = Transports.Services.FirstOrDefault(s => Same(s.Get("id"), input.Prop("service"))) ?? throw new MailError("Pick a mail service", "mail_service", new JsObject());
        if (!Offered(service))
        {
            throw new MailError(service.Str("name") + " is not offered here. Pick another mail service", "mail_service", new JsObject { ["service"] = service.Get("id") });
        }
        var fields = service.Arr("fields")!.Cast<JsObject>().ToList();
        var settings = new JsObject { ["service"] = service.Get("id") };
        foreach (var f in fields.Where(f => !f.Bool("secret")))
        {
            settings[f.Str("name")!] = Js.Trim(Js.String(Given(input, f.Str("name")!) ?? ""));
        }
        // A blank secret keeps the saved one only while the connection is the same,
        // so changing the host cannot send a saved password somewhere new.
        bool sameConnection = before != null && Same(before.Get("service"), service.Get("id"));
        if (sameConnection)
        {
            foreach (var f in fields.Where(f => !f.Bool("secret")))
            {
                if (Js.String(Given(before!, f.Str("name")!) ?? "") != (string)settings[f.Str("name")!]!)
                {
                    sameConnection = false;
                    break;
                }
            }
        }
        foreach (var f in fields.Where(f => f.Bool("secret")))
        {
            string name = f.Str("name")!;
            string given = Js.Trim(Js.String(Given(input, name) ?? ""));
            settings[name] = given.Length == 0 && sameConnection ? Js.String(Given(before!, name) ?? "") : given;
        }
        string from = Js.Trim(Js.String(Given(input, "from") ?? ""));
        if (!IsEmail(from))
        {
            throw new MailError("Enter the address reports come from, like reports@example.com", "mail_from", new JsObject());
        }
        string fromName = Js.Slice(Js.Trim(Js.String(Given(input, "fromName") ?? "")), 0, 80);
        var config = settings.With(new JsObject { ["from"] = from });
        if (fromName.Length > 0)
        {
            config["fromName"] = fromName;
        }
        Transports.CheckConfig(config);
        string smtpHost = config.Str("host") ?? "";
        if (config.Str("service") == "smtp" && smtpHost.Length > 0 && await Safefetch.MetadataHostAsync(smtpHost, cancellationToken: cancellationToken).ConfigureAwait(false))
        {
            throw new MailError(smtpHost + " is a link-local or cloud metadata address, which Runlight never connects to", "address_refused", new JsObject { ["host"] = smtpHost });
        }
        await Store.SetSettingAsync("mail", Mail.Secret.Seal(Json.Stringify(config), Secret), cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// Sends one email through the mail service, or the app's own mailer when no service is saved:
    /// { to, subject, html, text, headers? }.
    /// </summary>
    public async Task SendMailAsync(JsObject message, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(message);
        var settings = await MailSettingsAsync(cancellationToken).ConfigureAwait(false) ?? throw new MailError("Set up a mail service first", "mail_unset", new JsObject());
        var full = message.With(new JsObject { ["from"] = settings.Get("from") });
        if (settings.Get("fromName") != null)
        {
            full["fromName"] = settings.Get("fromName");
        }
        if (settings.Str("source") != "app")
        {
            await Transports.SendAsync(settings, full, Fetcher, Now(), cancellationToken).ConfigureAwait(false);
            return;
        }
        try
        {
            await AppMailer!.Send(full, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error) when (error is not MailError and not OperationCanceledException)
        {
            string via = settings.Str("via") ?? "";
            string detail = error.Message;
            throw new MailError(via + " could not send it" + (detail.Length > 0 ? ": " + detail : ""), "mail_app_failed", new JsObject { ["via"] = via, ["detail"] = detail });
        }
    }

    /// <summary>
    /// Sends every report that is due: last week's on Monday from 8am, last month's on the 1st, in each site's
    /// timezone. Safe to run often; each period goes out once. Called by <see cref="CheckAsync"/>.
    /// </summary>
    /// <returns>{ sent, failed }.</returns>
    public async Task<JsObject> SendReportsAsync(CancellationToken cancellationToken = default)
    {
        await InitAsync(cancellationToken).ConfigureAwait(false);
        long sent = 0;
        long failed = 0;
        var reports = await Store.ReportsAsync(cancellationToken: cancellationToken).ConfigureAwait(false);
        if (reports.Count == 0 || await MailSettingsAsync(cancellationToken).ConfigureAwait(false) == null)
        {
            return Counts(sent, failed);
        }
        long now = Now();
        foreach (var r in reports)
        {
            var site = Site(r.Str("site"));
            if (site == null)
            {
                continue;
            }
            string frequency = r.Str("frequency")!;
            var period = Reports.LastPeriod(frequency, now, Zone(site));
            if (now < period.Long("dueAt") || r.Str("lastPeriod") == period.Str("key"))
            {
                continue;
            }
            if (!await Store.ClaimReportAsync(r.Str("id")!, period.Str("key")!, now, cancellationToken).ConfigureAwait(false))
            {
                continue;
            }
            try
            {
                await DeliverReportAsync(r, site, period, cancellationToken).ConfigureAwait(false);
                sent++;
            }
            catch (Exception error) when (error is not OperationCanceledException)
            {
                await Store.ReleaseReportAsync(r.Str("id")!, period.Str("key")!, r.Str("lastPeriod") ?? "", cancellationToken).ConfigureAwait(false);
                await Console.Error.WriteLineAsync("Runlight: could not send the " + frequency + " report for " + site.Str("name") + " to " + r.Str("email") + ": " + error.Message).ConfigureAwait(false);
                failed++;
            }
        }
        return Counts(sent, failed);
    }

    private static JsObject Counts(long sent, long failed) => new() { ["sent"] = sent, ["failed"] = failed };

    /// <summary>Builds and sends one report (a ReportRow, to a SiteRow). Also used by "Send a sample now".</summary>
    public async Task DeliverReportAsync(JsObject r, JsObject site, JsObject? period = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(r);
        ArgumentNullException.ThrowIfNull(site);
        string frequency = r.Str("frequency")!;
        period ??= Reports.LastPeriod(frequency, Now(), Zone(site));
        string origin = r.Str("origin") ?? "";
        string unsubscribe = origin + "/unsubscribe/" + r.Str("token");
        var report = await Reports.BuildReportAsync(Store, site, frequency, period, r.Str("lang") ?? "en", new JsObject
        {
            ["dashboard"] = origin + "/?site=" + Js.EncodeURIComponent(Id(site)),
            ["unsubscribe"] = unsubscribe,
            ["home"] = origin,
        }, cancellationToken).ConfigureAwait(false);
        await SendMailAsync(new JsObject
        {
            ["to"] = r.Get("email"),
            ["subject"] = report.Get("subject"),
            ["html"] = report.Get("html"),
            ["text"] = report.Get("text"),
            ["headers"] = new JsObject { ["List-Unsubscribe"] = "<" + unsubscribe + ">", ["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click" },
        }, cancellationToken).ConfigureAwait(false);
    }

    // ---- start

    /// <summary>Creates tables and records the configured sites. Runs once; a failed start is tried again by the next caller.</summary>
    public async Task InitAsync(CancellationToken cancellationToken = default)
    {
        if (_isReady)
        {
            return;
        }
        Task ready;
        lock (_gate)
        {
            ready = _ready ??= RunInitAsync();
        }
        try
        {
            await ready.WaitAsync(cancellationToken).ConfigureAwait(false);
        }
        catch when (ready.IsFaulted)
        {
            lock (_gate)
            {
                if (_ready == ready)
                {
                    _ready = null;
                }
            }
            throw;
        }
    }

    /// <summary>How long a tracker hit waits for the tables: <see cref="TrackerWaitMs"/>, unless a test has set another.</summary>
    internal int TrackerWait { get; set; } = TrackerWaitMs;

    /// <summary>
    /// Whether InitAsync finished within <paramref name="ms"/>; false while it is still waiting, such as on another
    /// process creating the tables, which goes on for later callers. Its errors are thrown.
    /// </summary>
    internal async Task<bool> ReadyWithinAsync(int ms, CancellationToken cancellationToken)
    {
        if (_isReady)
        {
            return true;
        }
        var init = InitAsync(cancellationToken);
        using var late = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var timer = Task.Delay(ms, late.Token);
        if (await Task.WhenAny(init, timer).ConfigureAwait(false) == timer)
        {
            cancellationToken.ThrowIfCancellationRequested();
            // Its failure, if it comes, is the next caller's to hear.
            _ = init.ContinueWith(t => t.Exception, CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted, TaskScheduler.Default);
            return false;
        }
        await late.CancelAsync().ConfigureAwait(false);
        await init.ConfigureAwait(false);
        return true;
    }

    private async Task RunInitAsync()
    {
        // Run apart from the caller, so its locks and cancellation stay its own.
        await Task.Yield();
        await Store.MigrateAsync().ConfigureAwait(false);
        // A database that never had its statistics gathered gets them now, before any report is read, rather
        // than at the first scheduled check, which an app may never run.
        await Store.OptimizeAsync(true).ConfigureAwait(false);
        if (ManagedSites)
        {
            _configured = await Store.SitesAsync().ConfigureAwait(false);
            await LoadRemotesAsync(CancellationToken.None).ConfigureAwait(false);
        }
        foreach (var site in _configured)
        {
            await Store.UpsertSiteAsync(site, Now()).ConfigureAwait(false);
        }
        _overrides = await Store.SiteOverridesAsync().ConfigureAwait(false);
        // A process starting with a timezone set in code is the newest word on it: if the code changed it,
        // the days built in the old one are cleared here, once, and never by a process still running.
        foreach (var site in Sites())
        {
            if (_remotes.ContainsKey(Id(site)))
            {
                continue;
            }
            string? stored = await Store.SettingAsync("rollup-zone:" + Id(site)).ConfigureAwait(false);
            string? zone = !string.IsNullOrEmpty(stored) ? (Json.Parse(stored) as JsObject)?.Str("zone") : null;
            if (zone == null)
            {
                await Store.SetSettingAsync("rollup-zone:" + Id(site), Json.Stringify(new JsObject { ["zone"] = Zone(site), ["since"] = 0L })).ConfigureAwait(false);
            }
            else if (zone != Zone(site))
            {
                await ZoneChangedAsync(Id(site), Zone(site), CancellationToken.None).ConfigureAwait(false);
            }
        }
        // Sign-in counts a process before this one left behind go now, rather than at a scheduled check an app may never run.
        try
        {
            await Accounts.Throttle.SweepAsync(Store, Now()).ConfigureAwait(false);
            await Accounts.Lockout.SweepAsync(Store, Now()).ConfigureAwait(false);
        }
        catch (Exception)
        {
            // A database that cannot be written to, such as one opened only to be read, still starts.
        }
        _isReady = true;
    }

    // ---- sites

    /// <summary>The sites, with any settings changed in the dashboard applied.</summary>
    public List<JsObject> Sites()
    {
        var overrides = _overrides;
        return _configured.Select(site => overrides.TryGetValue(Id(site), out var o) ? site.With(o) : site.Clone()).ToList();
    }

    /// <summary>A site by id, or the first site when the id is null or empty; null when there is none.</summary>
    public JsObject? Site(string? id)
    {
        var sites = Sites();
        if (string.IsNullOrEmpty(id))
        {
            return sites.Count > 0 ? sites[0] : null;
        }
        return sites.FirstOrDefault(site => Id(site) == id);
    }

    private bool HasSite(string id) => _configured.Any(site => Id(site) == id);

    /// <summary>Checks a list of hostnames for a managed site: at least one, each a domain, none taken.</summary>
    private List<string> HostnamesFor(object? input, string? except = null)
    {
        IEnumerable<object?> items = input is List<object?> list ? list : SplitSpacesAndCommas(Js.String(input is null or Undefined ? "" : input));
        var hostnames = new List<string>();
        foreach (object? h in items)
        {
            string host = Js.Trim(Js.String(h));
            host = Scheme().Replace(host, "", 1);
            host = PathOrPort().Replace(host, "", 1);
            host = Sources.StripWww(host);
            if (host.Length > 0 && !hostnames.Contains(host, StringComparer.Ordinal))
            {
                hostnames.Add(host);
            }
        }
        if (hostnames.Count == 0)
        {
            throw new SettingsError("Add the site's domain, like example.com", "site_domain_needed");
        }
        foreach (string host in hostnames)
        {
            if (!(host.Length <= 253 && Domain().IsMatch(host)) && host != "localhost")
            {
                throw new SettingsError("\"" + host + "\" is not a domain name", "site_domain_invalid", new JsObject { ["host"] = host });
            }
            var owner = _configured.FirstOrDefault(site => Id(site) != except && Hostnames(site).Contains(host, StringComparer.Ordinal));
            if (owner != null)
            {
                throw new SettingsError(host + " already belongs to " + owner.Str("name"), "site_domain_taken", new JsObject { ["host"] = host, ["site"] = owner.Get("name") });
            }
        }
        return hostnames;
    }

    /// <summary>String(input).split(/[\s,]+/).</summary>
    private static List<object?> SplitSpacesAndCommas(string text)
    {
        var parts = new List<object?>();
        var current = new StringBuilder();
        bool inSeparator = false;
        foreach (char c in text)
        {
            if (c == ',' || Js.IsSpace(c))
            {
                if (!inSeparator)
                {
                    parts.Add(current.ToString());
                    current.Clear();
                    inSeparator = true;
                }
                continue;
            }
            inSeparator = false;
            current.Append(c);
        }
        parts.Add(current.ToString());
        return parts;
    }

    private async Task LoadRemotesAsync(CancellationToken cancellationToken)
    {
        var remotes = new Dictionary<string, JsObject>(StringComparer.Ordinal);
        foreach (var row in await Store.SettingsStartingWithAsync("remote:", cancellationToken).ConfigureAwait(false))
        {
            string? opened = Mail.Secret.Unseal(row.Str("value")!, Secret);
            if (!string.IsNullOrEmpty(opened) && Json.Parse(opened) is JsObject remote)
            {
                remotes[row.Str("key")!["remote:".Length..]] = remote;
            }
        }
        _remotes = remotes;
    }

    private void SetRemote(string id, JsObject? remote)
    {
        lock (_gate)
        {
            var next = new Dictionary<string, JsObject>(_remotes, StringComparer.Ordinal);
            if (remote == null)
            {
                next.Remove(id);
            }
            else
            {
                next[id] = remote;
            }
            _remotes = next;
        }
    }

    /// <summary>The install a site is read from (a Remote), when it is counted elsewhere; null otherwise.</summary>
    public JsObject? Remote(string id) => _remotes.TryGetValue(id, out var remote) ? remote.Clone() : null;

    /// <summary>When a connected install's site last had a visit, asked at most once a minute.</summary>
    public async Task<double?> RemoteLastSeenAsync(string id, CancellationToken cancellationToken = default)
    {
        var info = await RemoteInfoAsync(id, cancellationToken).ConfigureAwait(false);
        object? lastSeen = info?.Get("lastSeen");
        return lastSeen == null ? null : Js.Num(lastSeen);
    }

    /// <summary>
    /// What a connected install says about its site: { lastSeen, retentionMonths, privacySignals, vitals, connection },
    /// asked at most once a minute. Retention is Undefined while the install cannot be reached, privacySignals
    /// and vitals are Undefined too when the install does not say, and <c>connection</c> says
    /// whether it answered ("ok"), refused this server's token ("refused"), or could not be reached
    /// ("unreachable"). Null for a site that is not connected.
    /// </summary>
    public async Task<JsObject?> RemoteInfoAsync(string id, CancellationToken cancellationToken = default)
    {
        if (!_remotes.TryGetValue(id, out var remote))
        {
            return null;
        }
        if (_remoteSeen.TryGetValue(id, out var cached) && Now() - cached.Long("at") < 60_000)
        {
            return Without(cached, "at");
        }
        var info = new JsObject { ["lastSeen"] = cached?.Get("lastSeen"), ["retentionMonths"] = Undefined.Value, ["privacySignals"] = Undefined.Value, ["vitals"] = Undefined.Value, ["connection"] = "unreachable" };
        try
        {
            var answer = await Safefetch.InstallFetchAsync(remote.Str("url") + "/api/sites", new PublicFetchInit
            {
                Headers = new Headers { ["authorization"] = "Bearer " + remote.Str("token") },
                TimeoutMs = 8000,
                MaxBytes = RemoteMaxBytes,
            }, LocalInstalls, Fetcher, cancellationToken).ConfigureAwait(false);
            if (answer.Status is 401 or 403)
            {
                info["connection"] = "refused";
            }
            var body = await JsonOrNullAsync(answer, cancellationToken).ConfigureAwait(false);
            if (body is JsObject o && o.Get("sites") is List<object?> sites)
            {
                foreach (object? s in sites)
                {
                    if (s is not JsObject site)
                    {
                        // TS reads `s.id` of each and stops at a null, as a throw would.
                        if (s == null)
                        {
                            break;
                        }
                        continue;
                    }
                    if (Same(site.Prop("id"), remote.Prop("site")))
                    {
                        object? signals = site.Prop("privacySignals");
                        object? vitals = site.Prop("vitals");
                        info = new JsObject
                        {
                            ["lastSeen"] = Coalesce(site.Prop("lastSeen")),
                            ["retentionMonths"] = Coalesce(site.Prop("retentionMonths")),
                            ["privacySignals"] = signals is Undefined ? Undefined.Value : signals is true,
                            ["vitals"] = vitals is Undefined ? Undefined.Value : vitals is true,
                            ["connection"] = "ok",
                        };
                        break;
                    }
                }
            }
        }
        catch (Exception error) when (error is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
        }
        _remoteSeen[id] = new JsObject { ["at"] = Now() }.With(info);
        return info;
    }

    private static JsObject Without(JsObject o, string key)
    {
        var copy = o.Clone();
        copy.Remove(key);
        return copy;
    }

    /// <summary>A value, or null where it is null or undefined (TypeScript's <c>?? null</c>).</summary>
    private static object? Coalesce(object? value) => value is Undefined ? null : value;

    /// <summary>Forgets what a connected install said, after a change made through it.</summary>
    public void ForgetRemoteInfo(string id) => _remoteSeen.TryRemove(id, out _);

    /// <summary>A capped JSON body, or null where TS's readJsonCapped(...).catch(() => null) gives null.</summary>
    private static async Task<object?> JsonOrNullAsync(Response answer, CancellationToken cancellationToken)
    {
        try
        {
            return await Body.ReadJsonCappedAsync(answer, RemoteMaxBytes, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            return null;
        }
    }

    /// <summary>Asks a connected install to delete the token this server holds for it. A failure leaves it listed there.</summary>
    private async Task RevokeRemoteTokenAsync(JsObject remote, CancellationToken cancellationToken)
    {
        try
        {
            await Safefetch.InstallFetchAsync(remote.Str("url") + "/api/token", new PublicFetchInit
            {
                Method = "DELETE",
                Headers = new Headers { ["authorization"] = "Bearer " + remote.Str("token") },
                TimeoutMs = 5_000,
            }, LocalInstalls, Fetcher, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
        }
    }

    /// <summary>
    /// Connects a site counted by another Runlight (an app's own install) so this server shows it too. Takes
    /// the install's address, as its dashboard is (https://example.com/runlight), and an API token made there.
    /// </summary>
    private async Task<JsObject> AddRemoteSiteAsync(JsObject input, CancellationToken cancellationToken)
    {
        string url = TrailingSlashes().Replace(Js.Trim(Js.String(Given(input, "url") ?? "")), "");
        if (!Safefetch.InstallAddress(url, LocalInstalls))
        {
            throw new SettingsError("Enter the install's address, like https://example.com/runlight", "connect_url");
        }
        string token = Js.Trim(Js.String(Given(input, "token") ?? ""));
        if (token.Length == 0)
        {
            throw new SettingsError("Enter an API token from that install", "install_token");
        }
        Response answer;
        try
        {
            answer = await Safefetch.InstallFetchAsync(url + "/api/sites", new PublicFetchInit
            {
                Headers = new Headers { ["authorization"] = "Bearer " + token },
                TimeoutMs = 10_000,
                MaxBytes = RemoteMaxBytes,
            }, LocalInstalls, Fetcher, cancellationToken).ConfigureAwait(false);
        }
        catch (BodyTooLongException)
        {
            // An answer too long to read is no Runlight's.
            throw new SettingsError(url + " did not answer like a Runlight install", "connect_not_runlight", new JsObject { ["url"] = url });
        }
        catch (Exception error) when (error is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            throw new SettingsError("Could not reach " + url, "unreachable", new JsObject { ["host"] = new Url(url).Host });
        }
        if (answer.Status is 401 or 403)
        {
            throw new SettingsError("That install refused the token", "install_refused");
        }
        var body = await JsonOrNullAsync(answer, cancellationToken).ConfigureAwait(false);
        var sites = body is JsObject o && o.Get("sites") is List<object?> list ? list : [];
        if (!answer.Ok || sites.Count == 0)
        {
            throw new SettingsError(url + " did not answer like a Runlight install", "connect_not_runlight", new JsObject { ["url"] = url });
        }
        // What the token may do there; an install from before manage tokens has no /api/token and reads only.
        string scope = "read";
        string tokenSite = "";
        try
        {
            var about = await Safefetch.InstallFetchAsync(url + "/api/token", new PublicFetchInit
            {
                Headers = new Headers { ["authorization"] = "Bearer " + token },
                TimeoutMs = 10_000,
                MaxBytes = RemoteMaxBytes,
            }, LocalInstalls, Fetcher, cancellationToken).ConfigureAwait(false);
            var info = about.Ok ? await JsonOrNullAsync(about, cancellationToken).ConfigureAwait(false) as JsObject : null;
            if (info != null && info.Get("scope") is "manage")
            {
                scope = "manage";
            }
            object? site = info?.Get("site");
            tokenSite = Js.String(site ?? "");
        }
        catch (Exception error) when (error is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
        }
        object? want = tokenSite.Length > 0 ? tokenSite : input.Prop("site");
        var there = sites.OfType<JsObject>().FirstOrDefault(s => Same(s.Prop("id"), want)) ?? sites[0] as JsObject;
        // Checked before anything is saved: a site there has an id and a name, as text.
        if (there == null || there.Get("id") is not string { Length: > 0 and <= 64 } || there.Get("name") is not string thereName)
        {
            throw new SettingsError(url + " did not answer like a Runlight install", "connect_not_runlight", new JsObject { ["url"] = url });
        }
        // An install's answer is read as given: a site without a list of hostnames has none.
        var thereHostnames = there.Get("hostnames") is List<object?> hs ? hs.OfType<string>().Where(h => h.Length > 0).ToList() : [];
        // Connecting the same site again (to allow changes, or with a new token) updates it in place.
        foreach (var (existing, known) in _remotes)
        {
            if (known.Str("url") == url && Same(known.Prop("site"), there.Prop("id")))
            {
                var updated = known.With(new JsObject { ["token"] = token, ["scope"] = scope, ["hostnames"] = thereHostnames.Cast<object?>().ToList() });
                if (known.Str("token") != token)
                {
                    await RevokeRemoteTokenAsync(known, cancellationToken).ConfigureAwait(false);
                }
                await Store.SetSettingAsync("remote:" + existing, Mail.Secret.Seal(Json.Stringify(updated), Secret), cancellationToken).ConfigureAwait(false);
                SetRemote(existing, updated);
                _remoteSeen.TryRemove(existing, out _);
                return Site(existing)!;
            }
        }
        string host = Js.Lower(LeadingNotAlphanumeric().Replace(NotIdChar().Replace(thereHostnames.Count > 0 ? thereHostnames[0] : new Url(url).Host, "-"), ""));
        if (host.Length == 0)
        {
            host = "site";
        }
        string id = Js.Slice(host, 0, 56);
        for (int n = 2; HasSite(id); n++)
        {
            id = Js.Slice(host, 0, 56) + "-" + Js.Str(n);
        }
        string name = Js.Slice(Js.Trim(Js.String(Given(input, "name") ?? "")), 0, 80);
        if (name.Length == 0)
        {
            name = Js.Slice(Js.Trim(thereName), 0, 80);
        }
        if (name.Length == 0)
        {
            name = host;
        }
        // No hostnames: tracker hits never land on a site that is counted elsewhere.
        var row = new JsObject
        {
            ["id"] = id,
            ["name"] = name,
            ["hostnames"] = new List<object?>(),
            ["timezone"] = there.Get("timezone") is string tz && Time.IsTimezone(tz) ? tz : "UTC",
        };
        var remoteRow = new JsObject
        {
            ["url"] = url,
            ["token"] = token,
            ["site"] = there.Prop("id"),
            ["hostnames"] = thereHostnames.Cast<object?>().ToList(),
            ["scope"] = scope,
        };
        await Store.UpsertSiteAsync(row, Now(), cancellationToken).ConfigureAwait(false);
        await Store.SetSettingAsync("remote:" + id, Mail.Secret.Seal(Json.Stringify(remoteRow), Secret), cancellationToken).ConfigureAwait(false);
        SetRemote(id, remoteRow);
        lock (_gate)
        {
            _configured = ByName([.. _configured, row]);
        }
        return row.Clone();
    }

    /// <summary>Sites in name order, as TS sorts them with localeCompare (a stable sort).</summary>
    private static List<JsObject> ByName(IEnumerable<JsObject> sites) =>
        sites.OrderBy(site => site.Str("name") ?? "", Comparer<string>.Create(EnglishOrder.Compare)).ToList();

    /// <summary>
    /// Adds a site, when sites are managed in the dashboard: one counted here ({ name, hostnames, timezone }),
    /// or one connected from another install ({ name, remote: { url, token, site } }).
    /// </summary>
    public async Task<JsObject> AddSiteAsync(JsObject input, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(input);
        await InitAsync(cancellationToken).ConfigureAwait(false);
        if (!ManagedSites)
        {
            throw new SettingsError("Sites are set in code", "sites_in_code");
        }
        if (input.Get("remote") is JsObject remote)
        {
            var given = remote.Clone();
            given.Remove("name");
            if (input.Has("name"))
            {
                given["name"] = input.Get("name");
            }
            return await AddRemoteSiteAsync(given, cancellationToken).ConfigureAwait(false);
        }
        var hostnames = HostnamesFor(input.Get("hostnames"));
        string name = Js.Trim(Js.String(Given(input, "name") ?? ""));
        name = name.Length > 0 ? name : hostnames[0];
        if (name.Length > 80)
        {
            throw new SettingsError("A site name is 1 to 80 characters", "site_name");
        }
        string timezone = Js.String(Given(input, "timezone") ?? "UTC");
        if (!Time.IsTimezone(timezone))
        {
            throw new SettingsError("Unknown timezone \"" + timezone + "\"", "unknown_timezone", new JsObject { ["timezone"] = timezone });
        }
        string stem = Js.Slice(NotLowerIdChar().Replace(hostnames[0], "-"), 0, 56);
        string id = stem;
        for (int n = 2; HasSite(id); n++)
        {
            id = stem + "-" + Js.Str(n);
        }
        var site = new JsObject { ["id"] = id, ["name"] = name, ["hostnames"] = hostnames.Cast<object?>().ToList(), ["timezone"] = timezone };
        await Store.UpsertSiteAsync(site, Now(), cancellationToken).ConfigureAwait(false);
        lock (_gate)
        {
            _configured = ByName([.. _configured, site]);
        }
        return site.Clone();
    }

    /// <summary>Deletes a site and everything recorded for it, when sites are managed in the dashboard.</summary>
    public async Task DeleteSiteAsync(string id, CancellationToken cancellationToken = default)
    {
        await InitAsync(cancellationToken).ConfigureAwait(false);
        if (!ManagedSites)
        {
            throw new SettingsError("Sites are set in code", "sites_in_code");
        }
        if (!HasSite(id))
        {
            throw new SettingsError("Unknown site", "unknown_site");
        }
        await Store.DeleteSiteAsync(id, cancellationToken).ConfigureAwait(false);
        await Store.SetSettingAsync("retention:" + id, null, cancellationToken).ConfigureAwait(false);
        await Store.SetSettingAsync("signals:" + id, null, cancellationToken).ConfigureAwait(false);
        _signalCache.TryRemove(id, out _);
        await Store.SetSettingAsync("vitals:" + id, null, cancellationToken).ConfigureAwait(false);
        _vitalsCache.TryRemove(id, out _);
        await Store.SetSettingAsync("observe-key:" + id, null, cancellationToken).ConfigureAwait(false);
        await Store.SetSettingAsync("rollup-zone:" + id, null, cancellationToken).ConfigureAwait(false);
        await Store.SetSettingAsync("orphans-swept:" + id, null, cancellationToken).ConfigureAwait(false);
        // A site made again with the same id starts its Umami import from the beginning.
        foreach (var row in await Store.SettingsStartingWithAsync("import:umami-visits:" + id + ":", cancellationToken).ConfigureAwait(false))
        {
            await Store.SetSettingAsync(row.Str("key")!, null, cancellationToken).ConfigureAwait(false);
        }
        // A connected install keeps its own data; only the connection goes, and its token there with it.
        if (_remotes.TryGetValue(id, out var remote))
        {
            await RevokeRemoteTokenAsync(remote, cancellationToken).ConfigureAwait(false);
            SetRemote(id, null);
            await Store.SetSettingAsync("remote:" + id, null, cancellationToken).ConfigureAwait(false);
        }
        lock (_gate)
        {
            _configured = _configured.Where(site => Id(site) != id).ToList();
            var overrides = new Dictionary<string, JsObject>(_overrides, StringComparer.Ordinal);
            overrides.Remove(id);
            _overrides = overrides;
        }
    }

    /// <summary>
    /// Changes a site's name, timezone, retention, privacy signals, or Core Web Vitals from the dashboard. Stored apart from the settings in code,
    /// which keep being written on every start. A managed site has no settings in code, so its changes, hostnames
    /// too, go to its row. A key left out of <paramref name="patch"/> (or Undefined) is left alone. Every field is
    /// checked before anything changes, since a new timezone clears the built days and a shorter retention
    /// deletes visits, and pruning starts only once the change is saved.
    /// </summary>
    public async Task<JsObject> UpdateSiteAsync(string id, JsObject patch, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(patch);
        await InitAsync(cancellationToken).ConfigureAwait(false);
        var current = _configured.LastOrDefault(site => Id(site) == id) ?? throw new SettingsError("Unknown site", "unknown_site");
        string? name = null;
        if (patch.Prop("name") is not Undefined)
        {
            name = Js.Trim(Js.String(patch.Get("name")));
            if (name.Length == 0 || name.Length > 80)
            {
                throw new SettingsError("A site name is 1 to 80 characters", "site_name");
            }
        }
        string? timezone = null;
        if (patch.Prop("timezone") is not Undefined)
        {
            timezone = Js.String(patch.Get("timezone"));
            if (!Time.IsTimezone(timezone))
            {
                throw new SettingsError("Unknown timezone \"" + timezone + "\"", "unknown_timezone", new JsObject { ["timezone"] = timezone });
            }
        }
        List<string>? hostnames = ManagedSites && patch.Prop("hostnames") is not Undefined && !_remotes.ContainsKey(id)
            ? HostnamesFor(patch.Get("hostnames"), id).ToList()
            : null;
        bool retains = patch.Prop("retentionMonths") is not Undefined;
        double? months = retains && patch.Get("retentionMonths") != null ? Js.Number(patch.Get("retentionMonths")) : null;
        if (retains)
        {
            CheckRetention(id, months);
        }
        object? signals = patch.Prop("privacySignals");
        if (signals is not Undefined)
        {
            CheckPrivacySignals(id, signals);
        }
        object? vitals = patch.Prop("vitals");
        if (vitals is not Undefined)
        {
            CheckVitals(id, vitals);
        }
        if (timezone != null && timezone != Site(id)?.Str("timezone"))
        {
            await ZoneChangedAsync(id, timezone, cancellationToken).ConfigureAwait(false);
        }
        if (ManagedSites)
        {
            var next = current.Clone();
            if (name != null)
            {
                next["name"] = name;
            }
            if (timezone != null)
            {
                next["timezone"] = timezone;
            }
            if (hostnames != null)
            {
                next["hostnames"] = hostnames.Cast<object?>().ToList();
            }
            await Store.UpsertSiteAsync(next, Now(), cancellationToken).ConfigureAwait(false);
            lock (_gate)
            {
                _configured = _configured.Select(site => Id(site) == id ? next : site).ToList();
            }
        }
        else
        {
            var next = _overrides.TryGetValue(id, out var o) ? o.Clone() : new JsObject();
            if (name != null)
            {
                next["name"] = name;
            }
            if (timezone != null)
            {
                next["timezone"] = timezone;
            }
            await Store.SetSiteOverridesAsync(id, next, cancellationToken).ConfigureAwait(false);
            lock (_gate)
            {
                _overrides = new Dictionary<string, JsObject>(_overrides, StringComparer.Ordinal) { [id] = next };
            }
        }
        if (retains)
        {
            await SetRetentionAsync(id, months, cancellationToken).ConfigureAwait(false);
        }
        if (signals is not Undefined)
        {
            await SetPrivacySignalsAsync(id, signals is true, cancellationToken).ConfigureAwait(false);
        }
        if (vitals is not Undefined)
        {
            await SetVitalsAsync(id, vitals is true, cancellationToken).ConfigureAwait(false);
        }
        return Site(id)!;
    }

    // ---- Core Web Vitals

    /// <summary>
    /// Whether a site measures Core Web Vitals. Off unless it is turned on: its tracker then has the code that
    /// measures them built in, which makes it a little larger (see the tracker's vitalsBytes in /api/sites).
    /// </summary>
    public async Task<bool> VitalsAsync(string site, CancellationToken cancellationToken = default) =>
        await Store.SettingAsync("vitals:" + site, cancellationToken).ConfigureAwait(false) == "1";

    /// <summary>Turns a site's <see cref="VitalsAsync"/> setting on or off.</summary>
    public async Task SetVitalsAsync(string site, bool on, CancellationToken cancellationToken = default)
    {
        CheckVitals(site, on);
        await Store.SetSettingAsync("vitals:" + site, on ? "1" : null, cancellationToken).ConfigureAwait(false);
        _vitalsCache.TryRemove(site, out _);
    }

    private void CheckVitals(string site, object? on)
    {
        if (Site(site) == null || _remotes.ContainsKey(site))
        {
            throw new SettingsError("Unknown site", "unknown_site");
        }
        if (on is not bool)
        {
            throw new SettingsError("vitals is true or false", "vitals_bad");
        }
    }

    /// <summary>The setting as vitals hits read it, kept for half a minute so each costs no query.</summary>
    private async Task<bool> MeasuresVitalsAsync(string site, CancellationToken cancellationToken)
    {
        long now = Now();
        if (_vitalsCache.TryGetValue(site, out var cached) && now - cached.At < 30_000)
        {
            return cached.On;
        }
        bool on = await VitalsAsync(site, cancellationToken).ConfigureAwait(false);
        _vitalsCache[site] = (now, on);
        return on;
    }

    // ---- privacy signals

    /// <summary>Whether a request carries Do Not Track or Global Privacy Control, the browser's ask not to be tracked.</summary>
    public static bool AsksNotToTrack(Request request)
    {
        ArgumentNullException.ThrowIfNull(request);
        string? gpc = request.Headers.Get("sec-gpc");
        string? dnt = request.Headers.Get("dnt");
        return (gpc != null && Js.Trim(gpc) == "1") || (dnt != null && Js.Trim(dnt) == "1");
    }

    /// <summary>
    /// Whether a site drops hits from browsers that ask not to be tracked, with Do Not Track (<c>DNT: 1</c>)
    /// or Global Privacy Control (<c>Sec-GPC: 1</c>). Off unless it is turned on; the tracker's data-dnt
    /// stands down in such a browser before it sends anything, and this catches every other hit.
    /// </summary>
    public async Task<bool> PrivacySignalsAsync(string site, CancellationToken cancellationToken = default) =>
        await Store.SettingAsync("signals:" + site, cancellationToken).ConfigureAwait(false) == "1";

    /// <summary>Turns a site's <see cref="PrivacySignalsAsync"/> setting on or off.</summary>
    public async Task SetPrivacySignalsAsync(string site, bool on, CancellationToken cancellationToken = default)
    {
        CheckPrivacySignals(site, on);
        await Store.SetSettingAsync("signals:" + site, on ? "1" : null, cancellationToken).ConfigureAwait(false);
        _signalCache.TryRemove(site, out _);
    }

    private void CheckPrivacySignals(string site, object? on)
    {
        if (Site(site) == null || _remotes.ContainsKey(site))
        {
            throw new SettingsError("Unknown site", "unknown_site");
        }
        if (on is not bool)
        {
            throw new SettingsError("privacySignals is true or false", "privacy_signals_bad");
        }
    }

    /// <summary>The setting as tracker hits read it, asked again once what was read is half a minute old.</summary>
    private async Task<bool> HonoursSignalsAsync(string site, CancellationToken cancellationToken)
    {
        long now = Now();
        if (_signalCache.TryGetValue(site, out var cached) && now - cached.At < 30_000)
        {
            return cached.On;
        }
        bool on = await PrivacySignalsAsync(site, cancellationToken).ConfigureAwait(false);
        _signalCache[site] = (now, on);
        return on;
    }

    // ---- retention

    /// <summary>How many months of visits a site keeps, or null to keep everything (the default).</summary>
    public async Task<long?> RetentionAsync(string site, CancellationToken cancellationToken = default)
    {
        double value = Js.Number(await Store.SettingAsync("retention:" + site, cancellationToken).ConfigureAwait(false));
        return double.IsFinite(value) && value == Math.Floor(value) && RetentionMonths.Contains((long)value) ? (long)value : null;
    }

    /// <summary>
    /// Sets how many months of visits a site keeps (one of <see cref="RetentionMonths"/>, or null for forever).
    /// Deleting a long history takes a while, so it runs in <see cref="IdleAsync"/>, after the answer, with
    /// tracking going on between its pieces, as TS runs it after answering.
    /// </summary>
    public async Task SetRetentionAsync(string site, double? months, CancellationToken cancellationToken = default)
    {
        CheckRetention(site, months);
        await Store.SetSettingAsync("retention:" + site, months == null ? null : Json.Number(months.Value), cancellationToken).ConfigureAwait(false);
        _pruning.Enqueue(site);
    }

    private void CheckRetention(string site, double? months)
    {
        if (Site(site) == null || _remotes.ContainsKey(site))
        {
            throw new SettingsError("Unknown site", "unknown_site");
        }
        if (months != null && !RetentionMonths.Any(m => m == months))
        {
            string list = string.Join(", ", RetentionMonths.Select(Js.Str));
            throw new SettingsError("Keep visits for " + list + " months, or forever", "retention_bad", new JsObject { ["months"] = list });
        }
    }

    /// <summary>Queues work for <see cref="IdleAsync"/>, so it runs after the answer is sent, as TypeScript leaves a promise running.</summary>
    public void Later(Func<Task> work) => _later.Enqueue(work);

    /// <summary>
    /// Runs the work still waiting from earlier calls (<see cref="Later"/> work and a retention change's
    /// deletions). An adapter calls it once the answer is out; the scheduled check and tests wait for it.
    /// </summary>
    /// <remarks>
    /// Work another call has already taken and is still doing is waited for too, so once this returns nothing
    /// queued before the call is still running.
    /// </remarks>
    public async Task IdleAsync()
    {
        Task mine;
        lock (_idling)
        {
            // Listed before it takes anything, so whoever finds the queues empty can see who emptied them.
            mine = DrainAsync();
            _idling.Add(mine);
        }
        try
        {
            await mine.ConfigureAwait(false);
        }
        finally
        {
            lock (_idling)
            {
                _idling.Remove(mine);
            }
        }
        Task[] others;
        lock (_idling)
        {
            others = [.. _idling];
        }
        await Task.WhenAll(others).ConfigureAwait(false);
    }

    /// <summary>
    /// Starts <see cref="IdleAsync"/> apart from the caller when there is work waiting, for an adapter that has just
    /// sent its answer: the work never holds the connection the answer went out on, as waiting for it there would.
    /// </summary>
    internal void IdleSoon()
    {
        if (_later.IsEmpty && _pruning.IsEmpty)
        {
            return;
        }
        _ = Task.Run(IdleAsync);
    }

    private async Task DrainAsync()
    {
        // Apart from the caller from the first step, so a caller that does not wait is never held up.
        await Task.Yield();
        lock (_idling)
        {
            // Nothing is taken until IdleAsync has listed this run.
        }
        while (_later.TryDequeue(out var work))
        {
            try
            {
                await work().ConfigureAwait(false);
            }
            catch (Exception error)
            {
                await Console.Error.WriteLineAsync("Runlight: " + error.Message).ConfigureAwait(false);
            }
        }
        while (_pruning.TryDequeue(out string? only))
        {
            try
            {
                await ApplyRetentionAsync(only, CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception error)
            {
                await Console.Error.WriteLineAsync("Runlight: could not apply retention " + error.Message).ConfigureAwait(false);
            }
        }
    }

    /// <summary>
    /// Days are the site's local days, so a new timezone clears the built ones. Visitor ids recorded before
    /// the change were made per day of the old timezone, and could count one person twice in a new day, so
    /// only days that start after the change are built; earlier ones are always counted visit by visit.
    /// </summary>
    private async Task<long> ZoneChangedAsync(string id, string timezone, CancellationToken cancellationToken)
    {
        long since = Now();
        await Store.ClearRollupsAsync(id, cancellationToken: cancellationToken).ConfigureAwait(false);
        await Store.SetSettingAsync("rollup-zone:" + id, Json.Stringify(new JsObject { ["zone"] = timezone, ["since"] = since }), cancellationToken).ConfigureAwait(false);
        return since;
    }

    /// <summary>
    /// Since when a site's days may be built: 0 for always, or when its timezone last changed. Null when
    /// this process holds a different timezone than the one on record, such as an older copy still running
    /// during a deploy, or one that has not yet seen a change made in the dashboard. It builds nothing for
    /// that site, and reports read the visits themselves for any day not built, so nothing is wrong meanwhile.
    /// </summary>
    private async Task<double?> RollupSinceAsync(JsObject site, CancellationToken cancellationToken)
    {
        string? stored = await Store.SettingAsync("rollup-zone:" + Id(site), cancellationToken).ConfigureAwait(false);
        if (string.IsNullOrEmpty(stored))
        {
            await Store.SetSettingAsync("rollup-zone:" + Id(site), Json.Stringify(new JsObject { ["zone"] = Zone(site), ["since"] = 0L }), cancellationToken).ConfigureAwait(false);
            return 0;
        }
        var zone = Json.Parse(stored) as JsObject;
        return zone?.Str("zone") == Zone(site) ? zone.Num("since") : null;
    }

    /// <summary>
    /// Adds up each site's finished days, so long ranges read a row a day instead of every visit. A day is
    /// built two hours after it ends in the site's timezone, once late engagement has landed, and at most
    /// RollupBatch days a run, so a long history fills in over a few runs. Reports read the raw visits for
    /// any day not built yet, so the numbers are the same either way. Only a visit still going two hours past
    /// midnight, with no 30 minute gap, could add to a day after it is built.
    /// </summary>
    /// <returns>How many days were built.</returns>
    public async Task<int> BuildRollupsAsync(CancellationToken cancellationToken = default)
    {
        // Days rolled up by an earlier way of counting are cleared once, and built again below.
        if (await Store.SettingAsync("rollup-version", cancellationToken).ConfigureAwait(false) != Js.Str(RollupVersion))
        {
            foreach (var site in Sites())
            {
                await Store.ClearRollupsAsync(Id(site), cancellationToken: cancellationToken).ConfigureAwait(false);
            }
            await Store.SetSettingAsync("rollup-version", Js.Str(RollupVersion), cancellationToken).ConfigureAwait(false);
        }
        int built = 0;
        long now = Now();
        // TypeScript builds fewer days a check on a database that caps statements per request (Cloudflare
        // D1); no .NET database does.
        int batch = RollupBatch;
        foreach (var site in Sites())
        {
            string id = Id(site);
            string tz = Zone(site);
            if (_remotes.ContainsKey(id))
            {
                continue;
            }
            double? first = await Store.FirstSeenAsync(id, cancellationToken).ConfigureAwait(false);
            if (first == null)
            {
                continue;
            }
            long cutoff = await RetentionCutoffAsync(id, cancellationToken).ConfigureAwait(false) ?? 0;
            double? since = await RollupSinceAsync(site, cancellationToken).ConfigureAwait(false);
            if (since == null)
            {
                continue;
            }
            var done = new HashSet<string>(await Store.RollupDaysAsync(id, cancellationToken).ConfigureAwait(false), StringComparer.Ordinal);
            string today = Time.LocalDate(now, tz);
            string oldest = Time.LocalDate((long)Math.Max(first.Value, cutoff), tz);
            int made = 0;
            // Newest first, so recent ranges speed up before a long history is done.
            for (string day = Time.AddDays(today, -1); string.CompareOrdinal(day, oldest) >= 0 && made < batch; day = Time.AddDays(day, -1))
            {
                if (done.Contains(day))
                {
                    continue;
                }
                long start = Time.StartOf(day, tz);
                long end = Time.StartOf(Time.AddDays(day, 1), tz);
                if (start < since)
                {
                    break;
                }
                if (now < end + RollupDelayMs || start < cutoff)
                {
                    continue;
                }
                try
                {
                    await Store.BuildRollupDayAsync(id, day, start, end, cancellationToken).ConfigureAwait(false);
                    made++;
                }
                catch (Exception error) when (error is not OperationCanceledException)
                {
                    // Another process building the same day at once loses nothing: the day is there either way.
                    if (!(await Store.RollupDaysAsync(id, cancellationToken).ConfigureAwait(false)).Contains(day, StringComparer.Ordinal))
                    {
                        await Console.Error.WriteLineAsync("Runlight: could not add up " + day + " for " + id + " " + error.Message).ConfigureAwait(false);
                    }
                }
            }
            built += made;
        }
        return built;
    }

    // ---- the assistant

    /// <summary>The dashboard assistant's { provider, model, baseUrl, key }, kept sealed like the mail keys. Null until an owner sets it up.</summary>
    public async Task<JsObject?> AssistantSettingsAsync(CancellationToken cancellationToken = default)
    {
        string? stored = await Store.SettingAsync("assistant", cancellationToken).ConfigureAwait(false);
        string? opened = !string.IsNullOrEmpty(stored) ? Mail.Secret.Unseal(stored, Secret) : null;
        return !string.IsNullOrEmpty(opened) ? Json.Parse(opened) as JsObject : null;
    }

    /// <summary>Saves the assistant's settings; an empty key keeps the one saved for the same provider. Null removes them.</summary>
    public async Task SaveAssistantSettingsAsync(JsObject? input, CancellationToken cancellationToken = default)
    {
        if (input == null)
        {
            await Store.SetSettingAsync("assistant", null, cancellationToken).ConfigureAwait(false);
            return;
        }
        var provider = Assistant.Providers.FirstOrDefault(p => Same(p.Id, input.Prop("provider"))) ?? throw new SettingsError("Choose a provider", "assistant_provider");
        string baseUrl = TrailingSlashes().Replace(Js.Trim(Js.String(Given(input, "baseUrl") ?? "")), "");
        if (baseUrl.Length > 0)
        {
            var parsed = Url.Parse(baseUrl);
            if (parsed == null || (parsed.Protocol != "https:" && parsed.Protocol != "http:"))
            {
                throw new SettingsError("Enter the service's address, starting with https://", "assistant_address_bad");
            }
            if (await Safefetch.MetadataHostAsync(parsed.Hostname, cancellationToken: cancellationToken).ConfigureAwait(false))
            {
                throw new SettingsError(parsed.Hostname + " is a link-local or cloud metadata address, which Runlight never connects to", "address_refused", new JsObject { ["host"] = parsed.Hostname });
            }
        }
        if (baseUrl.Length == 0 && provider.BaseUrl.Length == 0)
        {
            throw new SettingsError("Enter the service's address", "assistant_address");
        }
        string model = Js.Slice(Js.Trim(Js.String(Given(input, "model") ?? "")), 0, 200);
        if (model.Length == 0 && provider.Model.Length == 0)
        {
            throw new SettingsError("Enter the model to use", "assistant_model");
        }
        var before = await AssistantSettingsAsync(cancellationToken).ConfigureAwait(false);
        string key = Js.Trim(Js.String(Given(input, "key") ?? ""));
        // A saved key is kept only for the same service at the same address, so it is never sent somewhere new.
        string beforeBase = before?.Str("baseUrl") ?? "";
        if (key.Length == 0 && before?.Str("provider") == provider.Id && (beforeBase.Length > 0 ? beforeBase : provider.BaseUrl) == (baseUrl.Length > 0 ? baseUrl : provider.BaseUrl))
        {
            key = before?.Str("key") ?? "";
        }
        if (key.Length == 0 && provider.Key == "yes")
        {
            throw new SettingsError("Enter your " + provider.Name + " key", "assistant_key", new JsObject { ["provider"] = provider.Name });
        }
        var settings = new JsObject { ["provider"] = provider.Id, ["model"] = model, ["baseUrl"] = baseUrl, ["key"] = key };
        await Store.SetSettingAsync("assistant", Mail.Secret.Seal(Json.Stringify(settings), Secret), cancellationToken).ConfigureAwait(false);
    }

    /// <summary>The oldest moment a site keeps visits from, or null when it keeps everything.</summary>
    public async Task<long?> RetentionCutoffAsync(string site, CancellationToken cancellationToken = default)
    {
        long? months = await RetentionAsync(site, cancellationToken).ConfigureAwait(false);
        if (months == null)
        {
            return null;
        }
        // Six months before August 31st is February 28th (or 29th), not March 2nd: the day is kept within its month.
        long now = Now();
        long ms = ((now % 1000) + 1000) % 1000;
        var at = DateTimeOffset.FromUnixTimeMilliseconds(now - ms).UtcDateTime;
        long month = at.Month - 1 - months.Value;
        long lastDay = (Time.Utc(at.Year, month + 1, 1) - Time.Utc(at.Year, month, 1)) / 86_400_000;
        return Time.Utc(at.Year, month, Math.Min(at.Day, lastDay), at.Hour, at.Minute, at.Second) + ms;
    }

    /// <summary>Deletes visits older than each site's retention allows. Cheap when there is nothing to delete.</summary>
    private async Task ApplyRetentionAsync(string? only, CancellationToken cancellationToken)
    {
        foreach (var site in Sites())
        {
            string id = Id(site);
            if ((!string.IsNullOrEmpty(only) && id != only) || _remotes.ContainsKey(id))
            {
                continue;
            }
            long? cutoff = await RetentionCutoffAsync(id, cancellationToken).ConfigureAwait(false);
            if (cutoff == null)
            {
                continue;
            }
            await Store.DropBeforeAsync(id, cutoff.Value, cancellationToken).ConfigureAwait(false);
            // Earlier versions let an event join its visit days late, so retention could leave such an event behind
            // once its visit was gone. They are swept once; events can no longer join a visit that late.
            if (!Js.Truthy(await Store.SettingAsync("orphans-swept:" + id, cancellationToken).ConfigureAwait(false)))
            {
                await Store.DropOrphansAsync(id, cutoff.Value, Now(), cancellationToken).ConfigureAwait(false);
                await Store.SetSettingAsync("orphans-swept:" + id, "1", cancellationToken).ConfigureAwait(false);
            }
        }
    }

    // ---- tracking

    /// <summary>The site a page belongs to, or null if it belongs to none.</summary>
    public JsObject? SiteFor(string hostname, string? id = null)
    {
        string host = Sources.StripWww(hostname);
        var remotes = _remotes;
        // A site counted by another install never takes hits here.
        if (remotes.Count > 0)
        {
            var local = Sites().Where(site => !remotes.ContainsKey(Id(site))).ToList();
            if (!string.IsNullOrEmpty(id))
            {
                return remotes.ContainsKey(id) ? null : SiteForAmong(local, host, id);
            }
            return SiteForAmong(local, host);
        }
        return SiteForAmong(Sites(), host, id);
    }

    private static JsObject? SiteForAmong(List<JsObject> sites, string host, string? id = null)
    {
        if (!string.IsNullOrEmpty(id))
        {
            var site = sites.FirstOrDefault(s => Id(s) == id);
            return site != null && (Hostnames(site).Count == 0 || Hostnames(site).Contains(host, StringComparer.Ordinal)) ? site : null;
        }
        if (sites.Count == 1)
        {
            var only = sites[0];
            return Hostnames(only).Count == 0 || Hostnames(only).Contains(host, StringComparer.Ordinal) ? only : null;
        }
        return sites.FirstOrDefault(site => Hostnames(site).Contains(host, StringComparer.Ordinal));
    }

    /// <summary>
    /// A test from a developer's own machine while a site is being set up. A site with no visits yet accepts
    /// hits from localhost and .local or .test names, so the install screen confirms it works; after its first
    /// visit they are ignored again, so local browsing never mixes with real traffic.
    /// </summary>
    private async Task<JsObject?> SetupSiteAsync(string hostname, string? id, CancellationToken cancellationToken)
    {
        string host = Js.Lower(hostname);
        if (host.StartsWith('['))
        {
            host = host[1..];
        }
        if (host.EndsWith(']'))
        {
            host = host[..^1];
        }
        if (!(host is "localhost" or "127.0.0.1" or "::1" || host.EndsWith(".localhost", StringComparison.Ordinal) || host.EndsWith(".local", StringComparison.Ordinal) || host.EndsWith(".test", StringComparison.Ordinal)))
        {
            return null;
        }
        var sites = Sites();
        var site = !string.IsNullOrEmpty(id) ? Site(id) : (sites.Count == 1 ? sites[0] : null);
        if (site == null || _remotes.ContainsKey(Id(site)))
        {
            return null;
        }
        return await Store.LastSeenAsync(Id(site), cancellationToken).ConfigureAwait(false) == null ? site : null;
    }

    /// <summary>
    /// The visitor's address, for the daily visitor hash and the rate limit. Behind a proxy it comes from a
    /// header. By default that is the last X-Forwarded-For entry, which the nearest proxy wrote and a client
    /// cannot choose (Vercel, Netlify, Cloudflare, Caddy, and nginx all append there), then X-Real-IP and
    /// CF-Connecting-IP. Naming one header (after another proxy in front, such as Cloudflare before nginx)
    /// reads only that one. Otherwise it is the connection's address: <paramref name="ip"/>, or else the
    /// request's own RemoteAddress.
    /// </summary>
    public string ClientIp(Request request, string? ip = null)
    {
        ArgumentNullException.ThrowIfNull(request);
        string address = ip ?? request.RemoteAddress;
        if (Trusts(request, address))
        {
            var h = request.Headers;
            string? Last(string name)
            {
                string? value = h.Get(name);
                if (value == null)
                {
                    return null;
                }
                var parts = value.Split(',').Select(Js.Trim).Where(x => x.Length > 0).ToList();
                return parts.Count == 0 ? null : parts[^1];
            }
            string? forwarded = _trustProxy.Header == null
                ? Last("x-forwarded-for") ?? h.Get("x-real-ip") ?? h.Get("cf-connecting-ip")
                : (_trustProxy.Header == "x-forwarded-for" ? Last("x-forwarded-for") : h.Get(_trustProxy.Header));
            if (forwarded != null && Js.Trim(forwarded).Length > 0)
            {
                return WithoutPort(Js.Trim(forwarded));
            }
        }
        return address;
    }

    /// <summary>
    /// A forwarded address without the port some proxies write after it (Azure App Service sends 203.0.113.5:49152,
    /// and the port changes with every connection): an IPv4 address loses its :port, and an IPv6 address in brackets,
    /// with a port after them or not, its brackets and port. Anything else is left as written.
    /// </summary>
    private static string WithoutPort(string address)
    {
        var six = BracketedWithPort().Match(address);
        if (six.Success)
        {
            return six.Groups[1].Value;
        }
        var four = Ipv4WithPort().Match(address);
        return four.Success ? four.Groups[1].Value : address;
    }

    /// <summary>
    /// Whether a request's forwarding headers count. Left at its default, TrustProxy believes them only on a
    /// connection from this computer or a private network, or one whose address the app did not pass on (a
    /// hosting platform's function), since a client reaching the server straight from the internet could write
    /// them itself.
    /// </summary>
    private bool Trusts(Request request, string? address)
    {
        if (!_trustProxy.On)
        {
            return false;
        }
        if (!_trustPrivate || string.IsNullOrEmpty(address) || !Safefetch.PublicAddress(address))
        {
            return true;
        }
        // Said once: a CDN that connects from public addresses needs TrustProxy set, or its visitors all look alike.
        var h = request.Headers;
        if (Volatile.Read(ref _warnDirect) == 1 && (h.Has("x-forwarded-for") || h.Has("x-real-ip") || h.Has("cf-connecting-ip")) && Interlocked.Exchange(ref _warnDirect, 0) == 1)
        {
            Console.Error.WriteLine("Runlight: a request came from a public address with forwarding headers, which are not believed by default, since a client could write them itself and choose its own address. Behind a CDN that connects from public addresses, such as Cloudflare in front of this server, set TrustProxy to the header it sets (cf-connecting-ip) or to true.");
        }
        return false;
    }

    /// <summary>
    /// Today's salt in a site's timezone and, if it still exists, yesterday's. Salts follow the site's own
    /// days, as its reports do, so a visitor is one visitor for the whole of that site's day. Old salts go
    /// on the way.
    /// </summary>
    private async Task<(string Day, string Today, string? Yesterday)> CurrentSaltsAsync(long now, string timezone, CancellationToken cancellationToken)
    {
        string day = Time.LocalDate(now, timezone);
        if (_salts.TryGetValue(timezone, out var cached) && cached.Day == day)
        {
            return cached;
        }
        string today = await Store.SaltAsync(day, Hash.RandomSalt(), cancellationToken).ConfigureAwait(false);
        string? yesterday = await Store.SaltIfExistsAsync(Time.AddDays(day, -1), cancellationToken).ConfigureAwait(false);
        // Kept before old salts go, so dropping yesterday's from the store drops it from here too.
        _salts[timezone] = (day, today, yesterday);
        try
        {
            await DropOldSaltsAsync(now, cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            _salts.TryRemove(timezone, out _);
            throw;
        }
        return _salts.TryGetValue(timezone, out var kept) ? kept : (day, today, yesterday);
    }

    /// <summary>
    /// Deletes every salt no visit can still use. A day's salt counts visitors while it is that day in a site's
    /// timezone, and after midnight only while a visit that began that day there is still going, since it carries
    /// on under the visitor it began with. So a salt lasts its day and the visits that run past it.
    /// </summary>
    private async Task DropOldSaltsAsync(long now, CancellationToken cancellationToken)
    {
        var zones = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        foreach (var site in Sites())
        {
            string zone = Zone(site);
            if (!zones.TryGetValue(zone, out var ids))
            {
                zones[zone] = ids = [];
            }
            ids.Add(Id(site));
        }
        if (zones.Count == 0)
        {
            return;
        }
        var needed = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (timezone, sites) in zones)
        {
            string today = Time.LocalDate(now, timezone);
            needed.Add(today);
            string yesterday = Time.AddDays(today, -1);
            if (await Store.VisitOpenAsync(sites, Time.StartOf(yesterday, timezone), Time.StartOf(today, timezone), now - SessionIdleMs, cancellationToken).ConfigureAwait(false))
            {
                needed.Add(yesterday);
            }
            else if (_salts.TryGetValue(timezone, out var cached) && cached.Day == today)
            {
                // Nor is it kept here: no visit is left for it to find.
                _salts[timezone] = (cached.Day, cached.Today, null);
            }
        }
        await Store.DropSaltsExceptAsync([.. needed], cancellationToken).ConfigureAwait(false);
    }

    /// <summary>The host a proxy says the request was for, read only when proxy headers are trusted, as the client's address is.</summary>
    internal string? ForwardedHost(Request request, string? ip = null) => Trusts(request, ip ?? request.RemoteAddress) ? request.Headers.Get("x-forwarded-host") : null;

    /// <summary>
    /// Handles one tracker request. It never throws for anything but its caller going away: bad input is dropped
    /// quietly, and a hit the store could not take is logged.
    /// </summary>
    /// <param name="request">The tracker's POST.</param>
    /// <param name="ip">The connection's address, when the request does not carry it.</param>
    /// <param name="cancellationToken">Stops the work.</param>
    public async Task CollectAsync(Request request, string? ip = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        try
        {
            await TakeAsync(request, ip, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error) when (error is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            // Analytics must never break the app it counts for.
            await Console.Error.WriteLineAsync("Runlight: could not record an event " + error).ConfigureAwait(false);
        }
    }

    private async Task TakeAsync(Request request, string? ip, CancellationToken cancellationToken)
    {
        double length = Js.Number(request.Headers.Get("content-length") ?? (object)0L);
        if (length > Payload.MaxBody)
        {
            return;
        }
        // Read no more than a tracker hit can be, whatever the length header says (or when there is none).
        byte[] bytes = request.Bytes();
        if (bytes.Length > Payload.MaxBody)
        {
            return;
        }
        var payload = Payload.ParsePayload(Body.Utf8(bytes));
        if (payload == null)
        {
            return;
        }

        string ua = request.Headers.Get("user-agent") ?? "";
        if (Ua.AiAgent(ua) != null || Ua.IsBot(ua))
        {
            return;
        }
        if (_limit != null && !_limit.Allow(ClientIp(request, ip)))
        {
            return;
        }

        // While another process creates or upgrades the tables (an index on a big table takes a while), a hit
        // waits a moment at most and is then dropped, rather than holding its request until that is done.
        if (!await ReadyWithinAsync(TrackerWait, cancellationToken).ConfigureAwait(false))
        {
            return;
        }

        // A database too busy to take the hit right now (every pooled connection held by long reports, or
        // another process writing the SQLite file) gets it a little later, at the time it arrived.
        long now = Now();
        var done = new Progress();
        for (int attempt = 1; ; attempt++)
        {
            try
            {
                await RecordAsync(payload, request, ip, now, done, cancellationToken).ConfigureAwait(false);
                return;
            }
            catch (Exception error) when (attempt < 3 && Busy(error))
            {
                await Task.Delay(500 * attempt, cancellationToken).ConfigureAwait(false);
            }
        }
    }

    /// <summary>
    /// How far recording a hit got: its visit, and which of its writes went in. A hit tried again after a write
    /// failed skips the ones before it, so a visit's counts never take the same hit twice.
    /// </summary>
    private sealed class Progress
    {
        public (string Id, string Visitor)? Session { get; set; }

        public bool Touched { get; set; }

        public bool Engaged { get; set; }
    }

    private async Task RecordAsync(Payload payload, Request request, string? ip, long now, Progress done, CancellationToken cancellationToken)
    {
        // Managed sites load from the database in init, so it must come first.
        await InitAsync(cancellationToken).ConfigureAwait(false);
        var url = payload.Url;
        var site = SiteFor(url.Hostname, payload.Site) ?? await SetupSiteAsync(url.Hostname, payload.Site, cancellationToken).ConfigureAwait(false);
        if (site == null)
        {
            return;
        }
        // A browser that asks not to be tracked, on a site that honours it, is dropped like a bot.
        if (AsksNotToTrack(request) && await HonoursSignalsAsync(Id(site), cancellationToken).ConfigureAwait(false))
        {
            return;
        }

        if (payload.Kind == "engagement")
        {
            await EngagementAsync(site, payload, now, done, cancellationToken).ConfigureAwait(false);
            return;
        }
        if (payload.Kind == "vitals")
        {
            await RecordVitalsAsync(site, payload, now, cancellationToken).ConfigureAwait(false);
            return;
        }

        var page = Sources.ParsePage(url);
        (string Id, string Visitor)? session = done.Session;
        bool reopen = true;
        if (payload.Kind == "event" && payload.PageviewId.Length > 0)
        {
            var pageview = await Store.PageviewAsync(Id(site), payload.PageviewId, cancellationToken).ConfigureAwait(false);
            // An event joins its page's visit unless that visit began longer ago than reports look for its rows
            // (a tab left open for days); it then starts a visit of its own, as any later activity would.
            if (pageview != null && now - pageview.Num("startedAt") < SqlStore.EventTailMs)
            {
                session ??= (pageview.Str("session")!, pageview.Str("visitor")!);
                // A visit idle past the 30 minutes stays ended: the event counts in it without reopening it.
                reopen = now - pageview.Num("lastAt") <= SessionIdleMs;
                if (now - pageview.Num("startedAt") > 3_600_000)
                {
                    await Store.TouchedOldVisitAsync(Id(site), pageview.Long("startedAt"), now - RollupDelayMs + 3_600_000, cancellationToken).ConfigureAwait(false);
                }
            }
        }
        session ??= await SessionForAsync(
            site,
            request,
            ip,
            page,
            payload.Referrer,
            now,
            payload.ScreenWidth,
            payload.ScreenWidth is > 0 or < 0 && payload.ScreenHeight is > 0 or < 0 ? Js.Str(payload.ScreenWidth.Value) + "x" + Js.Str(payload.ScreenHeight.Value) : "",
            payload.Language,
            cancellationToken).ConfigureAwait(false);

        done.Session = session;

        string path = page.Str("path")!;
        if (!done.Touched)
        {
            await Store.TouchSessionAsync(session.Value.Id, now, payload.Kind, path, reopen, cancellationToken).ConfigureAwait(false);
            done.Touched = true;
        }
        await Store.InsertEventAsync(new JsObject
        {
            ["site"] = Id(site),
            ["ts"] = now,
            ["kind"] = payload.Kind,
            ["visitor"] = session.Value.Visitor,
            ["session"] = session.Value.Id,
            ["pageview"] = payload.PageviewId,
            ["path"] = path,
            ["hostname"] = page.Get("hostname"),
            ["title"] = payload.Kind == "pageview" ? payload.Title : "",
            ["name"] = payload.Kind == "event" ? payload.Name : "",
            ["props"] = payload.Props,
            ["engagedMs"] = 0L,
            ["scroll"] = null,
            ["link"] = "",
        }, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// The visitor's open session on a site, or a new one attributed to this request. Shared by tracker hits
    /// and short link clicks.
    /// </summary>
    private async Task<(string Id, string Visitor)> SessionForAsync(
        JsObject site,
        Request request,
        string? ip,
        JsObject page,
        string referrer,
        long now,
        long? screenWidth,
        string screen,
        string language,
        CancellationToken cancellationToken)
    {
        string ua = request.Headers.Get("user-agent") ?? "";
        string address = ClientIp(request, ip);
        var salts = await CurrentSaltsAsync(now, Zone(site), cancellationToken).ConfigureAwait(false);
        string today = Hash.VisitorHash(salts.Today, Id(site), address, ua);
        var candidates = new List<string> { today };
        if (!string.IsNullOrEmpty(salts.Yesterday))
        {
            candidates.Add(Hash.VisitorHash(salts.Yesterday, Id(site), address, ua));
        }
        // One visitor's requests often arrive together (a pageview and the event
        // right after it). Taking turns per visitor means only the first opens a
        // session and the rest find it, instead of each opening its own.
        return await OneAtATimeAsync(Id(site) + ":" + today, async () =>
        {
            var open = await Store.OpenSessionAsync(Id(site), candidates, now - SessionIdleMs, cancellationToken).ConfigureAwait(false);
            if (open != null)
            {
                return (open.Str("id")!, open.Str("visitor")!);
            }

            string id = Hash.RandomId();
            var attribution = Sources.Attribute(page, referrer, Hostnames(site));
            var parsed = Ua.ParseClient(
                ua,
                new JsObject
                {
                    ["brands"] = request.Headers.Get("sec-ch-ua"),
                    ["mobile"] = request.Headers.Get("sec-ch-ua-mobile"),
                    ["platform"] = request.Headers.Get("sec-ch-ua-platform"),
                },
                screenWidth);
            var location = Geo.Locate(request.Headers, address, _geo, Trusts(request, ip ?? request.RemoteAddress));
            var utm = page.Obj("utm")!;
            var row = new JsObject
            {
                ["id"] = id,
                ["site"] = Id(site),
                ["visitor"] = today,
                ["startedAt"] = now,
                ["hostname"] = page.Get("hostname"),
            }
                .With(attribution)
                .With(new JsObject
                {
                    ["utmSource"] = utm.Get("source"),
                    ["utmMedium"] = utm.Get("medium"),
                    ["utmCampaign"] = utm.Get("campaign"),
                    ["utmTerm"] = utm.Get("term"),
                    ["utmContent"] = utm.Get("content"),
                })
                .With(location)
                .With(parsed)
                .With(new JsObject { ["screen"] = screen, ["language"] = language });
            await Store.InsertSessionAsync(row, cancellationToken).ConfigureAwait(false);
            // Another process may have opened this visitor's visit at the same moment: both go on with the earlier.
            var settled = await Store.SettleOpenSessionAsync(Id(site), candidates, now - SessionIdleMs, new JsObject { ["id"] = id, ["visitor"] = today }, cancellationToken).ConfigureAwait(false);
            return (settled.Str("id")!, settled.Str("visitor")!);
        }).ConfigureAwait(false);
    }

    /// <summary>Runs <paramref name="fn"/> after any earlier call with the same key has finished.</summary>
    private async Task<T> OneAtATimeAsync<T>(string key, Func<Task<T>> fn)
    {
        var turn = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task previous;
        lock (_turns)
        {
            previous = _turns.TryGetValue(key, out var p) ? p : Task.CompletedTask;
            _turns[key] = turn.Task;
        }
        try
        {
            await previous.ConfigureAwait(false);
            return await fn().ConfigureAwait(false);
        }
        finally
        {
            lock (_turns)
            {
                if (_turns.TryGetValue(key, out var current) && current == turn.Task)
                {
                    _turns.Remove(key);
                }
            }
            turn.SetResult();
        }
    }

    /// <summary>
    /// Records a page's Core Web Vitals, on a site that measures them, against the pageview they were measured on.
    /// One that names no pageview Runlight recorded, or one from a visit too old for reports to look at, is let go.
    /// </summary>
    private async Task RecordVitalsAsync(JsObject site, Payload payload, long now, CancellationToken cancellationToken)
    {
        if (payload.Vitals == null || !await MeasuresVitalsAsync(Id(site), cancellationToken).ConfigureAwait(false))
        {
            return;
        }
        var pageview = await Store.PageviewAsync(Id(site), payload.PageviewId, cancellationToken).ConfigureAwait(false);
        if (pageview == null || now - pageview.Num("startedAt") >= SqlStore.EventTailMs)
        {
            return;
        }
        // At the page load's own time, however late the report came, so a page load counts on the day it happened.
        await Store.InsertVitalsAsync(new JsObject
        {
            ["site"] = Id(site),
            ["ts"] = pageview.Long("ts"),
            ["session"] = pageview.Get("session"),
            ["pageview"] = payload.PageviewId,
            ["path"] = pageview.Get("path"),
        }.With(payload.Vitals), cancellationToken).ConfigureAwait(false);
    }

    private async Task EngagementAsync(JsObject site, Payload payload, long now, Progress done, CancellationToken cancellationToken)
    {
        if (payload.EngagedMs <= 0)
        {
            return;
        }
        var pageview = await Store.PageviewAsync(Id(site), payload.PageviewId, cancellationToken).ConfigureAwait(false);
        // Reports look for a visit's rows only so long after it began, so later time on it is let go.
        if (pageview == null || now - pageview.Num("startedAt") >= SqlStore.EventTailMs)
        {
            return;
        }
        if (!done.Engaged)
        {
            await Store.AddEngagementAsync(pageview.Str("session")!, payload.EngagedMs, cancellationToken).ConfigureAwait(false);
            done.Engaged = true;
        }
        // Only a visit that began more than an hour ago can belong to a day that is already added up.
        if (now - pageview.Num("startedAt") > 3_600_000)
        {
            await Store.TouchedOldVisitAsync(Id(site), pageview.Long("startedAt"), now - RollupDelayMs + 3_600_000, cancellationToken).ConfigureAwait(false);
        }
        await Store.InsertEventAsync(new JsObject
        {
            ["site"] = Id(site),
            ["ts"] = now,
            ["kind"] = "engagement",
            ["visitor"] = pageview.Get("visitor"),
            ["session"] = pageview.Get("session"),
            ["pageview"] = payload.PageviewId,
            ["path"] = pageview.Get("path"),
            ["hostname"] = pageview.Get("hostname"),
            ["title"] = "",
            ["name"] = "",
            ["props"] = null,
            ["engagedMs"] = payload.EngagedMs,
            ["scroll"] = payload.Scroll,
            ["link"] = "",
        }, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// Records a request from a known AI agent, as the overload with addresses does, for callers that pass
    /// the token by position as they did before addresses were checked.
    /// </summary>
    /// <param name="request">The page request.</param>
    /// <param name="at">When a log reader says the page was served, in epoch milliseconds; now when null.</param>
    /// <param name="cancellationToken">Stops the work.</param>
    public Task<bool> ObserveAsync(Request request, double? at, CancellationToken cancellationToken) =>
        ObserveAsync(request, at, ip: null, agentIp: null, userAgent: null, cancellationToken: cancellationToken);

    /// <summary>
    /// Records a request from a known AI agent. Call it from middleware for every page request; it ignores
    /// everything else and never throws. Agents do not run JavaScript, so the tracker cannot see them.
    ///
    /// The request's address (from <paramref name="ip"/> or a trusted proxy header, as for tracker hits, or
    /// <paramref name="agentIp"/> when a log reader or plugin reports it) is checked against the list the
    /// agent's company publishes and then dropped: only "verified", "mismatch", or "" is kept with the fetch.
    /// </summary>
    /// <param name="request">The page request.</param>
    /// <param name="at">When a log reader says the page was served, in epoch milliseconds; now when null.</param>
    /// <param name="ip">The connection's address, when the request does not carry it.</param>
    /// <param name="agentIp">The agent's address as a report names it, which takes the place of the request's.</param>
    /// <param name="userAgent">
    /// Stands in for the request's User-Agent header when given: a log reader gives the user agent as text,
    /// since a logged one may not be fit for a header.
    /// </param>
    /// <param name="cancellationToken">Stops the work.</param>
    public async Task<bool> ObserveAsync(Request request, double? at = null, string? ip = null, string? agentIp = null, string? userAgent = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        try
        {
            if (request.Method != "GET")
            {
                return false;
            }
            var agent = Ua.AiAgent(userAgent ?? request.Headers.Get("user-agent") ?? "");
            if (agent == null)
            {
                return false;
            }
            var url = new Url(request.Url);
            // Pages, not their assets.
            var m = Extension().Match(url.Pathname);
            if (m.Success && !(Js.Lower(m.Groups[1].Value) is "html" or "htm" or "md" or "txt" or "php"))
            {
                return false;
            }
            string host = Js.Trim((ForwardedHost(request, ip) ?? request.Headers.Get("host") ?? url.Hostname).Split(',')[0]).Split(':')[0];
            await InitAsync(cancellationToken).ConfigureAwait(false);
            var site = SiteFor(host);
            if (site == null)
            {
                return false;
            }
            // A fetch seen as it happens is limited per address, as tracker hits are; a log reader's report is not.
            if (agentIp == null && _fetchLimit != null && !_fetchLimit.Allow(ClientIp(request, ip)))
            {
                return false;
            }
            // A log reader sends when the page was served. Older than a week is dropped, so a first run over
            // an old log does not land as one spike on today; a time ahead of now counts as now.
            long now = Now();
            bool finite = at != null && double.IsFinite(at.Value);
            if (finite && at < now - 7 * 86_400_000L)
            {
                return false;
            }
            long ts = finite && at <= now ? (long)Math.Floor(at!.Value) : now;
            await Store.InsertEventAsync(new JsObject
            {
                ["site"] = Id(site),
                ["ts"] = ts,
                ["kind"] = "fetch",
                ["visitor"] = "",
                ["session"] = "",
                ["pageview"] = "",
                ["path"] = Js.Slice(url.Pathname, 0, 1000),
                ["hostname"] = Sources.StripWww(host),
                // A fetch keeps the result of the address check in title: "verified", "mismatch", or "" when
                // there was nothing to check against. The address itself is not kept.
                ["title"] = AgentCheck.Check(agent, agentIp ?? ClientIp(request, ip), _agentRanges),
                ["name"] = agent.Get("name"),
                ["props"] = new JsObject { ["company"] = agent.Get("company"), ["kind"] = agent.Get("kind") },
                ["engagedMs"] = 0L,
                ["scroll"] = null,
                ["link"] = "",
            }, cancellationToken).ConfigureAwait(false);
            return true;
        }
        catch (Exception error) when (error is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            // Analytics must never break the page it watches, but a failure should still be seen.
            await Console.Error.WriteLineAsync("Runlight: could not record an AI agent fetch " + error.Message).ConfigureAwait(false);
            return false;
        }
    }

    // ---- short links

    /// <summary>
    /// The link domains, read at most every 30 seconds. Every request to a standalone server asks, so this
    /// saves a query on each tracker hit; a change made here clears it at once, one made by another process
    /// within half a minute.
    /// </summary>
    /// <remarks>
    /// Middleware asks on every request to the app, so a database that is down must not take the app down with
    /// it: when the lookup fails, the domains last read stand (none, when there were none), the failure is
    /// said, and the database is asked again in a few seconds. With <paramref name="waitMs"/>, as middleware
    /// in front of an app's own pages asks, the tables are waited for only that long, and tables not ready by
    /// then count the same way, without a word.
    /// </remarks>
    private async Task<HashSet<string>> LinkDomainSetAsync(int? waitMs, CancellationToken cancellationToken)
    {
        long now = Now();
        var cache = _linkDomainCache;
        if (cache != null && now - cache.At < 30_000)
        {
            return cache.Domains;
        }
        HashSet<string> domains;
        try
        {
            if (waitMs == null)
            {
                await InitAsync(cancellationToken).ConfigureAwait(false);
            }
            else if (!await ReadyWithinAsync(waitMs.Value, cancellationToken).ConfigureAwait(false))
            {
                domains = cache?.Domains ?? new HashSet<string>(StringComparer.Ordinal);
                _linkDomainCache = new LinkDomains(now - 30_000 + LinkDomainRetryMs, domains);
                return domains;
            }
            domains = new HashSet<string>(
                (await Store.LinkDomainsAsync(cancellationToken).ConfigureAwait(false)).Select(d => d.Str("domain")!),
                StringComparer.Ordinal);
            _linkDomainCache = new LinkDomains(now, domains);
        }
        catch (Exception error) when (error is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            domains = cache?.Domains ?? new HashSet<string>(StringComparer.Ordinal);
            _linkDomainCache = new LinkDomains(now - 30_000 + LinkDomainRetryMs, domains);
            await Console.Error.WriteLineAsync("Runlight: could not read the link domains " + error.Message).ConfigureAwait(false);
        }
        return domains;
    }

    /// <summary>Clears the cached link domains after one is added or removed.</summary>
    public void ForgetLinkDomains() => _linkDomainCache = null;

    /// <summary>
    /// Handles <c>{linkPath}/{slug}</c> on the app's own domain: in an adapter, send requests under
    /// <see cref="LinkPath"/> to it.
    /// </summary>
    public RequestHandler LinkHandler() => async (request, ip, cancellationToken) =>
    {
        ArgumentNullException.ThrowIfNull(request);
        string path = new Url(request.Url).Pathname;
        // A slug with broken escapes is one no link has.
        string slug = path.StartsWith(LinkPath + "/", StringComparison.Ordinal) ? (Js.DecodeURIComponent(path[(LinkPath.Length + 1)..]) ?? "") : "";
        var found = slug.Length > 0 && !slug.Contains('/', StringComparison.Ordinal) ? await RedirectAsync(request, slug, "", ip, cancellationToken).ConfigureAwait(false) : null;
        return found ?? NotFound();
    };

    /// <summary>
    /// For middleware: when a request arrives on a link domain added in Settings (such as t.example.com),
    /// answers <c>/{slug}</c> there with the redirect, and anything else with a 404. Null for every other host,
    /// so the app carries on as normal, and for the dashboard's own paths, so its owner can always reach it to
    /// remove the domain.
    /// </summary>
    public Task<Response?> LinkDomainResponseAsync(Request request, string? ip = null, CancellationToken cancellationToken = default) =>
        LinkDomainResponseAsync(request, ip, null, cancellationToken);

    /// <summary>
    /// As <see cref="LinkDomainResponseAsync(Request, string?, CancellationToken)"/>, for middleware that stands in
    /// front of an app's own pages: the tables are waited for at most <paramref name="waitMs"/>, and a request that
    /// arrives before they are ready is the app's (null), rather than held until they are.
    /// </summary>
    internal async Task<Response?> LinkDomainResponseAsync(Request request, string? ip, int? waitMs, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(request);
        var url = new Url(request.Url);
        // A forwarded host only counts behind a proxy that sets it; otherwise any client could pick one.
        string given = ForwardedHost(request, ip) ?? request.Headers.Get("host") ?? url.Host;
        string host = Sources.StripWww(Js.Trim(given.Split(',')[0]).Split(':')[0]);
        if (!(await LinkDomainSetAsync(waitMs, cancellationToken).ConfigureAwait(false)).Contains(host))
        {
            return null;
        }
        // Lets the dashboard confirm that requests to this domain reach Runlight.
        if (url.Pathname == LinkDomainCheck)
        {
            return new Response(Json.Stringify(new JsObject { ["runlight"] = true, ["domain"] = host }), 200, new Headers { ["content-type"] = "application/json", ["cache-control"] = "no-store" });
        }
        var bases = RouteBases;
        foreach (string b in bases.Count > 0 ? bases : ["/runlight"])
        {
            if (b != "/" && (url.Pathname == b || url.Pathname.StartsWith(b + "/", StringComparison.Ordinal)))
            {
                return null;
            }
        }
        string slug = Js.DecodeURIComponent(url.Pathname[1..]) ?? "";
        var found = slug.Length > 0 && !slug.Contains('/', StringComparison.Ordinal) ? await RedirectAsync(request, slug, host, ip, cancellationToken).ConfigureAwait(false) : null;
        return found ?? NotFound();
    }

    private static Response NotFound() => new("Not found", 404, new Headers { ["content-type"] = "text/plain; charset=utf-8" });

    /// <summary>
    /// Answers a request for a short link: a redirect to its destination, with the click recorded like a visit
    /// (source, place, device, and any campaign tags on the short URL) but kept out of visitor and pageview
    /// counts. Bots are redirected and not counted. <paramref name="domain"/> is the link domain the request
    /// came in on, or "" for the app's own link path, which answers for every link. Null when no link fits.
    /// </summary>
    public async Task<Response?> RedirectAsync(Request request, string slug, string domain, string? ip = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        await InitAsync(cancellationToken).ConfigureAwait(false);
        var url = new Url(request.Url);
        string host = Sources.StripWww((ForwardedHost(request, ip) ?? request.Headers.Get("host") ?? url.Host).Split(':')[0]);
        var link = await Store.LinkBySlugAsync(slug, cancellationToken).ConfigureAwait(false);
        // The app's own link path answers for every link, so a link whose domain
        // was removed keeps working; a link domain answers only for its own links.
        if (link == null || (domain.Length > 0 && link.Str("domain") != domain))
        {
            return null;
        }
        var site = Site(link.Str("site")) ?? Sites().FirstOrDefault();
        string ua = request.Headers.Get("user-agent") ?? "";
        // Past the tracker's limit for one address a click still redirects, and is not counted.
        if (site != null && Ua.AiAgent(ua) == null && !Ua.IsBot(ua) && request.Method == "GET" && (_limit == null || _limit.Allow(ClientIp(request, ip))))
        {
            try
            {
                long now = Now();
                string first = (request.Headers.Get("accept-language") ?? "").Split(',')[0].Split(';')[0];
                string language = Js.Slice(Js.Trim(first), 0, 35);
                var session = await SessionForAsync(site, request, ip, Sources.ParsePage(url), request.Headers.Get("referer") ?? "", now, null, "", language, cancellationToken).ConfigureAwait(false);
                await Store.TouchSessionAsync(session.Id, now, "click", url.Pathname, cancellationToken: cancellationToken).ConfigureAwait(false);
                await Store.InsertEventAsync(new JsObject
                {
                    ["site"] = Id(site),
                    ["ts"] = now,
                    ["kind"] = "click",
                    ["visitor"] = session.Visitor,
                    ["session"] = session.Id,
                    ["pageview"] = "",
                    ["path"] = Js.Slice(url.Pathname, 0, 1000),
                    ["hostname"] = host,
                    ["title"] = "",
                    ["name"] = link.Get("slug"),
                    ["props"] = null,
                    ["engagedMs"] = 0L,
                    ["scroll"] = null,
                    ["link"] = link.Get("id"),
                }, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception error) when (error is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
            {
                // A failed count must never break the redirect.
                await Console.Error.WriteLineAsync("Runlight: could not record a link click " + error.Message).ConfigureAwait(false);
            }
        }
        return new Response("", 302, new Headers { ["location"] = link.Str("url")!, ["cache-control"] = "no-store", ["referrer-policy"] = "no-referrer-when-downgrade" });
    }

    // ---- the scheduled check

    /// <summary>
    /// Scheduled upkeep, safe to run every minute. It rotates salts, sends the email reports that are due,
    /// deletes visits past each site's retention, and builds daily rollups. It also rereads sites, their
    /// dashboard settings, and connected installs, so a change made by another process sharing the database
    /// shows up here too. A check still running when the next is asked for is shared, never run twice at once;
    /// one asked for from inside a check does nothing more.
    /// </summary>
    /// <returns>{ ok: true, reports: { sent, failed } }.</returns>
    public Task<JsObject> CheckAsync(CancellationToken cancellationToken = default)
    {
        if (InCheck.Value)
        {
            return Task.FromResult(new JsObject { ["ok"] = true, ["reports"] = Counts(0, 0) });
        }
        Task<JsObject> checking;
        lock (_gate)
        {
            checking = _checking ??= SharedCheckAsync();
        }
        return checking.WaitAsync(cancellationToken);
    }

    private async Task<JsObject> SharedCheckAsync()
    {
        // Always finishes after the caller has recorded it, so the cleanup below never runs first.
        await Task.Yield();
        InCheck.Value = true;
        try
        {
            return await RunCheckAsync(CancellationToken.None).ConfigureAwait(false);
        }
        finally
        {
            lock (_gate)
            {
                _checking = null;
            }
        }
    }

    /// <summary>
    /// Uses the agents' address lists downloaded by any process sharing this database, and downloads them again
    /// when UpdateAgentRanges is on and the last try was a day ago or more. A list that cannot be fetched or read
    /// keeps the copy it replaces; a failed day is not retried until the next day.
    /// </summary>
    private async Task RefreshAgentRangesAsync(CancellationToken cancellationToken)
    {
        try
        {
            string? stored = await Store.SettingAsync("agent-ranges", cancellationToken).ConfigureAwait(false);
            // Fetched is when each list was downloaded; a copy saved before it was kept has only its one time, for all of them.
            (long At, Dictionary<string, IReadOnlyList<string>> Lists, Dictionary<string, long> Fetched)? saved = null;
            if (stored != null)
            {
                try
                {
                    var parsed = Json.Parse(stored) as JsObject;
                    double read = Js.Number(parsed?.Get("at"));
                    long at = double.IsFinite(read) ? (long)read : 0;
                    var lists = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal);
                    var fetched = new Dictionary<string, long>(StringComparer.Ordinal);
                    var times = parsed?.Get("fetched") as JsObject;
                    if (parsed?.Get("lists") is JsObject given)
                    {
                        foreach (var (url, list) in given)
                        {
                            var prefixes = AgentCheck.ReadRangeList(AgentCheck.AsPublished(list as List<object?>));
                            if (prefixes == null)
                            {
                                continue;
                            }
                            lists[url] = prefixes;
                            double when = times == null ? double.NaN : Js.Number(times.Get(url));
                            fetched[url] = double.IsFinite(when) && when != 0 ? (long)when : (times != null ? 0 : at);
                        }
                    }
                    saved = (at, lists, fetched);
                }
                catch (JsonParseException)
                {
                }
            }
            if (UpdateAgentRanges && (saved == null || Now() - saved.Value.At >= AgentRangesEveryMs))
            {
                var lists = saved == null ? new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal) : new Dictionary<string, IReadOnlyList<string>>(saved.Value.Lists, StringComparer.Ordinal);
                var fetched = saved == null ? new Dictionary<string, long>(StringComparer.Ordinal) : new Dictionary<string, long>(saved.Value.Fetched, StringComparer.Ordinal);
                foreach (string url in AgentCheck.BundledUrls)
                {
                    var fresh = await AgentCheck.DownloadRangeListAsync(url, Fetcher, cancellationToken: cancellationToken).ConfigureAwait(false);
                    if (fresh != null)
                    {
                        lists[url] = fresh;
                        fetched[url] = Now();
                    }
                }
                saved = (Now(), lists, fetched);
                var save = new JsObject();
                foreach (var (url, list) in lists)
                {
                    save[url] = list.Cast<object?>().ToList();
                }
                var times = new JsObject();
                foreach (var (url, when) in fetched)
                {
                    times[url] = when;
                }
                await Store.SetSettingAsync("agent-ranges", Json.Stringify(new JsObject { ["at"] = saved.Value.At, ["lists"] = save, ["fetched"] = times }), cancellationToken).ConfigureAwait(false);
            }
            // A downloaded list stands in for the one that came with this version only while it is the newer of the two.
            double shippedAt = Importers.Http.ParseDate(AgentCheck.BundledFetchedAt);
            long shipped = double.IsFinite(shippedAt) ? (long)shippedAt : 0;
            var inUse = new Dictionary<string, IReadOnlyList<string>>(AgentCheck.Bundled, StringComparer.Ordinal);
            if (saved != null)
            {
                foreach (var (url, list) in saved.Value.Lists)
                {
                    if (saved.Value.Fetched.GetValueOrDefault(url) >= shipped)
                    {
                        inUse[url] = list;
                    }
                }
            }
            _agentRanges = inUse;
        }
        catch (Exception error) when (error is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            await Console.Error.WriteLineAsync("Runlight: could not update the AI agents' address lists " + error.Message).ConfigureAwait(false);
        }
    }

    private async Task<JsObject> RunCheckAsync(CancellationToken cancellationToken)
    {
        await InitAsync(cancellationToken).ConfigureAwait(false);
        // Requests take a current schema version on trust; the scheduled check goes over every table and index.
        await Store.MigrateAsync(true, cancellationToken).ConfigureAwait(false);
        if (ManagedSites)
        {
            var sites = await Store.SitesAsync(cancellationToken).ConfigureAwait(false);
            lock (_gate)
            {
                _configured = sites;
            }
            await LoadRemotesAsync(cancellationToken).ConfigureAwait(false);
        }
        // A name or timezone changed in the dashboard by another process reaches this one too.
        _overrides = await Store.SiteOverridesAsync(cancellationToken).ConfigureAwait(false);
        await RefreshAgentRangesAsync(cancellationToken).ConfigureAwait(false);
        _salts.Clear();
        foreach (string timezone in Sites().Select(Zone).Distinct(StringComparer.Ordinal))
        {
            await CurrentSaltsAsync(Now(), timezone, cancellationToken).ConfigureAwait(false);
        }
        await DropOldSaltsAsync(Now(), cancellationToken).ConfigureAwait(false);
        // Sign-in counts worked out from an address go once their window ends, and their hashing keys after a day.
        await Accounts.Throttle.SweepAsync(Store, Now(), cancellationToken).ConfigureAwait(false);
        await Accounts.Lockout.SweepAsync(Store, Now(), cancellationToken).ConfigureAwait(false);
        // Every site's retention covers any one site's that is still waiting.
        _pruning.Clear();
        await ApplyRetentionAsync(null, cancellationToken).ConfigureAwait(false);
        if (Now() - _optimizedAt >= 86_400_000)
        {
            _optimizedAt = Now();
            await Store.OptimizeAsync(cancellationToken: cancellationToken).ConfigureAwait(false);
        }
        else
        {
            // Between the daily runs, a large import or a busy first day still gets statistics that fit it.
            await Store.OptimizeAsync(true, cancellationToken).ConfigureAwait(false);
        }
        await BuildRollupsAsync(cancellationToken).ConfigureAwait(false);
        return new JsObject { ["ok"] = true, ["reports"] = await SendReportsAsync(cancellationToken).ConfigureAwait(false) };
    }

    // ---- helpers

    /// <summary>
    /// Gathers planner statistics again if the events have outgrown them, at most once an hour, so an app
    /// that never runs the scheduled check still reads its reports with statistics that fit its data.
    /// </summary>
    public async Task FreshenStatisticsAsync(CancellationToken cancellationToken = default)
    {
        if (Now() - _freshenedAt < 3_600_000)
        {
            return;
        }
        _freshenedAt = Now();
        await Store.OptimizeAsync(true, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>True for a database that could not take a statement just now and may a moment later.</summary>
    private static bool Busy(Exception error) => BusyMessage().IsMatch(error.Message);

    /// <summary>A key's value as TS reads <c>input.key ?? fallback</c>: null for a key that is absent, null, or undefined.</summary>
    private static object? Given(JsObject input, string key) => input.Get(key) is Undefined ? null : input.Get(key);

    /// <summary>JavaScript's ===, for the values JSON holds.</summary>
    private static bool Same(object? a, object? b)
    {
        if (a is string x && b is string y)
        {
            return x == y;
        }
        if (a is null || b is null)
        {
            return a is null && b is null;
        }
        if (a is Undefined || b is Undefined)
        {
            return a is Undefined && b is Undefined;
        }
        if (a is bool p && b is bool q)
        {
            return p == q;
        }
        if (a is string || b is string || a is bool || b is bool)
        {
            return false;
        }
        if (Json.TryNumberOf(a, out double m) && Json.TryNumberOf(b, out double n))
        {
            return m == n;
        }
        return ReferenceEquals(a, b);
    }

    private static Regex MakeEmail()
    {
        var spaces = new StringBuilder();
        for (int c = 0; c <= 0xffff; c++)
        {
            if (Js.IsSpace((char)c))
            {
                spaces.Append((char)c);
            }
        }
        string part = "[^" + spaces + "@<>\"]+";
        return new Regex("^" + part + "@" + part + "\\." + part + "\\z", RegexOptions.CultureInvariant);
    }

    [GeneratedRegex("^\\[([^\\]]*)\\](?::[0-9]+)?\\z", RegexOptions.CultureInvariant)]
    private static partial Regex BracketedWithPort();

    [GeneratedRegex("^([0-9]{1,3}(?:\\.[0-9]{1,3}){3}):[0-9]+\\z", RegexOptions.CultureInvariant)]
    private static partial Regex Ipv4WithPort();

    [GeneratedRegex("^/+|/+\\z", RegexOptions.CultureInvariant)]
    private static partial Regex EdgeSlashes();

    [GeneratedRegex("/+\\z", RegexOptions.CultureInvariant)]
    private static partial Regex TrailingSlashes();

    [GeneratedRegex("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\\z", RegexOptions.CultureInvariant)]
    private static partial Regex SiteId();

    [GeneratedRegex("^https?://", RegexOptions.CultureInvariant)]
    private static partial Regex Scheme();

    [GeneratedRegex("[/:][^\\n\\r\\u2028\\u2029]*\\z", RegexOptions.CultureInvariant)]
    private static partial Regex PathOrPort();

    [GeneratedRegex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}\\z", RegexOptions.CultureInvariant)]
    private static partial Regex Domain();

    [GeneratedRegex("[^a-zA-Z0-9._-]", RegexOptions.CultureInvariant)]
    private static partial Regex NotIdChar();

    [GeneratedRegex("[^a-z0-9._-]", RegexOptions.CultureInvariant)]
    private static partial Regex NotLowerIdChar();

    [GeneratedRegex("^[^a-zA-Z0-9]+", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)]
    private static partial Regex LeadingNotAlphanumeric();

    [GeneratedRegex("\\.([a-zA-Z0-9]+)\\z", RegexOptions.CultureInvariant)]
    private static partial Regex Extension();

    [GeneratedRegex("timeout exceeded when trying to connect|connection timeout|no MySQL connection was free|SQLITE_BUSY|database is locked|connection pool has been exhausted|All pooled connections are in use", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex BusyMessage();
}
