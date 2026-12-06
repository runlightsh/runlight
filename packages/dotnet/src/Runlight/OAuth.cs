using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Runlight.Accounts;
using Runlight.Http;
using Runlight.Store;

namespace Runlight;

/// <summary>
/// What OAuth needs from the Runlight and its routes, as delegates the core supplies: the store, the clock, the
/// sites, the client's address, and who is asking.
/// </summary>
public sealed class OAuthContext
{
    public required SqlStore Store { get; init; }

    /// <summary>The server's secret, which seals what is kept in the database (the Runlight's secret).</summary>
    public string? Secret { get; init; }

    /// <summary>The base path the routes answer at.</summary>
    public required string Base { get; init; }

    /// <summary>The clock, in epoch milliseconds (the Runlight's now).</summary>
    public required Func<long> Now { get; init; }

    /// <summary>The Runlight's init(): the tables made and the sites ready.</summary>
    public required Func<CancellationToken, Task> Init { get; init; }

    /// <summary>The Runlight's clientIp(request, context), given the connection's address (the context's ip, or null).</summary>
    public required Func<Request, string?, string> ClientIp { get; init; }

    /// <summary>The Runlight's sites(): each with at least id and name.</summary>
    public required Func<CancellationToken, Task<List<JsObject>>> Sites { get; init; }

    /// <summary>The Runlight's site(id): the site, or null when there is none by that id.</summary>
    public required Func<string, CancellationToken, Task<JsObject?>> Site { get; init; }

    /// <summary>Whether the Runlight's remote(id) is not null: a site served by another install.</summary>
    public required Func<string, CancellationToken, Task<bool>> IsRemote { get; init; }

    /// <summary>Whether the request comes from someone who may connect apps.</summary>
    public required Func<Request, CancellationToken, Task<bool>> IsOwner { get; init; }

    /// <summary>The app's sign-in page, when it has one.</summary>
    public string? SignIn { get; init; }

    /// <summary>Whether the request comes from someone signed in who may only read.</summary>
    public Func<Request, CancellationToken, Task<bool>>? IsReader { get; init; }

    /// <summary>
    /// Whether Runlight's own accounts are on, so an app's sign-in (the account scope) acts as the person who allowed it.
    /// Without them it acts as the owner, so only the owner may allow one.
    /// </summary>
    public bool Personal { get; init; }

    /// <summary>The id of the account signed in, when accounts are on.</summary>
    public Func<Request, CancellationToken, Task<string?>>? AccountOf { get; init; }

    /// <summary>Notes who made a token; false takes it back (accounts' tokenMade).</summary>
    public Func<JsObject, string, CancellationToken, Task<bool>>? TokenMade { get; init; }

    /// <summary>The token the consent form sends back in its csrf field, for the app's own check of where it comes from.</summary>
    public Func<string>? Csrf { get; init; }

    /// <summary>Whether the request comes from an account kept to one site, which connects no apps and is told so in its own words.</summary>
    public Func<Request, CancellationToken, Task<bool>>? IsSiteOnly { get; init; }

    /// <summary>Whether sites are managed in the dashboard, so a CMS plugin may be given a new one.</summary>
    public bool ManagedSites { get; init; }

    /// <summary>The Runlight's addSite(input), for a CMS plugin whose domain no site counts yet.</summary>
    public Func<JsObject, CancellationToken, Task<JsObject>>? AddSite { get; init; }

    private RateLimit? _registrations;

    /// <summary>
    /// Registrations counted per address in memory, as the TypeScript does, so nothing about an address is ever
    /// written to the database. Made on first use, with the Runlight's clock.
    /// </summary>
    internal RateLimit Registrations => LazyInitializer.EnsureInitialized(ref _registrations, () => new RateLimit(OAuth.RegistrationsPerMinute, Now));
}

/// <summary>
/// OAuth for the MCP server, so apps that connect only through OAuth (the Claude and ChatGPT web connectors) can
/// reach it. Runlight is both the resource and the authorization server.
/// </summary>
/// <remarks>
/// /.well-known/oauth-protected-resource names the MCP endpoint and this server.
/// /.well-known/oauth-authorization-server lists the endpoints below.
/// POST /oauth/register lets a client register itself (public clients, no secret).
/// /oauth/authorize asks the signed-in owner to allow the client, every site or one.
/// POST /oauth/token swaps the one-time code, checked with PKCE, for a token.
///
/// The token is an ordinary API token, so it appears in Settings, API and AI, beside the others, and deleting it
/// there disconnects the app. It reads stats, or with the "manage" scope (asked for by a Runlight hub) it also
/// changes one site's settings. With the "account" scope (asked for by the Runlight apps for iPhone and Mac, as Sign
/// in with Runlight) it acts as the account that allowed it: whatever that person can read and change. With the
/// "cms" scope (asked for by the WordPress, Drupal, and Craft plugins) it is
/// the site's dashboard key, which only opens its read-only dashboard in the CMS, and the answer also carries the
/// site's agents key, so connecting fills in the plugin's settings.
/// </remarks>
public static class OAuth
{
    public const long CodeMs = 5 * 60_000;

    /// <summary>
    /// The scope the MCP endpoint offers. An MCP client asks for every scope it is offered, so it is offered only
    /// read: manage and cms are for a hub and the CMS plugins, which ask for them by name.
    /// </summary>
    public const string McpScope = "read";

    private static readonly string[] Scopes = ["read", "manage", "cms", "account"];

    /// <summary>An app stored before client ids were signed, which never finished connecting within a day, is removed.</summary>
    public const long UnusedClientMs = 86_400_000;

