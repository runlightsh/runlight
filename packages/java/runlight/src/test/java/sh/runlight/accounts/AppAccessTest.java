package sh.runlight.accounts;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.security.SecureRandom;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import sh.runlight.Env;
import sh.runlight.Fixtures;
import sh.runlight.Js;
import sh.runlight.Json;
import sh.runlight.OAuth;
import sh.runlight.Routes;
import sh.runlight.Runlight;
import sh.runlight.http.Headers;
import sh.runlight.http.Request;
import sh.runlight.http.Response;
import sh.runlight.http.SearchParams;
import sh.runlight.http.Url;
import sh.runlight.store.Databases;

/**
 * app-access.test.ts, ported: Sign in with Runlight for the apps, which act as the person who
 * allowed them, and manage tokens for every site.
 */
class AppAccessTest {
  private static final String ORIGIN = "https://example.com";
  private static final String APP = "sh.runlight.mac:/oauth";
  private static final String PASSWORD = "a long password";
  private static final Pattern CSRF = Pattern.compile("name=\"csrf\" value=\"([^\"]+)\"");

  @AfterEach
  void tearDown() {
    Env.reset();
    Databases.cleanup();
  }

  private static Request req(String path, String method, Headers headers, String body) {
    return new Request(ORIGIN + path, method, headers, body);
  }

  private static Request form(String path, String... fields) {
    SearchParams params = new SearchParams();
    for (int i = 0; i + 1 < fields.length; i += 2) {
      params.append(fields[i], fields[i + 1]);
    }
    return req(
        path,
        "POST",
        Headers.of("content-type", "application/x-www-form-urlencoded"),
        params.toString());
  }

  private static String cookieOf(Response response) {
    String cookie = response.headers().get("set-cookie");
    return (cookie == null ? "" : cookie).split(";")[0];
  }

  private static Map<String, Object> body(Response response) {
    return Js.map(Json.parse(response.text()));
  }

  private static Headers cookie(String value) {
    return Headers.of("cookie", value);
  }

  private static Headers bearer(String token) {
    return Headers.of("authorization", "Bearer " + token);
  }

  private static Headers copy(Headers auth) {
    Headers out = Headers.of();
    for (Map.Entry<String, String> e : auth.entries()) {
      out.set(e.getKey(), e.getValue());
    }
    return out;
  }

  /** A JSON call to the API as whoever {@code auth} is. */
  private interface Call {
    Response call(Headers auth, String method, String path, Object body);
  }

  private static Call caller(Function<Request, Response> handler) {
    return (auth, method, path, body) -> {
      Headers headers = copy(auth);
      headers.set("content-type", "application/json");
      return handler.apply(
          req("/runlight" + path, method, headers, body == null ? "" : Json.stringify(body)));
    };
  }

  private record SignedIn(String token, String consent, String scope) {}

  /**
   * Signs an app in with Sign in with Runlight, as the iPhone app does, by whoever {@code auth} (a
   * cookie or a bearer) is.
   */
  private static SignedIn signInApp(Function<Request, Response> handler, Headers auth) {
    Response registered =
        handler.apply(
            req(
                "/runlight/oauth/register",
                "POST",
                Headers.of("content-type", "application/json"),
                Json.stringify(
                    Json.object(
                        "client_name", "Runlight for iPhone", "redirect_uris", List.of(APP)))));
    assertEquals(201, registered.status(), "a native app's own scheme can be registered");
    String clientId = (String) body(registered).get("client_id");
    byte[] random = new byte[32];
    new SecureRandom().nextBytes(random);
    String verifier = Base64.getUrlEncoder().withoutPadding().encodeToString(random);
    SearchParams params = new SearchParams();
    params.append("response_type", "code");
    params.append("client_id", clientId);
    params.append("redirect_uri", APP);
    params.append("scope", "account");
    params.append("state", "s");
    params.append("code_challenge", OAuth.s256(verifier));
    params.append("code_challenge_method", "S256");
    Response page = handler.apply(req("/runlight/oauth/authorize?" + params, "GET", auth, ""));
    assertEquals(200, page.status());
    String consent = page.text();
    Matcher csrf = CSRF.matcher(consent);
    Headers posting = copy(auth);
    posting.set("origin", ORIGIN);
    posting.set("content-type", "application/x-www-form-urlencoded");
    Response allow =
        handler.apply(
            req(
                "/runlight/oauth/authorize",
                "POST",
                posting,
                params
                    + "&decision=allow"
                    + (csrf.find() ? "&csrf=" + Js.encodeURIComponent(csrf.group(1)) : "")));
    String back = allow.headers().get("location");
    back = back == null ? "" : back;
    assertTrue(back.startsWith(APP + "?"), "sent back to the app, not " + back);
    String code = new Url(back).searchParams().get("code");
    Response swapped =
        handler.apply(
            form(
                "/runlight/oauth/token",
                "grant_type",
                "authorization_code",
                "code",
                code,
                "client_id",
                clientId,
                "redirect_uri",
                APP,
                "code_verifier",
                verifier));
    Map<String, Object> answer = body(swapped);
    return new SignedIn((String) answer.get("access_token"), consent, (String) answer.get("scope"));
  }

