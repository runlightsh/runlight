"""OAuth for the MCP server, so apps that connect only through OAuth (the
Claude and ChatGPT web connectors) can reach it. Runlight is both the
resource and the authorization server:

- /.well-known/oauth-protected-resource names the MCP endpoint and this server.
- /.well-known/oauth-authorization-server lists the endpoints below.
- POST /oauth/register lets a client register itself (public clients, no secret).
- /oauth/authorize asks the signed-in owner to allow the client, every site or one.
- POST /oauth/token swaps the one-time code, checked with PKCE, for a token.

The token is an ordinary API token, so it appears in Settings, API and AI,
beside the others, and deleting it there disconnects the app. It reads
stats, or with the "manage" scope (asked for by a Runlight hub) it also
changes one site's settings. With the "account" scope (asked for by the
Runlight apps for iPhone and Mac, as Sign in with Runlight) it acts as the
account that allowed it: whatever that person can read and change. With the "cms" scope (asked for by the
WordPress, Drupal, and Craft plugins) it is the site's dashboard key, which
only opens its read-only dashboard in the CMS, and the answer also carries
the site's agents key, so connecting fills in the plugin's settings.

The context the routes pass is a dict: runlight, base, isOwner (a function of the request giving a bool), and
optionally signIn (text), isReader (a function of the request), personal (whether Runlight's own accounts are on, so
an app's sign-in acts as the person who allowed it rather than as the owner), accountOf (a function of the request
giving an account id or None), tokenMade (a function of the token row and who made it, giving a bool), and csrf (a function
giving the token the consent form sends back in its csrf field).
"""

from __future__ import annotations

import base64
import hashlib
import hmac as _hmac
import re
import threading
import weakref
from collections.abc import Mapping
from typing import Any

from . import _js
from .accounts.pages import MARK
from .hash import hmac, random_id, sha256
from .http import Request, Response, SearchParams, Url
from .messages import accepted_language, translator
from .mail.secret import seal, unseal

SCOPES = ["read", "manage", "cms", "account"]
# The scope the MCP endpoint offers. An MCP client asks for every scope it is offered, so it is offered
# only read: manage and cms are for a hub and the CMS plugins, which ask for them by name.
MCP_SCOPE = "read"


def agents_key(runlight: Any, site: str, replace: bool = False) -> str:
    """The key a CMS plugin reports AI agents reading a site's pages with: made on first ask, or a new one that
    replaces it. It is kept sealed with the server's secret, as the mail service's keys are, so a copied database
    alone cannot report for the site; one kept before as plain text is sealed the next time it is read."""
    name = f"observe-key:{site}"
    if not replace:
        made = seal(f"rlo_{random_id(20)}", runlight.secret)
        stored = runlight.store.setting_or_add(name, lambda: made)
        key = open_agents_key(runlight, stored)
        if key and stored.startswith("rlo_"):
            runlight.store.set_setting(name, seal(key, runlight.secret))
        # One sealed under a secret the server no longer has cannot be shown or checked, so it is replaced.
        if key:
            return key
    key = f"rlo_{random_id(20)}"
    runlight.store.set_setting(name, seal(key, runlight.secret))
    return key


def open_agents_key(runlight: Any, stored: str) -> str | None:
    """A site's agents key as kept in its setting: sealed, or plain text from before keys were sealed. None when it
    cannot be opened."""
    return stored if stored.startswith("rlo_") else unseal(stored, runlight.secret)


def _site_host(redirect: str) -> str:
    """A redirect address's host as a site's domains are kept: lowercase, with no port and no www."""
    return re.sub(r"^www\.", "", re.sub(r"\.+$", "", Url(redirect).hostname.lower()))


CODE_MS = 5 * 60_000
# An app stored before client ids were signed, which never finished connecting within a day, is removed.
UNUSED_CLIENT_MS = 86_400_000
# Registrations one address may make a minute.
REGISTRATIONS_PER_MINUTE = 10
# The longest client id, which carries the app's name and redirect addresses.
MAX_CLIENT_ID = 2048