    /// <summary>Registrations one address may make a minute.</summary>
    public const int RegistrationsPerMinute = 10;

    /// <summary>The longest client id, which carries the app's name and redirect addresses.</summary>
    public const int MaxClientId = 2048;

    /// <summary>
    /// Where the per-address count of registrations is kept. TypeScript keeps it in memory per install; here, as in
    /// PHP, it lives in the install's settings, keyed by a hash of the address, so every process shares it.
    /// </summary>

    private const string Space = "\\t\\n\\u000B\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF";

    private static readonly KeyValuePair<string, string>[] Cors =
    [
        new("access-control-allow-origin", "*"),
        new("access-control-allow-headers", "authorization, content-type, mcp-protocol-version"),
        new("access-control-allow-methods", "GET, POST, OPTIONS"),
    ];

    private static readonly Regex StoredId = new("^[a-f0-9]{32}\\z", RegexOptions.CultureInvariant);
    private static readonly Regex SignedId = new("^([A-Za-z0-9_-]{1,2000})\\.([a-f0-9]{64})\\z", RegexOptions.CultureInvariant);
    private static readonly Regex Https = new("^https://[^/]+", RegexOptions.CultureInvariant);
    private static readonly Regex Loopback = new("^http://(localhost|127\\.0\\.0\\.1|\\[::1\\])(:[0-9]+)?/", RegexOptions.CultureInvariant);
    private static readonly Regex Native = new("^[a-z][a-z0-9-]*(\\.[a-z0-9-]+)+:/[^/]", RegexOptions.CultureInvariant);
    private static readonly Regex Challenge = new("^[A-Za-z0-9_-]{43,128}\\z", RegexOptions.CultureInvariant);
    private static readonly Regex Spaces = new("[" + Space + "]+", RegexOptions.CultureInvariant);

    private static readonly Regex TrailingDots = new("\\.+\\z", RegexOptions.CultureInvariant);

    /// <summary>
    /// The key a CMS plugin reports AI agents reading a site's pages with: made on first ask, or a new one that
    /// replaces it. It is kept sealed with the server's secret, as the mail service's keys are, so a copied
    /// database alone cannot report for the site; one kept before as plain text is sealed the next time it is read.
    /// </summary>
    public static async Task<string> AgentsKeyAsync(SqlStore store, string? secret, string site, bool replace = false, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(store);
        string name = "observe-key:" + site;
        if (!replace)
        {
            string made = Mail.Secret.Seal("rlo_" + Hash.RandomId(20), secret);
            string stored = await store.SettingOrAddAsync(name, () => made, cancellationToken).ConfigureAwait(false);
            string? opened = OpenAgentsKey(stored, secret);
            if (opened != null && stored.StartsWith("rlo_", StringComparison.Ordinal))
            {
                await store.SetSettingAsync(name, Mail.Secret.Seal(opened, secret), cancellationToken).ConfigureAwait(false);
            }
            // One sealed under a secret the server no longer has cannot be shown or checked, so it is replaced.
            if (opened != null)
            {
                return opened;
            }
        }
        string key = "rlo_" + Hash.RandomId(20);
        await store.SetSettingAsync(name, Mail.Secret.Seal(key, secret), cancellationToken).ConfigureAwait(false);
        return key;
    }

    /// <summary>A site's agents key as kept in its setting: sealed, or plain text from before keys were sealed. Null when it cannot be opened.</summary>
    public static string? OpenAgentsKey(string stored, string? secret) =>
        stored.StartsWith("rlo_", StringComparison.Ordinal) ? stored : Mail.Secret.Unseal(stored, secret);

    /// <summary>A redirect address's host as a site's domains are kept: lowercase, with no port and no www.</summary>
    private static string SiteHost(string redirect)
    {
        string host = TrailingDots.Replace(Js.Lower(new Url(redirect).Hostname), "");
        return host.StartsWith("www.", StringComparison.Ordinal) ? host[4..] : host;
    }

    private static string Base64url(string text) => Crypto.Base64url(Js.Utf8(text));

