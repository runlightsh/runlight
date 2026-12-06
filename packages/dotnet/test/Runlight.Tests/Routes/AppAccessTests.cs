using System;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Runlight.Http;
using Xunit;
using static Runlight.Tests.Routes.Make;

namespace Runlight.Tests.Routes;

/// <summary>
/// app-access.test.ts, ported: Sign in with Runlight for the apps, which act as the person who allowed them, and
/// manage tokens for every site.
/// </summary>
public sealed class AppAccessTests : RoutesTestCase
{
    private const string Origin = "https://example.com";
    private const string App = "sh.runlight.mac:/oauth";
    private const string Password = "a long password";

    private static Request Form(string path, params (string Name, string Value)[] fields)
    {
        var parameters = new SearchParams();
        foreach (var (name, value) in fields)
        {
            parameters.Append(name, value);
        }
        return new Request(Origin + path, "POST", H(("content-type", "application/x-www-form-urlencoded")), parameters.ToString());
    }

    private static string CookieOf(Response response) => (response.Headers.Get("set-cookie") ?? "").Split(';')[0];

    private static Headers Cookie(string value) => H(("cookie", value));

    private static Headers Bearer(string token) => H(("authorization", "Bearer " + token));

    /// <summary>A JSON call to the API as whoever <paramref name="auth"/> is.</summary>
    private static Task<Response> Call(Func<Request, Task<Response>> handler, Headers auth, string method, string path, object? body = null)
    {
        var headers = new Headers(auth);
        headers.Set("content-type", "application/json");
        return handler(new Request(Origin + "/runlight" + path, method, headers, body == null ? "" : Json.Stringify(body)));
    }

    /// <summary>Signs an app in with Sign in with Runlight, as the iPhone app does, by whoever <paramref name="auth"/> (a cookie or a bearer) is.</summary>
    private static async Task<(string Token, string Consent, string Scope)> SignInAppAsync(Func<Request, Task<Response>> handler, Headers auth)
    {
        var registered = await handler(new Request(Origin + "/runlight/oauth/register", "POST", H(("content-type", "application/json")), Json.Stringify(new JsObject { ["client_name"] = "Runlight for iPhone", ["redirect_uris"] = L(App) })));
        Assert.Equal(201, registered.Status); // a native app's own scheme can be registered
        string clientId = Obj(registered).Str("client_id")!;
        string verifier = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        var parameters = new SearchParams();
        parameters.Append("response_type", "code");
        parameters.Append("client_id", clientId);
        parameters.Append("redirect_uri", App);
        parameters.Append("scope", "account");
        parameters.Append("state", "s");
        parameters.Append("code_challenge", OAuth.S256(verifier));
        parameters.Append("code_challenge_method", "S256");
        var page = await handler(new Request(Origin + "/runlight/oauth/authorize?" + parameters, "GET", new Headers(auth), ""));
        Assert.Equal(200, page.Status);
        string consent = page.Text();
        var csrf = Regex.Match(consent, "name=\"csrf\" value=\"([^\"]+)\"");
        var posting = new Headers(auth);
        posting.Set("origin", Origin);
        posting.Set("content-type", "application/x-www-form-urlencoded");
        var allow = await handler(new Request(Origin + "/runlight/oauth/authorize", "POST", posting, parameters + "&decision=allow" + (csrf.Success ? "&csrf=" + Js.EncodeURIComponent(csrf.Groups[1].Value) : "")));
        string back = allow.Headers.Get("location") ?? "";
        Assert.True(back.StartsWith(App + "?", StringComparison.Ordinal), "sent back to the app, not " + back);
        string code = new Url(back).SearchParams.Get("code")!;
        var swapped = await handler(Form("/runlight/oauth/token", ("grant_type", "authorization_code"), ("code", code), ("client_id", clientId), ("redirect_uri", App), ("code_verifier", verifier)));
        var answer = Obj(swapped);
        return (answer.Str("access_token")!, consent, answer.Str("scope")!);
    }