# Per install, the per-address limit on registrations.
_registrations: weakref.WeakKeyDictionary[Any, Any] = weakref.WeakKeyDictionary()
_registrations_lock = threading.Lock()

CORS = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
    "access-control-allow-methods": "GET, POST, OPTIONS",
}

_STORED_CLIENT = re.compile(r"[a-f0-9]{32}\Z")
_SIGNED_CLIENT = re.compile(r"([A-Za-z0-9_-]{1,2000})\.([a-f0-9]{64})\Z")
_CHALLENGE = re.compile(r"[A-Za-z0-9_-]{43,128}\Z")
_ESCAPES = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}


def _base64url(text: str) -> str:
    return base64.urlsafe_b64encode(_js.encode(text)).decode("ascii").rstrip("=")


def _from_base64url(text: str) -> str:
    return _js.utf8(base64.urlsafe_b64decode(text + "=" * (-len(text) % 4)))


def _client_key(runlight: Any) -> str:
    """The key client ids are signed with, made on first use and kept in the database for every process."""
    # Written only if no other request wrote one first, so every process signs with the same key.
    return runlight.store.setting_or_add("oauth-key", lambda: random_id(32))


def _client_for(runlight: Any, id: str) -> dict[str, Any] | None:  # noqa: A002
    """The app a client id names, and where to note that it connected: {client, usedKey}. A new id
    carries the app's name and addresses, signed, so registering stores
    nothing and a flood of registrations fills nothing. Ids from before that
    were stored."""
    if _STORED_CLIENT.match(id):
        stored = runlight.store.setting(f"oauth-client:{id}")
        return {"client": _js.loads(stored), "usedKey": f"oauth-client:{id}"} if stored else None
    parts = _SIGNED_CLIENT.match(id)
    if not parts or len(id) > MAX_CLIENT_ID:
        return None
    if not _constant_time_equal(parts.group(2), hmac(_client_key(runlight), parts.group(1))):
        return None
    meta = _js.loads(_from_base64url(parts.group(1)))
    used_key = f"oauth-used:{sha256(id)}"
    used = runlight.store.setting(used_key)
    client: dict[str, Any] = {"name": meta["n"], "redirects": meta["r"], "createdAt": meta["t"]}
    if used:
        client["usedAt"] = _js.number(used)
    return {"client": client, "usedKey": used_key}


def _constant_time_equal(a: str, b: str) -> bool:
    return len(a) == len(b) and _hmac.compare_digest(a.encode("utf-8"), b.encode("utf-8"))


def _esc(value: str) -> str:
    return re.sub("[&<>\"']", lambda m: _ESCAPES[m.group(0)], value)


def _json(body: Any, status: int = 200) -> Response:
    return Response(_js.dumps(body), status, {"content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", **CORS})


def _oauth_error(error: str, description: str, status: int = 400) -> Response:
    return _json({"error": error, "error_description": description}, status)


def s256(verifier: str) -> str:
    """base64url of SHA-256, as PKCE's S256 method compares."""
    return base64.urlsafe_b64encode(hashlib.sha256(_js.encode(verifier)).digest()).decode("ascii").rstrip("=")


_HTTPS = re.compile(r"https://[^/]+")
_LOOPBACK = re.compile(r"http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?/")
_NATIVE = re.compile(r"[a-z][a-z0-9-]*(\.[a-z0-9-]+)+:/[^/]")


def _allowed_redirect(value: str) -> bool:
    """Where an app may be sent back to: an https address, one on this computer, or a native app's own address as
    RFC 8252 describes, a scheme named for a domain it owns such as sh.runlight.mac:/oauth. Another app could claim
    the same scheme on a phone, so the code is only good with the PKCE verifier the real app kept. And one that
    parses as an address at all."""
    return bool(_HTTPS.match(value) or _LOOPBACK.match(value) or _NATIVE.match(value)) and Url.can_parse(value)