  @Test
  void anAppSignedInWhereThereAreNoAccountsActsAsTheOwnerAndSignsItselfOut() {
    Runlight rl =
        new Runlight(new Runlight.Options().store(Databases.fresh("sqlite")).managedSites(true));
    Function<Request, Response> handler = rl.routes(new Routes.Options().token("secret"))::handle;
    String site =
        (String)
            rl.addSite(Json.object("name", "Blog", "hostnames", List.of("blog.example"))).get("id");
    SignedIn signedIn = signInApp(handler, bearer("secret"));
    assertEquals("account", signedIn.scope());
    assertTrue(
        signedIn
            .consent()
            .contains(
                "Runlight for iPhone</strong> wants to sign in to this Runlight as its owner"));
    assertTrue(
        signedIn.consent().contains("sends you back to <strong>sh.runlight.mac</strong>"),
        "the page names the app it goes back to");

    Call call = caller(handler);
    Headers as = bearer(signedIn.token());
    Fixtures.assertJson(
        Json.object("scope", "account", "site", "", "role", "owner"),
        Json.parse(call.call(as, "GET", "/api/token", null).text()));
    assertEquals(
        200,
        call.call(as, "PATCH", "/api/sites/" + site, Json.object("name", "The blog")).status(),
        "it changes what the owner can");
    assertEquals(
        201,
        call.call(as, "POST", "/api/tokens", Json.object("name", "A script", "site", "")).status(),
        "including making tokens");
    assertEquals("The blog", rl.site(site).get("name"));
    List<Object> listed =
        Js.list(
            body(handler.apply(req("/runlight/api/tokens", "GET", bearer("secret"), "")))
                .get("tokens"));
    assertTrue(
        listed.stream()
            .anyMatch(
                t ->
                    "account".equals(Js.get(t, "scope"))
                        && "Runlight for iPhone (OAuth)".equals(Js.get(t, "name"))),
        "it shows in Settings, MCP & API");

    assertEquals(200, call.call(as, "DELETE", "/api/token", null).status());
    assertEquals(401, call.call(as, "GET", "/api/token", null).status(), "signed out");
    assertEquals(
        401, call.call(as, "PATCH", "/api/sites/" + site, Json.object("name", "Again")).status());
  }

  /** An app with accounts on, its owner signed in, and a way to invite people. */
  private static final class WithAccounts {
    final Runlight rl;
    final Function<Request, Response> handler;
    final Call call;
    final Headers owner;
    final String alpha;
    final String beta;

    WithAccounts() {
      rl =
          new Runlight(
              new Runlight.Options()
                  .store(Databases.fresh("sqlite"))
                  .managedSites(true)
                  .secret("k".repeat(64)));
      handler = rl.routes(new Routes.Options().token("app-token").accounts(true))::handle;
      call = caller(handler);
      alpha =
          (String)
              rl.addSite(Json.object("name", "Alpha", "hostnames", List.of("alpha.example")))
                  .get("id");
      beta =
          (String)
              rl.addSite(Json.object("name", "Beta", "hostnames", List.of("beta.example")))
                  .get("id");
      owner =
          cookie(
              cookieOf(
                  handler.apply(
                      form(
                          "/runlight/setup",
                          "code",
                          "app-token",
                          "email",
                          "owner@example.com",
                          "password",
                          PASSWORD,
                          "again",
                          PASSWORD))));
    }

    /** Invites someone, every site or one, and signs them in with the invitation. */
    Headers join(String email, String role, String site) {
      Map<String, Object> invite =
          site == null
              ? Json.object("allSites", true, "email", email, "role", role)
              : Json.object("site", site, "email", email, "role", role);
      Url link =
          new Url((String) body(call.call(owner, "POST", "/api/people", invite)).get("link"));
      return cookie(
          cookieOf(
              handler.apply(
                  form(
                      "/runlight/invite",
                      "code",
                      link.searchParams().get("code"),
                      "password",
                      PASSWORD,
                      "again",
                      PASSWORD))));
    }
  }