    [Fact]
    public async Task An_app_signed_in_where_there_are_no_accounts_acts_as_the_owner_and_signs_itself_out()
    {
        var rl = await RunlightAsync(managedSites: true);
        var routes = rl.Routes(new RoutesOptions { Token = "secret" });
        Task<Response> Handler(Request r) => routes.HandleAsync(r);
        string site = (await rl.AddSiteAsync(new JsObject { ["name"] = "Blog", ["hostnames"] = L("blog.example") })).Str("id")!;
        var (token, consent, scope) = await SignInAppAsync(Handler, Bearer("secret"));
        Assert.Equal("account", scope);
        Assert.Contains("Runlight for iPhone</strong> wants to sign in to this Runlight as its owner", consent, StringComparison.Ordinal);
        Assert.Contains("sends you back to <strong>sh.runlight.mac</strong>", consent, StringComparison.Ordinal); // the page names the app it goes back to

        var asApp = Bearer(token);
        Assert.Equal("{\"scope\":\"account\",\"site\":\"\",\"role\":\"owner\"}", Json.Stringify(Body(await Call(Handler, asApp, "GET", "/api/token"))));
        Assert.Equal(200, (await Call(Handler, asApp, "PATCH", "/api/sites/" + site, new JsObject { ["name"] = "The blog" })).Status); // it changes what the owner can
        Assert.Equal(201, (await Call(Handler, asApp, "POST", "/api/tokens", new JsObject { ["name"] = "A script", ["site"] = "" })).Status); // including making tokens
        Assert.Equal("The blog", rl.Site(site)!.Str("name"));
        var listed = Obj(await Handler(new Request(Origin + "/runlight/api/tokens", "GET", Bearer("secret"), ""))).Arr("tokens")!;
        Assert.Contains(listed, t => ((JsObject)t!).Str("scope") == "account" && ((JsObject)t!).Str("name") == "Runlight for iPhone (OAuth)"); // it shows in Settings, MCP & API

        Assert.Equal(200, (await Call(Handler, asApp, "DELETE", "/api/token")).Status);
        Assert.Equal(401, (await Call(Handler, asApp, "GET", "/api/token")).Status); // signed out
        Assert.Equal(401, (await Call(Handler, asApp, "PATCH", "/api/sites/" + site, new JsObject { ["name"] = "Again" })).Status);
    }

    /// <summary>An app with accounts on, two sites, its owner signed in, and a way to invite people.</summary>
    private sealed record WithAccounts(Runlight Rl, Func<Request, Task<Response>> Handler, Headers Owner, string Alpha, string Beta)
    {
        public static async Task<WithAccounts> MakeAsync()
        {
            var rl = await RunlightAsync(managedSites: true, secret: new string('k', 64));
            var routes = rl.Routes(new RoutesOptions { Token = "app-token", Accounts = true });
            Task<Response> Handler(Request r) => routes.HandleAsync(r);
            string alpha = (await rl.AddSiteAsync(new JsObject { ["name"] = "Alpha", ["hostnames"] = L("alpha.example") })).Str("id")!;
            string beta = (await rl.AddSiteAsync(new JsObject { ["name"] = "Beta", ["hostnames"] = L("beta.example") })).Str("id")!;
            var owner = Cookie(CookieOf(await Handler(Form("/runlight/setup", ("code", "app-token"), ("email", "owner@example.com"), ("password", Password), ("again", Password)))));
            return new WithAccounts(rl, Handler, owner, alpha, beta);
        }

        /// <summary>Invites someone, to every site or one, and signs them in with the invitation.</summary>
        public async Task<Headers> JoinAsync(string email, string role, string? site = null)
        {
            var invite = site == null
                ? new JsObject { ["allSites"] = true, ["email"] = email, ["role"] = role }
                : new JsObject { ["site"] = site, ["email"] = email, ["role"] = role };
            var link = new Url(Obj(await Call(Handler, Owner, "POST", "/api/people", invite)).Str("link")!);
            return Cookie(CookieOf(await Handler(Form("/runlight/invite", ("code", link.SearchParams.Get("code") ?? ""), ("password", Password), ("again", Password)))));
        }
    }