def _destination(redirect: str) -> str:
    """What the consent page names as where the answer goes: the site's host, or a native app's scheme."""
    to = Url(redirect)
    return to.host if to.protocol in ("https:", "http:") else to.protocol[:-1]


# The most an OAuth request's body may be: a registration, a consent form, or a code swap is far smaller.
MAX_BODY_BYTES = 64 * 1024


def resource_metadata_url(origin: str, base: str) -> str:
    """The URL that a 401 from the MCP endpoint points clients at, to start OAuth."""
    return f"{origin}{base}/.well-known/oauth-protected-resource"


def _allow_registration(runlight: Any, ip: str) -> bool:
    from .limit import RateLimit

    with _registrations_lock:
        limit = _registrations.get(runlight)
        if limit is None:
            limit = RateLimit(REGISTRATIONS_PER_MINUTE, runlight.now)
            _registrations[runlight] = limit
    return limit.allow(ip)


def _json_form(text: str) -> SearchParams:
    """`new URLSearchParams(Object.entries(await request.json().catch(() => ({})) ?? {}))`, each value as String()
    writes it."""
    form = SearchParams()
    ok, body = _js.try_loads(text)
    if not ok or body is None:
        return form
    if isinstance(body, dict):
        for k, v in body.items():
            form.append(k, _js.string(v))
    elif isinstance(body, list):
        for i, v in enumerate(body):
            form.append(str(i), _js.string(v))
    elif isinstance(body, str):
        # Object.entries of text gives each UTF-16 unit; a pair stays whole here.
        for i, c in enumerate(body):
            form.append(str(i), c)
    return form