  @Test
  void anAppSignedInToAnAccountDoesWhatThatPersonCanAndGoesWhenTheirSessionsEnd() {
    WithAccounts app = new WithAccounts();
    Call json = app.call;
    String alpha = app.alpha;
    String beta = app.beta;
    Headers owner = app.owner;
    Headers viewer = app.join("vi@example.com", "viewer", null);
    Headers member = app.join("mo@example.com", "member", null);
    Headers kept = app.join("al@example.com", "member", alpha);

    Headers ownerApp = bearer(signInApp(app.handler, owner).token());
    Headers viewerApp = bearer(signInApp(app.handler, viewer).token());
    Headers memberApp = bearer(signInApp(app.handler, member).token());
    Headers keptApp = bearer(signInApp(app.handler, kept).token());

    Fixtures.assertJson(
        Json.object("scope", "account", "site", "", "role", "owner", "email", "owner@example.com"),
        Json.parse(json.call(ownerApp, "GET", "/api/token", null).text()));
    Fixtures.assertJson(
        Json.object("scope", "account", "site", alpha, "role", "member", "email", "al@example.com"),
        Json.parse(json.call(keptApp, "GET", "/api/token", null).text()));

    // The owner's app does what the owner does, install-wide settings too.
    assertEquals(200, json.call(ownerApp, "GET", "/api/people", null).status());
    assertEquals(
        200,
        json.call(ownerApp, "PATCH", "/api/sites/" + beta, Json.object("name", "Beta two"))
            .status());
    // A viewer's app reads every site and changes nothing.
    assertEquals(
        200,
        json.call(viewerApp, "GET", "/api/stats?site=" + beta + "&period=today", null).status());
    assertEquals(
        403,
        json.call(viewerApp, "PATCH", "/api/sites/" + beta, Json.object("name", "Nope")).status());
    // A member's app changes sites but not the install-wide controls.
    assertEquals(
        201,
        json.call(
                memberApp,
                "POST",
                "/api/goals?site=" + beta,
                Json.object("name", "Signup", "kind", "event", "match", "Signup"))
            .status());
    assertEquals(403, json.call(memberApp, "GET", "/api/people", null).status());
    // An account kept to one site keeps its app to that site.
    assertEquals(
        200,
        json.call(keptApp, "GET", "/api/stats?site=" + alpha + "&period=today", null).status());
    assertEquals(
        404, json.call(keptApp, "GET", "/api/stats?site=" + beta + "&period=today", null).status());

    // Made a viewer: the app stays signed in, and now only reads.
    String memberId =
        (String) Js.get(body(json.call(member, "GET", "/api/account", null)).get("account"), "id");
    assertEquals(
        200,
        json.call(owner, "PATCH", "/api/people/" + memberId, Json.object("role", "viewer"))
            .status());
    assertEquals(200, json.call(memberApp, "GET", "/api/token", null).status());
    assertEquals(
        403,
        json.call(
                memberApp,
                "POST",
                "/api/goals?site=" + beta,
                Json.object("name", "Again", "kind", "event", "match", "x"))
            .status());

    // A new password ends every sign-in, the app's too, as it does every other browser's.
    Response changed =
        json.call(
            viewer,
            "POST",
            "/api/account/password",
            Json.object("current", PASSWORD, "next", "another long password"));
    assertEquals(200, changed.status());
    assertEquals(401, json.call(viewerApp, "GET", "/api/token", null).status());
    assertEquals(
        401,
        json.call(viewerApp, "GET", "/api/stats?site=" + beta + "&period=today", null).status());

    // Removed: gone.
    assertEquals(200, json.call(owner, "DELETE", "/api/people/" + memberId, null).status());
    assertEquals(401, json.call(memberApp, "GET", "/api/token", null).status());
    // The owner's app is untouched by all of that.
    assertEquals(200, json.call(ownerApp, "GET", "/api/token", null).status());

    // No pasted token can be an app's sign-in.
    Response made =
        json.call(
            owner,
            "POST",
            "/api/tokens",
            Json.object("name", "Sneaky", "site", "", "scope", "account"));
    assertEquals("read", Js.get(body(made).get("token"), "scope"));
  }