    [Fact]
    public async Task An_app_signed_in_to_an_account_does_what_that_person_can_and_goes_when_their_sessions_end()
    {
        var app = await WithAccounts.MakeAsync();
        var handler = app.Handler;
        string alpha = app.Alpha;
        string beta = app.Beta;
        var owner = app.Owner;
        var viewer = await app.JoinAsync("vi@example.com", "viewer");
        var member = await app.JoinAsync("mo@example.com", "member");
        var kept = await app.JoinAsync("al@example.com", "member", alpha);

        var ownerApp = Bearer((await SignInAppAsync(handler, owner)).Token);
        var viewerApp = Bearer((await SignInAppAsync(handler, viewer)).Token);
        var memberApp = Bearer((await SignInAppAsync(handler, member)).Token);
        var keptApp = Bearer((await SignInAppAsync(handler, kept)).Token);

        Assert.Equal("{\"scope\":\"account\",\"site\":\"\",\"role\":\"owner\",\"email\":\"owner@example.com\"}", Json.Stringify(Body(await Call(handler, ownerApp, "GET", "/api/token"))));
        Assert.Equal("{\"scope\":\"account\",\"site\":\"" + alpha + "\",\"role\":\"member\",\"email\":\"al@example.com\"}", Json.Stringify(Body(await Call(handler, keptApp, "GET", "/api/token"))));

        // The owner's app does what the owner does, install-wide settings too.
        Assert.Equal(200, (await Call(handler, ownerApp, "GET", "/api/people")).Status);
        Assert.Equal(200, (await Call(handler, ownerApp, "PATCH", "/api/sites/" + beta, new JsObject { ["name"] = "Beta two" })).Status);
        // A viewer's app reads every site and changes nothing.
        Assert.Equal(200, (await Call(handler, viewerApp, "GET", "/api/stats?site=" + beta + "&period=today")).Status);
        Assert.Equal(403, (await Call(handler, viewerApp, "PATCH", "/api/sites/" + beta, new JsObject { ["name"] = "Nope" })).Status);
        // A member's app changes sites but not the install-wide controls.
        Assert.Equal(201, (await Call(handler, memberApp, "POST", "/api/goals?site=" + beta, new JsObject { ["name"] = "Signup", ["kind"] = "event", ["match"] = "Signup" })).Status);
        Assert.Equal(403, (await Call(handler, memberApp, "GET", "/api/people")).Status);
        // An account kept to one site keeps its app to that site.
        Assert.Equal(200, (await Call(handler, keptApp, "GET", "/api/stats?site=" + alpha + "&period=today")).Status);
        Assert.Equal(404, (await Call(handler, keptApp, "GET", "/api/stats?site=" + beta + "&period=today")).Status);

        // Made a viewer: the app stays signed in, and now only reads.
        string memberId = Obj(await Call(handler, member, "GET", "/api/account")).Obj("account")!.Str("id")!;
        Assert.Equal(200, (await Call(handler, owner, "PATCH", "/api/people/" + memberId, new JsObject { ["role"] = "viewer" })).Status);
        Assert.Equal(200, (await Call(handler, memberApp, "GET", "/api/token")).Status);
        Assert.Equal(403, (await Call(handler, memberApp, "POST", "/api/goals?site=" + beta, new JsObject { ["name"] = "Again", ["kind"] = "event", ["match"] = "x" })).Status);

        // A new password ends every sign-in, the app's too, as it does every other browser's.
        var changed = await Call(handler, viewer, "POST", "/api/account/password", new JsObject { ["current"] = Password, ["next"] = "another long password" });
        Assert.Equal(200, changed.Status);
        Assert.Equal(401, (await Call(handler, viewerApp, "GET", "/api/token")).Status);
        Assert.Equal(401, (await Call(handler, viewerApp, "GET", "/api/stats?site=" + beta + "&period=today")).Status);

        // Removed: gone.
        Assert.Equal(200, (await Call(handler, owner, "DELETE", "/api/people/" + memberId)).Status);
        Assert.Equal(401, (await Call(handler, memberApp, "GET", "/api/token")).Status);
        // The owner's app is untouched by all of that.
        Assert.Equal(200, (await Call(handler, ownerApp, "GET", "/api/token")).Status);

        // No pasted token can be an app's sign-in.
        var made = await Call(handler, owner, "POST", "/api/tokens", new JsObject { ["name"] = "Sneaky", ["site"] = "", ["scope"] = "account" });
        Assert.Equal("read", Obj(made).Obj("token")!.Str("scope"));
    }