def oauth_response(ctx: Mapping[str, Any], request: Request, path: str, url: Url, context: Mapping[str, Any] | None = None) -> Response | None:
    """Answers the OAuth paths, or returns None for anything else. `path` is
    relative to the routes' base; the two well-known documents are also answered
    at the site's root (`/.well-known/...`) for clients that look there."""
    context = context or {}
    runlight = ctx["runlight"]
    base: str = ctx["base"]
    issuer = f"{url.origin}{base}"
    known = path
    # Capped here, since not every host caps a request body before it reaches the app.
    if request.method == "POST" and path in ("/oauth/register", "/oauth/authorize", "/oauth/token"):
        if _js.number(request.headers.get("content-length") or 0) > MAX_BODY_BYTES or len(request.body()) > MAX_BODY_BYTES:
            return _oauth_error("invalid_request", "Send a smaller body", 413)
    if request.method == "OPTIONS" and (
        known.startswith("/.well-known/oauth-") or known.startswith("/.well-known/openid-configuration") or path.startswith("/oauth/")
    ):
        return Response("", 204, CORS)

    if known.startswith("/.well-known/oauth-protected-resource"):
        return _json({"resource": f"{issuer}/mcp", "authorization_servers": [issuer], "scopes_supported": [MCP_SCOPE], "bearer_methods_supported": ["header"]})
    if known.startswith("/.well-known/oauth-authorization-server") or known.startswith("/.well-known/openid-configuration"):
        return _json({
            "issuer": issuer,
            "authorization_endpoint": f"{issuer}/oauth/authorize",
            "token_endpoint": f"{issuer}/oauth/token",
            "registration_endpoint": f"{issuer}/oauth/register",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code"],
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": ["none"],
            "scopes_supported": SCOPES,
        })  # fmt: skip

    if path == "/oauth/register" and request.method == "POST":
        runlight.init()
        if not _allow_registration(runlight, runlight.client_ip(request, context)):
            return _oauth_error("invalid_client_metadata", "Too many registrations from this address. Wait a minute and try again.", 429)
        ok, body = _js.try_loads(request.text())
        if not ok:
            body = None
        uris = body.get("redirect_uris") if isinstance(body, dict) else None
        redirects = [r for r in (_js.string(u) for u in uris) if _allowed_redirect(r)][:10] if isinstance(uris, list) else []
        if not redirects:
            return _oauth_error("invalid_redirect_uri", "Register at least one https redirect address, or a native app's own scheme such as com.example.app:/callback")
        name = body.get("client_name") if isinstance(body, dict) else None
        return _register(runlight, "An app" if name is None else _js.string(name), redirects)

    if path == "/oauth/authorize" and request.method in ("GET", "POST"):
        runlight.init()
        tr = translator(accepted_language(request))
        html, lang = tr.html, tr.lang

        def page(title: str, body: str, status: int = 200) -> Response:
            return _page_in(lang, title, body, status)

        form = SearchParams(request.text()) if request.method == "POST" else url.search_params
        client_id = form.get("client_id") or ""
        found = _client_for(runlight, client_id)
        client = found["client"] if found is not None else None
        redirect = form.get("redirect_uri") or ""
        # Without a known client and one of its own addresses there is nowhere safe to send an answer.
        # An address that does not parse, from an app registered before those were refused, is no address of its own.
        if client is None or redirect not in client["redirects"] or not Url.can_parse(redirect):
            return page(html("oauth.unregisteredTitle"), f"<p>{html('oauth.startAgain')}</p>", 400)

        def back(params: Mapping[str, str]) -> Response:
            to = Url(redirect)
            query = to.search_params
            for k, v in params.items():
                query.set(k, v)
            state = form.get("state")
            if state:
                query.set("state", state)
            to.set_search_params(query)
            return Response("", 303, {"location": to.href, "cache-control": "no-store"})

        name = _js.string(client["name"])

        def refuse(params: Mapping[str, str]) -> Response:
            # Anyone can register an app with any address, so until an owner has allowed it once, a request
            # it got wrong ends on a page here rather than sending a visitor who is not signed in on to it.
            if _js.truthy(client.get("usedAt")):
                return back(params)
            said = params.get("error_description") or params["error"]
            return page(html("oauth.unsupportedTitle"), f"<p>{html('oauth.unsupported', {'app': _esc(name), 'error': _esc(said)})}</p>", 400)

        if form.get("response_type") != "code":
            return refuse({"error": "unsupported_response_type"})
        challenge = form.get("code_challenge") or ""
        if form.get("code_challenge_method") != "S256" or not _CHALLENGE.match(challenge):
            return refuse({"error": "invalid_request", "error_description": "PKCE with S256 is required"})
        # A hub asks for manage and a CMS plugin for cms, each on its own. An app asking for more than one
        # is a generic client asking for everything it was offered, and gets read, the least of them.
        scopes = list(dict.fromkeys(s for s in _js.SPACES.split(form.get("scope") or "") if s in SCOPES))
        cms = scopes == ["cms"]
        manage = scopes == ["manage"]
        # An app signing in as the person, such as Runlight for iPhone, which can do what they can.
        account = scopes == ["account"]
        # A CMS plugin is for the site it runs on: one of the sites counting its admin's domain, or a new one for it.
        host = _site_host(redirect)
        # As the tracker counts: a site that lists the domain, or the only site here when it lists none, which counts any.
        local = [s for s in runlight.sites if not runlight.remote(s["id"])]
        counting = local if len(local) == 1 and not local[0]["hostnames"] else [s for s in local if host in s["hostnames"]]

        # Signing an app in as the person suits anyone signed in, a viewer too, since it can only do what they can. Where
        # there are no accounts it acts as the owner instead, so there only the owner may allow it.
        allowed = ctx["isOwner"](request) or (account and bool(ctx.get("personal")) and bool(ctx.get("isReader")) and ctx["isReader"](request))
        if not allowed:
            # Someone signed in who may only read would be sent to sign in again and again.
            if ctx.get("isReader") and ctx["isReader"](request):
                site_only = ctx["isSiteOnly"](request) if ctx.get("isSiteOnly") else False
                return page(html("oauth.viewerTitle"), f"<p>{html('oauth.siteAccount' if site_only else 'oauth.viewer', {'app': _esc(name)})}</p>", 403)
            # The site stays, since on the way in it only says which one to offer first.
            kept = SearchParams([(k, v) for k, v in form.items() if k != "decision"])
            here = f"{url.pathname}?{kept.to_string()}"
            if ctx.get("signIn"):
                return Response("", 303, {"location": f"{ctx['signIn']}?next={_js.encode_uri_component(here)}", "cache-control": "no-store"})
            home = base or "/"
            link = f'<a href="{_esc(home)}">{_esc(url.host + home)}</a>'
            return page(html("oauth.signInTitle"), f"<p>{html('oauth.signIn', {'link': link, 'app': _esc(name)})}</p>", 401)

        if request.method == "GET":
            hidden = "".join(
                f'<input type="hidden" name="{k}" value="{_esc(form.get(k) or "")}">' if form.get(k) is not None else ""
                for k in ("response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource")
            ) + (f'<input type="hidden" name="csrf" value="{_esc(str(ctx["csrf"]()))}">' if ctx.get("csrf") else "")
            # The app names itself, so the page also shows where the answer goes, which it cannot fake.
            sends_to = f'<p class="note">{html("oauth.sendsTo", {"host": f"<strong>{_esc(_destination(redirect))}</strong>"})}</p>'
            buttons = (
                f'<div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">{html("oauth.deny")}</button>'
                f'<button type="submit" name="decision" value="allow">{html("oauth.allow")}</button></div></form>'
            )
            if cms:
                if not counting and not runlight.managed_sites:
                    return page(html("oauth.addSiteTitle"), f"<p>{html('oauth.addSite', {'host': f'<strong>{_esc(host)}</strong>', 'app': _esc(name)})}</p>", 400)
                choices = "".join(f'<option value="{_esc(s["id"])}">{_esc(s["name"])}</option>' for s in counting) + (
                    f'<option value="new">{html("oauth.newSite", {"host": _esc(host)})}</option>' if runlight.managed_sites and not counting else ""
                )
                return page(
                    html("oauth.connectTitle", {"app": _esc(name)}),
                    f"<p>{html('oauth.cmsIntro', {'app': f'<strong>{_esc(name)}</strong>', 'host': f'<strong>{_esc(host)}</strong>'})}</p>\n"
                    f"<p>{html('oauth.cmsDetail')}</p>\n"
                    f"{sends_to}\n"
                    f'<form method="post" action="{_esc(base)}/oauth/authorize">{hidden}\n'
                    f'<label>{html("app.site")}<select name="site">{choices}</select></label>\n'
                    f'<p class="note">{html("oauth.cmsNote", {"app": _esc(name)})}</p>\n'
                    f"{buttons}",
                )
            if account:
                personal = bool(ctx.get("personal"))
                return page(
                    html("oauth.connectTitle", {"app": _esc(name)}),
                    f"<p>{html('oauth.accountIntro' if personal else 'oauth.ownerIntro', {'app': f'<strong>{_esc(name)}</strong>'})}</p>\n"
                    f"<p>{html('oauth.accountDetail' if personal else 'oauth.ownerDetail')}</p>\n"
                    f"{sends_to}\n"
                    f'<form method="post" action="{_esc(base)}/oauth/authorize">{hidden}\n'
                    f'<p class="note">{html("oauth.accountNote", {"app": _esc(name)})}</p>\n'
                    f"{buttons}",
                )
            sites = runlight.sites
            if manage:
                # Changing settings is for one site at a time, so there is no "every site" here.
                wanted = form.get("site") or ""
                choices = "".join(
                    f'<option value="{_esc(s["id"])}"{" selected" if s["id"] == wanted else ""}>{_esc(s["name"])}</option>'
                    for s in sites
                    if not runlight.remote(s["id"])
                )
                return page(
                    html("oauth.connectTitle", {"app": _esc(name)}),
                    f"<p>{html('oauth.manageIntro', {'app': f'<strong>{_esc(name)}</strong>'})}</p>\n"
                    f"<p>{html('oauth.manageDetail')}</p>\n"
                    f"{sends_to}\n"
                    f'<form method="post" action="{_esc(base)}/oauth/authorize">{hidden}\n'
                    f'<label>{html("app.site")}<select name="site">{choices}</select></label>\n'
                    f'<p class="note">{html("oauth.manageNote", {"app": _esc(name)})}</p>\n'
                    f"{buttons}",
                )
            options = "".join(f'<option value="{_esc(s["id"])}">{html("oauth.siteOnly", {"site": _esc(s["name"])})}</option>' for s in sites)
            return page(
                html("oauth.connectTitle", {"app": _esc(name)}),
                f"<p>{html('oauth.readIntro', {'app': f'<strong>{_esc(name)}</strong>'})}</p>\n"
                f"{sends_to}\n"
                f'<form method="post" action="{_esc(base)}/oauth/authorize">{hidden}\n'
                f'<label>{html("oauth.readSites")}<select name="site"><option value="">{html("tokens.allSites")}</option>{options if len(sites) > 1 else ""}</select></label>\n'
                f'<p class="note">{html("oauth.readNote")}</p>\n'
                f"{buttons}",
            )
        # The consent form posts here from this page only; a form from another site is refused.
        origin = request.headers.get("origin")
        if origin and origin != url.origin:
            return page(html("oauth.anotherSiteTitle"), f"<p>{html('oauth.startAgain')}</p>", 403)
        if form.get("decision") != "allow":
            return back({"error": "access_denied"})
        site = form.get("site") or ""
        if cms:
            if site == "new":
                if counting:
                    site = counting[0]["id"]
                elif runlight.managed_sites:
                    try:
                        site = runlight.add_site({"hostnames": [host]})["id"]
                    except _js.RangeError as error:
                        # Such as an address, which a site cannot count by: there is no new site to make.
                        return back({"error": "invalid_request", "error_description": str(error)})
                else:
                    site = ""
            elif not any(s["id"] == site for s in counting):
                site = ""
            if not site:
                return back({"error": "invalid_request", "error_description": f"Pick a site that counts {host}"})
        if site and not runlight.site(site):
            return back({"error": "invalid_request", "error_description": "Unknown site"})
        if manage and (not site or runlight.remote(site)):
            return back({"error": "invalid_request", "error_description": "Pick the site to manage"})
        # The person's own sign-in reaches the sites their account does, so it names none.
        if account:
            site = ""
        code = random_id(32)
        by = ctx["accountOf"](request) if ctx.get("accountOf") else None
        grant: dict[str, Any] = {
            "client": client_id,
            "redirect": redirect,
            "challenge": challenge,
            "site": site,
            "scope": "cms" if cms else "manage" if manage else "account" if account else "read",
            "expires": runlight.now() + CODE_MS,
        }
        if by:
            grant["by"] = by
        runlight.store.set_setting(f"oauth-code:{sha256(code)}", _js.dumps(grant))
        return back({"code": code})

    if path == "/oauth/token" and request.method == "POST":
        runlight.init()
        kind = _js.trim((request.headers.get("content-type") or "").split(";")[0])
        form = _json_form(request.text()) if kind == "application/json" else SearchParams(request.text())
        if form.get("grant_type") != "authorization_code":
            return _oauth_error("unsupported_grant_type", "Only authorization_code is supported")
        key = f"oauth-code:{sha256(form.get('code') or '')}"
        # A code works once: it is gone before anything else is checked, and of two swaps at once only one gets it.
        stored = runlight.store.take_setting(key)
        grant = _js.loads(stored) if stored else None
        if not grant or grant["expires"] < runlight.now():
            return _oauth_error("invalid_grant", "The code has expired or was already used")
        if grant["client"] != form.get("client_id") or grant["redirect"] != form.get("redirect_uri"):
            return _oauth_error("invalid_grant", "The code was issued to another app")
        if s256(form.get("code_verifier") or "") != grant["challenge"]:
            return _oauth_error("invalid_grant", "The code verifier does not match")
        # The first row an app gets here: it has connected, so a request it gets wrong may go back to it.
        found = _client_for(runlight, grant["client"])
        client = found["client"] if found is not None else {}
        if found is not None and not _js.truthy(found["client"].get("usedAt")):
            stored_client = found["usedKey"].startswith("oauth-client:")
            runlight.store.set_setting(
                found["usedKey"], _js.dumps({**found["client"], "usedAt": runlight.now()}) if stored_client else _js.string(runlight.now())
            )
        secret = f"rl_{random_id(20)}"
        scope = grant.get("scope") if grant.get("scope") in ("cms", "manage", "account") else "read"
        # Where there are accounts, an app's sign-in is a person's, so one allowed by nobody in particular cannot be made.
        if scope == "account" and ctx.get("accountOf") and not grant.get("by"):
            return _oauth_error("invalid_grant", "Sign in to Runlight to allow this app")
        client_name = client.get("name")
        row = {
            "id": random_id(),
            "name": _js.cut(f"{'An app' if client_name is None else _js.string(client_name)} (OAuth)", 100),
            "site": grant["site"],
            # A CMS plugin's token is the site's dashboard key, which only opens its read-only dashboard there.
            "scope": "embed" if scope == "cms" else scope,
            "hash": sha256(secret),
            "hint": secret[-4:],
            "createdAt": runlight.now(),
            "lastUsedAt": None,
        }
        runlight.store.insert_token(row)
        # Someone removed, or no longer an owner, between allowing the app and its swapping the code gets nothing.
        if grant.get("by") and ctx.get("tokenMade") and not ctx["tokenMade"](row, grant["by"]):
            runlight.store.delete_token(row["id"])
            return _oauth_error("invalid_grant", "Whoever allowed this app can no longer connect it")
        # A hub's own address, from where it asked to be sent back, so the picker only ever sends choices there.
        if scope == "manage":
            runlight.store.set_setting(f"token-origin:{row['id']}", Url(grant["redirect"]).origin)
        # A CMS plugin gets the site's agents key too, so connecting fills in every key its settings ask for.
        if scope == "cms":
            return _json({"access_token": secret, "token_type": "Bearer", "scope": scope, "site": grant["site"], "agents_key": agents_key(runlight, grant["site"])})
        # site is not part of OAuth, but a hub needs to know which site it was given.
        answer: dict[str, Any] = {"access_token": secret, "token_type": "Bearer", "scope": scope}
        if grant["site"]:
            answer["site"] = grant["site"]
        return _json(answer)

    return None