  @Test
  void aManageTokenForEverySiteChangesAnySitesSettingsAndOnlyTheOwnerOrAnAdminMakesOne() {
    WithAccounts app = new WithAccounts();
    Call json = app.call;
    String alpha = app.alpha;
    String beta = app.beta;
    Headers owner = app.owner;
    Headers member = app.join("mo@example.com", "member", null);

    Response refused =
        json.call(
            member,
            "POST",
            "/api/tokens",
            Json.object("name", "Everything", "site", "", "scope", "manage"));
    assertEquals(403, refused.status());
    assertEquals("token_all_sites", body(refused).get("code"));
    assertEquals(
        201,
        json.call(
                member,
                "POST",
                "/api/tokens",
                Json.object("name", "One", "site", alpha, "scope", "manage"))
            .status(),
        "a member still makes one for a site");

    Map<String, Object> made =
        body(
            json.call(
                owner,
                "POST",
                "/api/tokens",
                Json.object("name", "Everything", "site", "", "scope", "manage")));
    assertEquals("manage", Js.get(made.get("token"), "scope"));
    assertEquals("", Js.get(made.get("token"), "site"));
    Headers every = bearer((String) made.get("secret"));
    Fixtures.assertJson(
        Json.object("scope", "manage", "site", ""),
        Json.parse(json.call(every, "GET", "/api/token", null).text()));
    assertEquals(
        200,
        json.call(every, "PATCH", "/api/sites/" + alpha, Json.object("name", "Alpha two"))
            .status());
    assertEquals(
        200,
        json.call(every, "PATCH", "/api/sites/" + beta, Json.object("name", "Beta two")).status());
    assertEquals(
        201,
        json.call(
                every,
                "POST",
                "/api/goals?site=" + beta,
                Json.object("name", "Signup", "kind", "event", "match", "Signup"))
            .status());
    assertEquals(
        200,
        json.call(every, "GET", "/api/stats?site=" + alpha + "&period=today", null).status(),
        "it reads every site");
    assertEquals(
        404, json.call(every, "PATCH", "/api/sites/missing", Json.object("name", "x")).status());
    assertEquals(
        403,
        json.call(every, "PATCH", "/api/sites/" + alpha, Json.object("hostnames", "evil.example"))
            .status(),
        "never moves a site");
    assertEquals(
        403, json.call(every, "DELETE", "/api/sites/" + alpha, null).status(), "never deletes one");
    assertEquals(
        403,
        json.call(every, "POST", "/api/tokens", Json.object("name", "More", "site", "")).status(),
        "never makes tokens");
    assertNotEquals(
        200, json.call(every, "GET", "/api/people", null).status(), "never sees people");
    assertEquals("Alpha two", app.rl.site(alpha).get("name"));
  }

  @Test
  void insideAHostAppWithNoAccountsOnlyTheOwnerCanSignAnAppInSinceItsSignInActsAsTheOwner() {
    // As in a CMS: the host's own check says who may read and who owns it.
    Runlight rl =
        new Runlight(new Runlight.Options().store(Databases.fresh("sqlite")).managedSites(true));
    Function<Request, Response> handler =
        rl.routes(
                new Routes.Options()
                    .signIn("/login")
                    .authorize(
                        r ->
                            "owner".equals(r.headers().get("cookie"))
                                ? (Object) true
                                : "viewer".equals(r.headers().get("cookie")) ? "read" : false))
            ::handle;
    rl.addSite(Json.object("name", "Blog", "hostnames", List.of("blog.example")));
    Response registered =
        handler.apply(
            req(
                "/runlight/oauth/register",
                "POST",
                Headers.of("content-type", "application/json"),
                Json.stringify(
                    Json.object(
                        "client_name", "Runlight for iPhone", "redirect_uris", List.of(APP)))));
    SearchParams params = new SearchParams();
    params.append("response_type", "code");
    params.append("client_id", (String) body(registered).get("client_id"));
    params.append("redirect_uri", APP);
    params.append("scope", "account");
    params.append("code_challenge", "a".repeat(43));
    params.append("code_challenge_method", "S256");

    Response viewer =
        handler.apply(req("/runlight/oauth/authorize?" + params, "GET", cookie("viewer"), ""));
    assertEquals(403, viewer.status(), "a viewer cannot hand an app the owner's rights");
    Headers posting = cookie("viewer");
    posting.set("origin", ORIGIN);
    posting.set("content-type", "application/x-www-form-urlencoded");
    Response forced =
        handler.apply(
            req("/runlight/oauth/authorize", "POST", posting, params + "&decision=allow"));
    assertEquals(403, forced.status(), "nor by posting the consent form itself");
    assertNull(forced.headers().get("location"));

    Response owner =
        handler.apply(req("/runlight/oauth/authorize?" + params, "GET", cookie("owner"), ""));
    assertEquals(200, owner.status());
    String page = owner.text();
    assertTrue(
        page.contains("wants to sign in to this Runlight as its owner"),
        "the owner is told it acts as the owner");
    assertFalse(
        page.contains("Changing your password"),
        "and promised nothing about passwords, which the host keeps");
  }
}