    /// <summary>The key client ids are signed with, made on first use and kept in the database for every process.</summary>
    private static async Task<string> ClientKeyAsync(OAuthContext ctx, CancellationToken cancellationToken)
    {
        // Written only if no other request wrote one first, so every process signs with the same key.
        return await ctx.Store.SettingOrAddAsync("oauth-key", () => Hash.RandomId(32), cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// The app a client id names, and where to note that it connected. A new id carries the app's name and
    /// addresses, signed, so registering stores nothing and a flood of registrations fills nothing. Ids from before
    /// that were stored.
    /// </summary>
    private static async Task<(JsObject Client, string UsedKey)?> ClientForAsync(OAuthContext ctx, string id, CancellationToken cancellationToken)
    {
        if (StoredId.IsMatch(id))
        {
            string? stored = await ctx.Store.SettingAsync("oauth-client:" + id, cancellationToken).ConfigureAwait(false);
            return !string.IsNullOrEmpty(stored) ? ((JsObject)Json.Parse(stored)!, "oauth-client:" + id) : null;
        }
        var parts = SignedId.Match(id);
        if (!parts.Success || id.Length > MaxClientId)
        {
            return null;
        }
        string key = await ClientKeyAsync(ctx, cancellationToken).ConfigureAwait(false);
        if (!ConstantTimeEqual(parts.Groups[2].Value, Hash.Hmac(key, parts.Groups[1].Value)))
        {
            return null;
        }
        var meta = (JsObject)Json.Parse(Js.Decode(Crypto.FromBase64url(parts.Groups[1].Value)))!;
        string usedKey = "oauth-used:" + Hash.Sha256(id);
        string? used = await ctx.Store.SettingAsync(usedKey, cancellationToken).ConfigureAwait(false);
        var client = new JsObject { ["name"] = meta.Get("n"), ["redirects"] = meta.Get("r"), ["createdAt"] = meta.Get("t") };
        if (!string.IsNullOrEmpty(used))
        {
            client.Set("usedAt", Js.Number(used));
        }
        return (client, usedKey);
    }

    private static bool ConstantTimeEqual(string a, string b) => a.Length == b.Length && Crypto.SameText(a, b);

    private static string Esc(string value) => Pages.Esc(value);

    private static Response JsonAnswer(object? body, int status = 200)
    {
        var headers = new Headers { ["content-type"] = "application/json; charset=utf-8", ["cache-control"] = "no-store", ["x-content-type-options"] = "nosniff" };
        foreach (var e in Cors)
        {
            headers.Set(e.Key, e.Value);
        }
        return new Response(Json.Stringify(body), status, headers);
    }

    private static Response OauthError(string error, string description, int status = 400) =>
        JsonAnswer(new JsObject { ["error"] = error, ["error_description"] = description }, status);

    /// <summary>base64url of SHA-256, as PKCE's S256 method compares.</summary>
    public static string S256(string verifier) => Crypto.Base64url(Crypto.Sha256(verifier));

    /// <summary>
    /// Where an app may be sent back to: an https address, one on this computer, or a native app's own address as
    /// RFC 8252 describes, a scheme named for a domain it owns such as sh.runlight.mac:/oauth. Another app could claim
    /// the same scheme on a phone, so the code is only good with the PKCE verifier the real app kept.
    /// </summary>
    private static bool AllowedRedirect(string value) => (Https.IsMatch(value) || Loopback.IsMatch(value) || Native.IsMatch(value)) && Url.CanParse(value);

    /// <summary>What the consent page names as where the answer goes: the site's host, or a native app's scheme.</summary>
    private static string Destination(string redirect)
    {
        var to = new Url(redirect);
        return to.Protocol is "https:" or "http:" ? to.Host : to.Protocol[..^1];
    }

    /// <summary>The most an OAuth request's body may be: a registration, a consent form, or a code swap is far smaller.</summary>
    public const int MaxBodyBytes = 64 * 1024;

    /// <summary>Whether a request's body is past the cap, by the length it declares or the length it has.</summary>
    private static bool TooLarge(Request request) =>
        request.Bytes().Length > MaxBodyBytes || Js.Number(request.Headers.Get("content-length") ?? "0") > MaxBodyBytes;

    private static Response BodyTooLarge() => OauthError("invalid_request", "Send a smaller body", 413);

    /// <summary>The URL that a 401 from the MCP endpoint points clients at, to start OAuth.</summary>
    public static string ResourceMetadataUrl(string origin, string basePath) => origin + basePath + "/.well-known/oauth-protected-resource";

    private static List<object?> Strings(params string[] values) => [.. values];

    /// <summary>
    /// Answers the OAuth paths, or returns null for anything else. <paramref name="path"/> is relative to the routes'
    /// base; the two well-known documents are also answered at the site's root (<c>/.well-known/...</c>) for clients
    /// that look there. <paramref name="ip"/> is the context's address (the connection's).
    /// </summary>
    public static async Task<Response?> OAuthResponseAsync(OAuthContext ctx, Request request, string path, Url url, string? ip = null, CancellationToken cancellationToken = default)
    {
        string basePath = ctx.Base;
        string issuer = url.Origin + basePath;
        string known = path;
        if (request.Method == "OPTIONS" && (known.StartsWith("/.well-known/oauth-", StringComparison.Ordinal) || known.StartsWith("/.well-known/openid-configuration", StringComparison.Ordinal) || path.StartsWith("/oauth/", StringComparison.Ordinal)))
        {
            return new Response("", 204, new Headers(Cors));
        }

        if (known.StartsWith("/.well-known/oauth-protected-resource", StringComparison.Ordinal))
        {
            return JsonAnswer(new JsObject
            {
                ["resource"] = issuer + "/mcp",
                ["authorization_servers"] = Strings(issuer),
                ["scopes_supported"] = Strings(McpScope),
                ["bearer_methods_supported"] = Strings("header"),
            });
        }
        if (known.StartsWith("/.well-known/oauth-authorization-server", StringComparison.Ordinal) || known.StartsWith("/.well-known/openid-configuration", StringComparison.Ordinal))
        {
            return JsonAnswer(new JsObject
            {
                ["issuer"] = issuer,
                ["authorization_endpoint"] = issuer + "/oauth/authorize",
                ["token_endpoint"] = issuer + "/oauth/token",
                ["registration_endpoint"] = issuer + "/oauth/register",
                ["response_types_supported"] = Strings("code"),
                ["grant_types_supported"] = Strings("authorization_code"),
                ["code_challenge_methods_supported"] = Strings("S256"),
                ["token_endpoint_auth_methods_supported"] = Strings("none"),
                ["scopes_supported"] = Strings(Scopes),
            });
        }

        if (path == "/oauth/register" && request.Method == "POST")
        {
            await ctx.Init(cancellationToken).ConfigureAwait(false);
            if (!ctx.Registrations.Allow(ctx.ClientIp(request, ip)))
            {
                return OauthError("invalid_client_metadata", "Too many registrations from this address. Wait a minute and try again.", 429);
            }
            // Capped here, since not every host caps a request body before it reaches the app.
            if (TooLarge(request))
            {
                return BodyTooLarge();
            }
            object? body = Js.ParseJson(request.Text(), out object? parsed) ? parsed : null;
            object? uris = body != null && Js.IsObject(body) ? Js.Get(body, "redirect_uris") : null;
            var redirects = new List<string>();
            if (uris is List<object?> list)
            {
                redirects = list.OfType<string>().Where(AllowedRedirect).Take(10).ToList();
            }
            if (redirects.Count == 0)
            {
                return OauthError("invalid_redirect_uri", "Register at least one https redirect address, or a native app's own scheme such as com.example.app:/callback");
            }
            object? name = body != null && Js.IsObject(body) ? Js.Get(body, "client_name") : null;
            return await RegisterAsync(ctx, name as string ?? "An app", redirects, cancellationToken).ConfigureAwait(false);
        }

        if (path == "/oauth/authorize" && (request.Method == "GET" || request.Method == "POST"))
        {
            return await AuthorizeAsync(ctx, request, url, cancellationToken).ConfigureAwait(false);
        }

        if (path == "/oauth/token" && request.Method == "POST")
        {
            return await TokenAsync(ctx, request, cancellationToken).ConfigureAwait(false);
        }

        return null;
    }

    private static async Task<Response> AuthorizeAsync(OAuthContext ctx, Request request, Url url, CancellationToken cancellationToken)
    {
        string basePath = ctx.Base;
        await ctx.Init(cancellationToken).ConfigureAwait(false);
        var tr = Messages.Translator(Messages.AcceptedLanguage(request));
        string lang = tr.Lang;
        if (request.Method == "POST" && TooLarge(request))
        {
            return BodyTooLarge();
        }
        var form = request.Method == "POST" ? new SearchParams(request.Text()) : url.SearchParams;
        string clientId = form.Get("client_id") ?? "";
        var client = (await ClientForAsync(ctx, clientId, cancellationToken).ConfigureAwait(false))?.Client;
        string redirect = form.Get("redirect_uri") ?? "";
        // Without a known client and one of its own addresses there is nowhere safe to send an answer.
        // An address that does not parse, from an app registered before those were refused, is no address of its own.
        if (client == null || !(client.Get("redirects") is List<object?> registered && registered.Any(r => r is string s && s == redirect)) || !Url.CanParse(redirect))
        {
            return Page(lang, tr.Html("oauth.unregisteredTitle"), "<p>" + tr.Html("oauth.startAgain") + "</p>", 400);
        }
        Response Back(params (string Key, string Value)[] parameters)
        {
            var to = new Url(redirect);
            var query = to.SearchParams;
            foreach (var (k, v) in parameters)
            {
                query.Set(k, v);
            }
            string? state = form.Get("state");
            if (!string.IsNullOrEmpty(state))
            {
                query.Set("state", state);
            }
            to.SetSearchParams(query);
            return new Response("", 303, new Headers { ["location"] = to.Href, ["cache-control"] = "no-store" });
        }
        // Anyone can register an app with any address, so until an owner has allowed it once, a request
        // it got wrong ends on a page here rather than sending a visitor who is not signed in on to it.
        Response Refuse(string error, string? description = null) => client.Has("usedAt") && Js.Truthy(client.Get("usedAt"))
            ? (description == null ? Back(("error", error)) : Back(("error", error), ("error_description", description)))
            : Page(lang, tr.Html("oauth.unsupportedTitle"), "<p>" + tr.Html("oauth.unsupported", new JsObject { ["app"] = Esc(Js.String(client.Get("name"))), ["error"] = Esc(description ?? error) }) + "</p>", 400);
        if (form.Get("response_type") != "code")
        {
            return Refuse("unsupported_response_type");
        }
        string challenge = form.Get("code_challenge") ?? "";
        if (form.Get("code_challenge_method") != "S256" || !Challenge.IsMatch(challenge))
        {
            return Refuse("invalid_request", "PKCE with S256 is required");
        }
        // A hub asks for manage and a CMS plugin for cms, each on its own. An app asking for more than one
        // is a generic client asking for everything it was offered, and gets read, the least of them.
        string[] scopes = Spaces.Split(form.Get("scope") ?? "").Where(Scopes.Contains).Distinct().ToArray();
        bool cms = scopes is ["cms"];
        bool manage = scopes is ["manage"];
        // An app signing in as the person, such as Runlight for iPhone, which can do what they can.
        bool account = scopes is ["account"];
        string name = Js.String(client.Get("name"));
        // A CMS plugin is for the site it runs on: one of the sites counting its admin's domain, or a new one for it.
        string host = SiteHost(redirect);
        var counting = new List<JsObject>();
        if (cms)
        {
            // As the tracker counts: a site that lists the domain, or the only site here when it lists none, which counts any.
            var local = new List<JsObject>();
            foreach (var s in await ctx.Sites(cancellationToken).ConfigureAwait(false))
            {
                if (!await ctx.IsRemote(Js.String(s.Get("id")), cancellationToken).ConfigureAwait(false))
                {
                    local.Add(s);
                }
            }
            static List<object?> Hosts(JsObject s) => s.Get("hostnames") as List<object?> ?? [];
            counting = local.Count == 1 && Hosts(local[0]).Count == 0 ? local : local.Where(s => Hosts(s).Any(h => h is string t && t == host)).ToList();
        }

        // Signing an app in as the person suits anyone signed in, a viewer too, since it can only do what they can. Where
        // there are no accounts it acts as the owner instead, so there only the owner may allow it.
        bool allowed = await ctx.IsOwner(request, cancellationToken).ConfigureAwait(false)
            || (account && ctx.Personal && ctx.IsReader != null && await ctx.IsReader(request, cancellationToken).ConfigureAwait(false));
        if (!allowed)
        {
            // Someone signed in who may only read would be sent to sign in again and again.
            if (ctx.IsReader != null && await ctx.IsReader(request, cancellationToken).ConfigureAwait(false))
            {
                bool siteOnly = ctx.IsSiteOnly != null && await ctx.IsSiteOnly(request, cancellationToken).ConfigureAwait(false);
                return Page(lang, tr.Html("oauth.viewerTitle"), "<p>" + tr.Html(siteOnly ? "oauth.siteAccount" : "oauth.viewer", new JsObject { ["app"] = Esc(name) }) + "</p>", 403);
            }
            // The site stays, since on the way in it only says which one to offer first.
            var kept = new SearchParams();
            foreach (var pair in form)
            {
                if (pair.Key != "decision")
                {
                    kept.Append(pair.Key, pair.Value);
                }
            }
            string here = url.Pathname + "?" + kept.ToString();
            if (ctx.SignIn != null)
            {
                return new Response("", 303, new Headers { ["location"] = ctx.SignIn + "?next=" + Js.EncodeURIComponent(here), ["cache-control"] = "no-store" });
            }
            string home = basePath.Length > 0 ? basePath : "/";
            return Page(lang, tr.Html("oauth.signInTitle"), "<p>" + tr.Html("oauth.signIn", new JsObject { ["link"] = "<a href=\"" + Esc(home) + "\">" + Esc(url.Host + home) + "</a>", ["app"] = Esc(name) }) + "</p>", 401);
        }

        if (request.Method == "GET")
        {
            string hidden = "";
            foreach (string k in new[] { "response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource" })
            {
                string? v = form.Get(k);
                if (v != null)
                {
                    hidden += "<input type=\"hidden\" name=\"" + k + "\" value=\"" + Esc(v) + "\">";
                }
            }
            if (ctx.Csrf != null)
            {
                hidden += "<input type=\"hidden\" name=\"csrf\" value=\"" + Esc(ctx.Csrf()) + "\">";
            }
            // The app names itself, so the page also shows where the answer goes, which it cannot fake.
            string sendsTo = "<p class=\"note\">" + tr.Html("oauth.sendsTo", new JsObject { ["host"] = "<strong>" + Esc(Destination(redirect)) + "</strong>" }) + "</p>";
            string buttons = "<div class=\"buttons\"><button type=\"submit\" name=\"decision\" value=\"deny\" class=\"ghost\">" + tr.Html("oauth.deny") + "</button><button type=\"submit\" name=\"decision\" value=\"allow\">" + tr.Html("oauth.allow") + "</button></div></form>";
            var sites = await ctx.Sites(cancellationToken).ConfigureAwait(false);
            if (cms)
            {
                if (counting.Count == 0 && !ctx.ManagedSites)
                {
                    return Page(lang, tr.Html("oauth.addSiteTitle"), "<p>" + tr.Html("oauth.addSite", new JsObject { ["host"] = "<strong>" + Esc(host) + "</strong>", ["app"] = Esc(name) }) + "</p>", 400);
                }
                string choices = string.Concat(counting.Select(s => "<option value=\"" + Esc(Js.String(s.Get("id"))) + "\">" + Esc(Js.String(s.Get("name"))) + "</option>"))
                    + (ctx.ManagedSites && counting.Count == 0 ? "<option value=\"new\">" + tr.Html("oauth.newSite", new JsObject { ["host"] = Esc(host) }) + "</option>" : "");
                return Page(
                    lang,
                    tr.Html("oauth.connectTitle", new JsObject { ["app"] = Esc(name) }),
                    "<p>" + tr.Html("oauth.cmsIntro", new JsObject { ["app"] = "<strong>" + Esc(name) + "</strong>", ["host"] = "<strong>" + Esc(host) + "</strong>" }) + "</p>\n"
                    + "<p>" + tr.Html("oauth.cmsDetail") + "</p>\n"
                    + sendsTo + "\n"
                    + "<form method=\"post\" action=\"" + Esc(basePath) + "/oauth/authorize\">" + hidden + "\n"
                    + "<label>" + tr.Html("app.site") + "<select name=\"site\">" + choices + "</select></label>\n"
                    + "<p class=\"note\">" + tr.Html("oauth.cmsNote", new JsObject { ["app"] = Esc(name) }) + "</p>\n"
                    + buttons);
            }
            if (account)
            {
                return Page(
                    lang,
                    tr.Html("oauth.connectTitle", new JsObject { ["app"] = Esc(name) }),
                    "<p>" + tr.Html(ctx.Personal ? "oauth.accountIntro" : "oauth.ownerIntro", new JsObject { ["app"] = "<strong>" + Esc(name) + "</strong>" }) + "</p>\n"
                    + "<p>" + tr.Html(ctx.Personal ? "oauth.accountDetail" : "oauth.ownerDetail") + "</p>\n"
                    + sendsTo + "\n"
                    + "<form method=\"post\" action=\"" + Esc(basePath) + "/oauth/authorize\">" + hidden + "\n"
                    + "<p class=\"note\">" + tr.Html("oauth.accountNote", new JsObject { ["app"] = Esc(name) }) + "</p>\n"
                    + buttons);
            }
            if (manage)
            {
                // Changing settings is for one site at a time, so there is no "every site" here.
                string wanted = form.Get("site") ?? "";
                string choices = "";
                foreach (var s in sites)
                {
                    string id = Js.String(s.Get("id"));
                    if (!await ctx.IsRemote(id, cancellationToken).ConfigureAwait(false))
                    {
                        choices += "<option value=\"" + Esc(id) + "\"" + (id == wanted ? " selected" : "") + ">" + Esc(Js.String(s.Get("name"))) + "</option>";
                    }
                }
                return Page(
                    lang,
                    tr.Html("oauth.connectTitle", new JsObject { ["app"] = Esc(name) }),
                    "<p>" + tr.Html("oauth.manageIntro", new JsObject { ["app"] = "<strong>" + Esc(name) + "</strong>" }) + "</p>\n"
                    + "<p>" + tr.Html("oauth.manageDetail") + "</p>\n"
                    + sendsTo + "\n"
                    + "<form method=\"post\" action=\"" + Esc(basePath) + "/oauth/authorize\">" + hidden + "\n"
                    + "<label>" + tr.Html("app.site") + "<select name=\"site\">" + choices + "</select></label>\n"
                    + "<p class=\"note\">" + tr.Html("oauth.manageNote", new JsObject { ["app"] = Esc(name) }) + "</p>\n"
                    + buttons);
            }
            string options = "";
            foreach (var s in sites)
            {
                options += "<option value=\"" + Esc(Js.String(s.Get("id"))) + "\">" + tr.Html("oauth.siteOnly", new JsObject { ["site"] = Esc(Js.String(s.Get("name"))) }) + "</option>";
            }
            return Page(
                lang,
                tr.Html("oauth.connectTitle", new JsObject { ["app"] = Esc(name) }),
                "<p>" + tr.Html("oauth.readIntro", new JsObject { ["app"] = "<strong>" + Esc(name) + "</strong>" }) + "</p>\n"
                + sendsTo + "\n"
                + "<form method=\"post\" action=\"" + Esc(basePath) + "/oauth/authorize\">" + hidden + "\n"
                + "<label>" + tr.Html("oauth.readSites") + "<select name=\"site\"><option value=\"\">" + tr.Html("tokens.allSites") + "</option>" + (sites.Count > 1 ? options : "") + "</select></label>\n"
                + "<p class=\"note\">" + tr.Html("oauth.readNote") + "</p>\n"
                + buttons);
        }
        // The consent form posts here from this page only; a form from another site is refused.
        string? origin = request.Headers.Get("origin");
        if (!string.IsNullOrEmpty(origin) && origin != url.Origin)
        {
            return Page(lang, tr.Html("oauth.anotherSiteTitle"), "<p>" + tr.Html("oauth.startAgain") + "</p>", 403);
        }
        if (form.Get("decision") != "allow")
        {
            return Back(("error", "access_denied"));
        }
        string site = form.Get("site") ?? "";
        if (cms)
        {
            if (site == "new")
            {
                try
                {
                    site = counting.Count > 0 ? Js.String(counting[0].Get("id"))
                        : ctx.ManagedSites && ctx.AddSite != null ? Js.String((await ctx.AddSite(new JsObject { ["hostnames"] = new List<object?> { host } }, cancellationToken).ConfigureAwait(false)).Get("id"))
                        : "";
                }
                catch (SettingsError error)
                {
                    // Such as an address, which a site cannot count by: there is no new site to make.
                    return Back(("error", "invalid_request"), ("error_description", error.Message));
                }
            }
            else if (!counting.Any(s => Js.String(s.Get("id")) == site))
            {
                site = "";
            }
            if (site.Length == 0)
            {
                return Back(("error", "invalid_request"), ("error_description", "Pick a site that counts " + host));
            }
        }
        if (site.Length > 0 && await ctx.Site(site, cancellationToken).ConfigureAwait(false) == null)
        {
            return Back(("error", "invalid_request"), ("error_description", "Unknown site"));
        }
        if (manage && (site.Length == 0 || await ctx.IsRemote(site, cancellationToken).ConfigureAwait(false)))
        {
            return Back(("error", "invalid_request"), ("error_description", "Pick the site to manage"));
        }
        // The person's own sign-in reaches the sites their account does, so it names none.
        if (account)
        {
            site = "";
        }
        string code = Hash.RandomId(32);
        string? by = ctx.AccountOf != null ? await ctx.AccountOf(request, cancellationToken).ConfigureAwait(false) : null;
        var grant = new JsObject
        {
            ["client"] = clientId,
            ["redirect"] = redirect,
            ["challenge"] = challenge,
            ["site"] = site,
            ["scope"] = cms ? "cms" : manage ? "manage" : account ? "account" : "read",
            ["expires"] = ctx.Now() + CodeMs,
        };
        if (!string.IsNullOrEmpty(by))
        {
            grant.Set("by", by);
        }
        await ctx.Store.SetSettingAsync("oauth-code:" + Hash.Sha256(code), Json.Stringify(grant), cancellationToken).ConfigureAwait(false);
        return Back(("code", code));
    }

    private static async Task<Response> TokenAsync(OAuthContext ctx, Request request, CancellationToken cancellationToken)
    {
        await ctx.Init(cancellationToken).ConfigureAwait(false);
        if (TooLarge(request))
        {
            return BodyTooLarge();
        }
        string type = (request.Headers.Get("content-type") ?? "").Split(';')[0].Trim();
        var form = type == "application/json" ? JsonForm(request.Text()) : new SearchParams(request.Text());
        if (form.Get("grant_type") != "authorization_code")
        {
            return OauthError("unsupported_grant_type", "Only authorization_code is supported");
        }
        string key = "oauth-code:" + Hash.Sha256(form.Get("code") ?? "");
        // A code works once: it is gone before anything else is checked, and of two swaps at once only one gets it.
        string? stored = await ctx.Store.TakeSettingAsync(key, cancellationToken).ConfigureAwait(false);
        var grant = !string.IsNullOrEmpty(stored) ? Json.Parse(stored) as JsObject : null;
        long now = ctx.Now();
        if (grant == null || grant.Num("expires") < now)
        {
            return OauthError("invalid_grant", "The code has expired or was already used");
        }
        if (grant.Str("client") != form.Get("client_id") || grant.Str("redirect") != form.Get("redirect_uri"))
        {
            return OauthError("invalid_grant", "The code was issued to another app");
        }
        if (S256(form.Get("code_verifier") ?? "") != grant.Str("challenge"))
        {
            return OauthError("invalid_grant", "The code verifier does not match");
        }
        // The first row an app gets here: it has connected, so a request it gets wrong may go back to it.
        var found = await ClientForAsync(ctx, Js.String(grant.Get("client")), cancellationToken).ConfigureAwait(false);
        var client = found?.Client ?? new JsObject();
        if (found != null && !Js.Truthy(found.Value.Client.Get("usedAt")))
        {
            bool storedClient = found.Value.UsedKey.StartsWith("oauth-client:", StringComparison.Ordinal);
            var used = found.Value.Client.Clone();
            used.Set("usedAt", now);
            await ctx.Store.SetSettingAsync(found.Value.UsedKey, storedClient ? Json.Stringify(used) : Js.Str(now), cancellationToken).ConfigureAwait(false);
        }
        string secret = "rl_" + Hash.RandomId(20);
        string scope = grant.Str("scope") switch
        {
            "cms" => "cms",
            "manage" => "manage",
            "account" => "account",
            _ => "read",
        };
        // Where there are accounts, an app's sign-in is a person's, so one allowed by nobody in particular cannot be made.
        if (scope == "account" && ctx.AccountOf != null && string.IsNullOrEmpty(grant.Str("by")))
        {
            return OauthError("invalid_grant", "Sign in to Runlight to allow this app");
        }
        string grantSite = Js.String(grant.Get("site"));
        var row = new JsObject
        {
            ["id"] = Hash.RandomId(),
            ["name"] = Js.Slice(Js.String(client.Get("name") ?? "An app") + " (OAuth)", 0, 100),
            ["site"] = grantSite,
            // A CMS plugin's token is the site's dashboard key, which only opens its read-only dashboard there.
            ["scope"] = scope == "cms" ? "embed" : scope,
            ["hash"] = Hash.Sha256(secret),
            ["hint"] = secret[^4..],
            ["createdAt"] = now,
            ["lastUsedAt"] = null,
        };
        await ctx.Store.InsertTokenAsync(row, cancellationToken).ConfigureAwait(false);
        // Someone removed, or no longer an owner, between allowing the app and its swapping the code gets nothing.
        string by = grant.Str("by") ?? "";
        if (grant.Has("by") && by.Length > 0 && ctx.TokenMade != null && !await ctx.TokenMade(row, by, cancellationToken).ConfigureAwait(false))
        {
            await ctx.Store.DeleteTokenAsync(row.Str("id")!, cancellationToken).ConfigureAwait(false);
            return OauthError("invalid_grant", "Whoever allowed this app can no longer connect it");
        }
        // A hub's own address, from where it asked to be sent back, so the picker only ever sends choices there.
        if (scope == "manage")
        {
            await ctx.Store.SetSettingAsync("token-origin:" + row.Str("id"), new Url(Js.String(grant.Get("redirect"))).Origin, cancellationToken).ConfigureAwait(false);
        }
        // A CMS plugin gets the site's agents key too, so connecting fills in every key its settings ask for.
        if (scope == "cms")
        {
            return JsonAnswer(new JsObject { ["access_token"] = secret, ["token_type"] = "Bearer", ["scope"] = scope, ["site"] = grantSite, ["agents_key"] = await AgentsKeyAsync(ctx.Store, ctx.Secret, grantSite, false, cancellationToken).ConfigureAwait(false) });
        }
        // site is not part of OAuth, but a hub needs to know which site it was given.
        var answer = new JsObject { ["access_token"] = secret, ["token_type"] = "Bearer", ["scope"] = scope };
        if (grantSite.Length > 0)
        {
            answer.Set("site", grantSite);
        }
        return JsonAnswer(answer);
    }

    /// <summary>
    /// <c>new URLSearchParams(Object.entries(await request.json() ?? {}))</c>, keeping only the
    /// values that are strings: every field OAuth reads is one, and nothing else is worth writing out.
    /// </summary>
    private static SearchParams JsonForm(string text)
    {
        var form = new SearchParams();
        if (!Js.ParseJson(text, out object? body) || body == null)
        {
            return form;
        }
        switch (body)
        {
            case JsObject o:
                foreach (var e in o)
                {
                    if (e.Value is string v)
                    {
                        form.Append(e.Key, v);
                    }
                }
                break;
            case List<object?> list:
                for (int i = 0; i < list.Count; i++)
                {
                    if (list[i] is string v)
                    {
                        form.Append(Js.Str(i), v);
                    }
                }
                break;
            case string s:
                {
                    // Object.entries of a string: one entry for each UTF-16 unit, keyed by its index.
                    int i = 0;
                    foreach (char c in s)
                    {
                        form.Append(Js.Str(i), c.ToString());
                        i++;
                    }
                    break;
                }
        }
        return form;
    }

    /// <summary>Registers a client by signing its name and addresses into its id, so nothing is stored until an owner allows it and the app swaps its code.</summary>
    private static async Task<Response> RegisterAsync(OAuthContext ctx, string name, List<string> redirects, CancellationToken cancellationToken)
    {
        long now = ctx.Now();
        // Apps stored before ids were signed, which never connected, and codes nobody exchanged are cleared away.
        foreach (var entry in await ctx.Store.SettingsStartingWithAsync("oauth-client:", cancellationToken).ConfigureAwait(false))
        {
            var client = (JsObject)Json.Parse(entry.Str("value")!)!;
            if (!Js.Truthy(client.Get("usedAt")) && now - Js.Number(client.Get("createdAt")) >= UnusedClientMs)
            {
                await ctx.Store.SetSettingAsync(entry.Str("key")!, null, cancellationToken).ConfigureAwait(false);
            }
        }
        foreach (var entry in await ctx.Store.SettingsStartingWithAsync("oauth-code:", cancellationToken).ConfigureAwait(false))
        {
            object? code = Json.TryParse(entry.Str("value")!);
            if (Js.Number(code is JsObject c ? c.Get("expires") ?? 0L : 0L) < now)
            {
                await ctx.Store.SetSettingAsync(entry.Str("key")!, null, cancellationToken).ConfigureAwait(false);
            }
        }
        string trimmed = Js.Slice(Js.Trim(name), 0, 80);
        string clientName = trimmed.Length > 0 ? trimmed : "An app";
        var uris = redirects.Select(r => (object?)r).ToList();
        string payload = Base64url(Json.Stringify(new JsObject { ["n"] = clientName, ["r"] = uris, ["t"] = now }));
        string id = payload + "." + Hash.Hmac(await ClientKeyAsync(ctx, cancellationToken).ConfigureAwait(false), payload);
        if (id.Length > MaxClientId)
        {
            return OauthError("invalid_client_metadata", "Register fewer or shorter redirect addresses");
        }
        return JsonAnswer(
            new JsObject
            {
                ["client_id"] = id,
                ["client_name"] = clientName,
                ["redirect_uris"] = uris,
                ["token_endpoint_auth_method"] = "none",
                ["grant_types"] = Strings("authorization_code"),
                ["response_types"] = Strings("code"),
            },
            201);
    }

    /// <summary>
    /// The consent page's look, which the sign-in pages share: the Runlight mark over a card that fits any screen. On a
    /// phone, where an app opens it in a sheet, the buttons stack full width with Allow on top, and fields keep to 16px
    /// text so the browser does not zoom in on them.
    /// </summary>
    private const string OAuthCss =
        ":root{color-scheme:light dark;--page:#f4f4f5;--card:#fff;--ink:#111827;--muted:#4b5563;--line:#e5e7eb;--field:#fff}"
        + "@media (prefers-color-scheme:dark){:root{--page:#09090b;--card:#141417;--ink:#fafafa;--muted:#a1a1aa;--line:#27272a;--field:#0c0c0e}}"
        + "*{box-sizing:border-box}"
        + "body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--page);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,\"Segoe UI\",Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%}"
        + "main{width:min(440px,100%);padding:28px;border:1px solid var(--line);border-radius:16px;background:var(--card)}"
        + ".brand{display:flex;align-items:center;gap:9px;margin:0 0 22px;font-weight:700;font-size:16px}.mark{width:27px;height:27px;flex:none}"
        + "h1{margin:0 0 12px;font-size:21px;line-height:1.3}p{margin:0 0 16px;color:var(--muted)}p strong{color:var(--ink)}a{color:inherit}"
        + "label{display:block;margin:0 0 16px;font-size:13px;font-weight:600}"
        + "select{display:block;width:100%;height:42px;margin-top:6px;padding:0 36px 0 12px;border:1px solid var(--line);border-radius:8px;background:var(--field) url(\"data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 16 16%27%3E%3Cpath d=%27M4 6l4 4 4-4%27 fill=%27none%27 stroke=%27%238a8a93%27 stroke-width=%271.6%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E\") right 12px center/14px no-repeat;color:var(--ink);font:inherit;font-weight:400;appearance:none;cursor:pointer}"
        + ".note{font-size:13px}.buttons{display:flex;justify-content:flex-end;gap:8px;margin-top:22px}"
        + "button{height:42px;padding:0 20px;border:0;border-radius:8px;background:var(--ink);color:var(--card);font:inherit;font-weight:600;cursor:pointer}"
        + "button.ghost{background:none;color:var(--ink);border:1px solid var(--line)}"
        + "@media (max-width:480px){body{place-items:start center;padding:16px 12px}main{padding:22px}.buttons{flex-direction:column-reverse}.buttons button{width:100%;height:46px}}"
        + "@media (pointer:coarse){select,input{font-size:16px}}";

    private static Response Page(string lang, string title, string body, int status = 200) => new(
        "<!doctype html><html lang=\"" + lang + "\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex\"><title>" + title + " | Runlight</title>\n"
        + "<style>" + OAuthCss + "</style></head><body><main><div class=\"brand\">" + Pages.Mark + "<span>Runlight</span></div><h1>"
        + title + "</h1>" + body + "</main></body></html>",
        status,
        new Headers
        {
            ["content-type"] = "text/html; charset=utf-8",
            ["cache-control"] = "no-store",
            // No form-action rule: browsers apply it to the redirect back to the app after Allow.
            ["content-security-policy"] = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'",
            ["x-frame-options"] = "DENY",
            // same-origin, not no-referrer: under no-referrer a form post carries Origin: null, which the consent check refuses.
            ["referrer-policy"] = "same-origin",
        });
}