def _register(runlight: Any, name: str, redirects: list[str]) -> Response:
    """Registers a client by signing its name and addresses into its id, so
    nothing is stored until an owner allows it and the app swaps its code."""
    now = runlight.now()
    # Apps stored before ids were signed, which never connected, and codes nobody exchanged are cleared away.
    for setting in runlight.store.settings_starting_with("oauth-client:"):
        client = _js.loads(setting["value"])
        if not _js.truthy(client.get("usedAt")) and now - client["createdAt"] >= UNUSED_CLIENT_MS:
            runlight.store.set_setting(setting["key"], None)
    for setting in runlight.store.settings_starting_with("oauth-code:"):
        ok, code = _js.try_loads(setting["value"])
        expires = code.get("expires", 0) if ok and isinstance(code, dict) else 0
        if _js.number(expires) < now:
            runlight.store.set_setting(setting["key"], None)
    client_name = _js.cut(_js.trim(name), 80) or "An app"
    payload = _base64url(_js.dumps({"n": client_name, "r": redirects, "t": now}))
    id_ = f"{payload}.{hmac(_client_key(runlight), payload)}"
    if len(id_) > MAX_CLIENT_ID:
        return _oauth_error("invalid_client_metadata", "Register fewer or shorter redirect addresses")
    return _json(
        {
            "client_id": id_,
            "client_name": client_name,
            "redirect_uris": redirects,
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code"],
            "response_types": ["code"],
        },
        201,
    )