    [Fact]
    public async Task A_manage_token_for_every_site_changes_any_sites_settings_and_only_the_owner_or_an_admin_makes_one()
    {
        var app = await WithAccounts.MakeAsync();
        var handler = app.Handler;
        string alpha = app.Alpha;
        string beta = app.Beta;
        var owner = app.Owner;
        var member = await app.JoinAsync("mo@example.com", "member");

        var refused = await Call(handler, member, "POST", "/api/tokens", new JsObject { ["name"] = "Everything", ["site"] = "", ["scope"] = "manage" });
        Assert.Equal(403, refused.Status);
        Assert.Equal("token_all_sites", Obj(refused).Str("code"));
        Assert.Equal(201, (await Call(handler, member, "POST", "/api/tokens", new JsObject { ["name"] = "One", ["site"] = alpha, ["scope"] = "manage" })).Status); // a member still makes one for a site

        var made = Obj(await Call(handler, owner, "POST", "/api/tokens", new JsObject { ["name"] = "Everything", ["site"] = "", ["scope"] = "manage" }));
        Assert.Equal("manage", made.Obj("token")!.Str("scope"));
        Assert.Equal("", made.Obj("token")!.Str("site"));
        var every = Bearer(made.Str("secret")!);
        Assert.Equal("{\"scope\":\"manage\",\"site\":\"\"}", Json.Stringify(Body(await Call(handler, every, "GET", "/api/token"))));
        Assert.Equal(200, (await Call(handler, every, "PATCH", "/api/sites/" + alpha, new JsObject { ["name"] = "Alpha two" })).Status);
        Assert.Equal(200, (await Call(handler, every, "PATCH", "/api/sites/" + beta, new JsObject { ["name"] = "Beta two" })).Status);
        Assert.Equal(201, (await Call(handler, every, "POST", "/api/goals?site=" + beta, new JsObject { ["name"] = "Signup", ["kind"] = "event", ["match"] = "Signup" })).Status);
        Assert.Equal(200, (await Call(handler, every, "GET", "/api/stats?site=" + alpha + "&period=today")).Status); // it reads every site
        Assert.Equal(404, (await Call(handler, every, "PATCH", "/api/sites/missing", new JsObject { ["name"] = "x" })).Status);
        Assert.Equal(403, (await Call(handler, every, "PATCH", "/api/sites/" + alpha, new JsObject { ["hostnames"] = "evil.example" })).Status); // never moves a site
        Assert.Equal(403, (await Call(handler, every, "DELETE", "/api/sites/" + alpha)).Status); // never deletes one
        Assert.Equal(403, (await Call(handler, every, "POST", "/api/tokens", new JsObject { ["name"] = "More", ["site"] = "" })).Status); // never makes tokens
        Assert.NotEqual(200, (await Call(handler, every, "GET", "/api/people")).Status); // never sees people
        Assert.Equal("Alpha two", app.Rl.Site(alpha)!.Str("name"));
    }

    [Fact]
    public async Task Inside_a_host_app_with_no_accounts_only_the_owner_can_sign_an_app_in_since_its_sign_in_acts_as_the_owner()
    {
        // As in a CMS: the host's own check says who may read and who owns it.
        var rl = await RunlightAsync(managedSites: true);
        var routes = rl.Routes(new RoutesOptions
        {
            SignIn = "/login",
            Authorize = (r, _) => Task.FromResult<object>(r.Headers.Get("cookie") switch { "owner" => true, "viewer" => "read", _ => false }),
        });
        Task<Response> Handler(Request r) => routes.HandleAsync(r);
        await rl.AddSiteAsync(new JsObject { ["name"] = "Blog", ["hostnames"] = L("blog.example") });
        var registered = await Handler(new Request(Origin + "/runlight/oauth/register", "POST", H(("content-type", "application/json")), Json.Stringify(new JsObject { ["client_name"] = "Runlight for iPhone", ["redirect_uris"] = L(App) })));
        var parameters = new SearchParams();
        parameters.Append("response_type", "code");
        parameters.Append("client_id", Obj(registered).Str("client_id")!);
        parameters.Append("redirect_uri", App);
        parameters.Append("scope", "account");
        parameters.Append("code_challenge", new string('a', 43));
        parameters.Append("code_challenge_method", "S256");

        var viewer = await Handler(new Request(Origin + "/runlight/oauth/authorize?" + parameters, "GET", Cookie("viewer"), ""));
        Assert.Equal(403, viewer.Status); // a viewer cannot hand an app the owner's rights
        var posting = Cookie("viewer");
        posting.Set("origin", Origin);
        posting.Set("content-type", "application/x-www-form-urlencoded");
        var forced = await Handler(new Request(Origin + "/runlight/oauth/authorize", "POST", posting, parameters + "&decision=allow"));
        Assert.Equal(403, forced.Status); // nor by posting the consent form itself
        Assert.Null(forced.Headers.Get("location"));

        var owner = await Handler(new Request(Origin + "/runlight/oauth/authorize?" + parameters, "GET", Cookie("owner"), ""));
        Assert.Equal(200, owner.Status);
        string page = owner.Text();
        Assert.Contains("wants to sign in to this Runlight as its owner", page, StringComparison.Ordinal); // the owner is told it acts as the owner
        Assert.DoesNotContain("Changing your password", page, StringComparison.Ordinal); // and promised nothing about passwords, which the host keeps
    }
}