# The consent page's look, which the sign-in pages share: the Runlight mark over a card that fits any screen. On a
# phone, where an app opens it in a sheet, the buttons stack full width with Allow on top, and fields keep to 16px text
# so the browser does not zoom in on them.
_OAUTH_CSS = (
    ":root{color-scheme:light dark;--page:#f4f4f5;--card:#fff;--ink:#111827;--muted:#4b5563;--line:#e5e7eb;--field:#fff}"
    "@media (prefers-color-scheme:dark){:root{--page:#09090b;--card:#141417;--ink:#fafafa;--muted:#a1a1aa;--line:#27272a;--field:#0c0c0e}}"
    "*{box-sizing:border-box}"
    'body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--page);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%}'
    "main{width:min(440px,100%);padding:28px;border:1px solid var(--line);border-radius:16px;background:var(--card)}"
    ".brand{display:flex;align-items:center;gap:9px;margin:0 0 22px;font-weight:700;font-size:16px}.mark{width:27px;height:27px;flex:none}"
    "h1{margin:0 0 12px;font-size:21px;line-height:1.3}p{margin:0 0 16px;color:var(--muted)}p strong{color:var(--ink)}a{color:inherit}"
    "label{display:block;margin:0 0 16px;font-size:13px;font-weight:600}"
    'select{display:block;width:100%;height:42px;margin-top:6px;padding:0 36px 0 12px;border:1px solid var(--line);border-radius:8px;background:var(--field) url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 16 16%27%3E%3Cpath d=%27M4 6l4 4 4-4%27 fill=%27none%27 stroke=%27%238a8a93%27 stroke-width=%271.6%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E") right 12px center/14px no-repeat;color:var(--ink);font:inherit;font-weight:400;appearance:none;cursor:pointer}'
    ".note{font-size:13px}.buttons{display:flex;justify-content:flex-end;gap:8px;margin-top:22px}"
    "button{height:42px;padding:0 20px;border:0;border-radius:8px;background:var(--ink);color:var(--card);font:inherit;font-weight:600;cursor:pointer}"
    "button.ghost{background:none;color:var(--ink);border:1px solid var(--line)}"
    "@media (max-width:480px){body{place-items:start center;padding:16px 12px}main{padding:22px}.buttons{flex-direction:column-reverse}.buttons button{width:100%;height:46px}}"
    "@media (pointer:coarse){select,input{font-size:16px}}"
)


def _page_in(lang: str, title: str, body: str, status: int = 200) -> Response:
    """A page in the visitor's language, with a title already written as HTML."""
    return Response(
        f'<!doctype html><html lang="{lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        f'<meta name="robots" content="noindex"><title>{title} | Runlight</title>\n'
        f'<style>{_OAUTH_CSS}</style></head><body><main><div class="brand">{MARK}<span>Runlight</span></div>'
        f"<h1>{title}</h1>{body}</main></body></html>",
        status,
        {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            # No form-action rule: browsers apply it to the redirect back to the app after Allow.
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'",
            "x-frame-options": "DENY",
            # same-origin, not no-referrer: under no-referrer a form post carries Origin: null, which the consent check
            # refuses.
            "referrer-policy": "same-origin",
        },
    )
