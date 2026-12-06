"""app-access.test.ts, ported (PHP tests/Accounts/AppAccessTest.php): Sign in with Runlight for the apps, which act
as whoever allowed them, and manage tokens for every site, which only the owner or an admin makes."""

from __future__ import annotations

import base64
import html
import os
import re
from typing import Any, Callable

from runlight import Runlight, _js
from runlight.http import Request, Response, SearchParams, Url
from runlight.oauth import s256
from runlight.store import Stores

ORIGIN = "https://example.com"
APP = "sh.runlight.mac:/oauth"
Handler = Callable[[Request], Response]


def req(path: str, method: str = "GET", headers: dict[str, str] | None = None, body: str = "") -> Request:
    return Request(f"{ORIGIN}{path}", method, headers or {}, body)


def form(path: str, fields: dict[str, str]) -> Request:
    return req(path, "POST", {"content-type": "application/x-www-form-urlencoded"}, SearchParams(fields).to_string())


def cookie_of(response: Response) -> str:
    return (response.headers.get("set-cookie") or "").split(";")[0]


def body(response: Response) -> Any:
    return _js.loads(response.text())


def sign_in_app(handler: Handler, auth: dict[str, str]) -> dict[str, str]:
    """Signs an app in with Sign in with Runlight, as the iPhone app does, by whoever `auth` (a cookie or a bearer) is."""
    registered = handler(req("/runlight/oauth/register", "POST", {"content-type": "application/json"}, _js.dumps({"client_name": "Runlight for iPhone", "redirect_uris": [APP]})))
    assert registered.status == 201, "a native app's own scheme can be registered"
    client_id = body(registered)["client_id"]
    verifier = base64.urlsafe_b64encode(os.urandom(32)).decode("ascii").rstrip("=")
    params = SearchParams({
        "response_type": "code", "client_id": client_id, "redirect_uri": APP, "scope": "account", "state": "s",
        "code_challenge": s256(verifier), "code_challenge_method": "S256",
    }).to_string()  # fmt: skip
    page = handler(req(f"/runlight/oauth/authorize?{params}", "GET", auth))
    assert page.status == 200
    consent = page.text()
    found = re.search(r'name="csrf" value="([^"]+)"', consent)
    csrf = f"&csrf={_js.encode_uri_component(html.unescape(found.group(1)))}" if found else ""
    allow = handler(req("/runlight/oauth/authorize", "POST", {**auth, "origin": ORIGIN, "content-type": "application/x-www-form-urlencoded"}, f"{params}&decision=allow{csrf}"))
    back = allow.headers.get("location") or ""
    assert back.startswith(f"{APP}?"), f"sent back to the app, not {back}"
    code = Url(back).search_params.get("code") or ""
    swapped = body(handler(form("/runlight/oauth/token", {"grant_type": "authorization_code", "code": code, "client_id": client_id, "redirect_uri": APP, "code_verifier": verifier})))
    return {"token": swapped.get("access_token", ""), "consent": consent, "scope": swapped.get("scope", "")}


def _json_as(handler: Handler) -> Callable[..., Response]:
    def json(auth: dict[str, str], method: str, path: str, payload: Any = None) -> Response:
        return handler(req(f"/runlight{path}", method, {**auth, "content-type": "application/json"}, "" if payload is None else _js.dumps(payload)))

    return json


def test_an_app_signed_in_where_there_are_no_accounts_acts_as_the_owner_and_signs_itself_out() -> None:
    rl = Runlight({"store": Stores.sqlite(":memory:"), "managedSites": True})
    handler = rl.routes({"token": "secret"}).handle
    site = rl.add_site({"name": "Blog", "hostnames": ["blog.example"]})
    signed = sign_in_app(handler, {"authorization": "Bearer secret"})
    assert signed["scope"] == "account"
    assert re.search(r"Runlight for iPhone</strong> wants to sign in to this Runlight as its owner", signed["consent"])
    assert re.search(r"sends you back to <strong>sh\.runlight\.mac</strong>", signed["consent"]), "the page names the app it goes back to"

    app = {"authorization": f"Bearer {signed['token']}"}
    json = _json_as(handler)
    assert body(json(app, "GET", "/api/token")) == {"scope": "account", "site": "", "role": "owner"}
    assert json(app, "PATCH", f"/api/sites/{site['id']}", {"name": "The blog"}).status == 200, "it changes what the owner can"
    assert json(app, "POST", "/api/tokens", {"name": "A script", "site": ""}).status == 201, "including making tokens"
    assert rl.site(site["id"])["name"] == "The blog"
    listed = body(handler(req("/runlight/api/tokens", "GET", {"authorization": "Bearer secret"})))["tokens"]
    assert any(t["scope"] == "account" and t["name"] == "Runlight for iPhone (OAuth)" for t in listed), "it shows in Settings, MCP & API"

    assert json(app, "DELETE", "/api/token").status == 200
    assert json(app, "GET", "/api/token").status == 401, "signed out"
    assert json(app, "PATCH", f"/api/sites/{site['id']}", {"name": "Again"}).status == 401


def test_an_app_signed_in_to_an_account_does_what_that_person_can_and_goes_when_their_sessions_end(databases) -> None:
    rl = Runlight({"store": Stores.from_db(databases.db("sqlite")), "managedSites": True, "secret": "k" * 64})
    handler = rl.routes({"token": "app-token", "accounts": True}).handle
    alpha = rl.add_site({"name": "Alpha", "hostnames": ["alpha.example"]})["id"]
    beta = rl.add_site({"name": "Beta", "hostnames": ["beta.example"]})["id"]
    password = "a long password"
    json = _json_as(handler)
    owner = {"cookie": cookie_of(handler(form("/runlight/setup", {"code": "app-token", "email": "owner@example.com", "password": password, "again": password})))}

    def join(email: str, role: str, site: str | None = None) -> dict[str, str]:
        where: dict[str, Any] = {"site": site} if site is not None else {"allSites": True}
        link = Url(body(json(owner, "POST", "/api/people", {**where, "email": email, "role": role}))["link"])
        return {"cookie": cookie_of(handler(form("/runlight/invite", {"code": link.search_params.get("code") or "", "password": password, "again": password})))}

    viewer = join("vi@example.com", "viewer")
    member = join("mo@example.com", "member")
    kept = join("al@example.com", "member", alpha)

    def bearer(token: str) -> dict[str, str]:
        return {"authorization": f"Bearer {token}"}

    owner_app = bearer(sign_in_app(handler, owner)["token"])
    viewer_app = bearer(sign_in_app(handler, viewer)["token"])
    member_app = bearer(sign_in_app(handler, member)["token"])
    kept_app = bearer(sign_in_app(handler, kept)["token"])

    assert body(json(owner_app, "GET", "/api/token")) == {"scope": "account", "site": "", "role": "owner", "email": "owner@example.com"}
    assert body(json(kept_app, "GET", "/api/token")) == {"scope": "account", "site": alpha, "role": "member", "email": "al@example.com"}

    # The owner's app does what the owner does, install-wide settings too.
    assert json(owner_app, "GET", "/api/people").status == 200
    assert json(owner_app, "PATCH", f"/api/sites/{beta}", {"name": "Beta two"}).status == 200
    # A viewer's app reads every site and changes nothing.
    assert json(viewer_app, "GET", f"/api/stats?site={beta}&period=today").status == 200
    assert json(viewer_app, "PATCH", f"/api/sites/{beta}", {"name": "Nope"}).status == 403
    # A member's app changes sites but not the install-wide controls.
    assert json(member_app, "POST", f"/api/goals?site={beta}", {"name": "Signup", "kind": "event", "match": "Signup"}).status == 201
    assert json(member_app, "GET", "/api/people").status == 403
    # An account kept to one site keeps its app to that site.
    assert json(kept_app, "GET", f"/api/stats?site={alpha}&period=today").status == 200
    assert json(kept_app, "GET", f"/api/stats?site={beta}&period=today").status == 404

    # Made a viewer: the app stays signed in, and now only reads.
    member_id = body(json(member, "GET", "/api/account"))["account"]["id"]
    assert json(owner, "PATCH", f"/api/people/{member_id}", {"role": "viewer"}).status == 200
    assert json(member_app, "GET", "/api/token").status == 200
    assert json(member_app, "POST", f"/api/goals?site={beta}", {"name": "Again", "kind": "event", "match": "x"}).status == 403

    # A new password ends every sign-in, the app's too, as it does every other browser's.
    changed = json(viewer, "POST", "/api/account/password", {"current": password, "next": "another long password"})
    assert changed.status == 200
    assert json(viewer_app, "GET", "/api/token").status == 401
    assert json(viewer_app, "GET", f"/api/stats?site={beta}&period=today").status == 401

    # Removed: gone.
    assert json(owner, "DELETE", f"/api/people/{member_id}").status == 200
    assert json(member_app, "GET", "/api/token").status == 401
    # The owner's app is untouched by all of that.
    assert json(owner_app, "GET", "/api/token").status == 200

    # No pasted token can be an app's sign-in.
    made = json(owner, "POST", "/api/tokens", {"name": "Sneaky", "site": "", "scope": "account"})
    assert body(made)["token"]["scope"] == "read"


def test_a_manage_token_for_every_site_changes_any_sites_settings_and_only_the_owner_or_an_admin_makes_one(databases) -> None:
    rl = Runlight({"store": Stores.from_db(databases.db("sqlite")), "managedSites": True, "secret": "k" * 64})
    handler = rl.routes({"token": "app-token", "accounts": True}).handle
    alpha = rl.add_site({"name": "Alpha", "hostnames": ["alpha.example"]})["id"]
    beta = rl.add_site({"name": "Beta", "hostnames": ["beta.example"]})["id"]
    password = "a long password"
    json = _json_as(handler)
    owner = {"cookie": cookie_of(handler(form("/runlight/setup", {"code": "app-token", "email": "owner@example.com", "password": password, "again": password})))}
    link = Url(body(json(owner, "POST", "/api/people", {"allSites": True, "email": "mo@example.com", "role": "member"}))["link"])
    member = {"cookie": cookie_of(handler(form("/runlight/invite", {"code": link.search_params.get("code") or "", "password": password, "again": password})))}

    refused = json(member, "POST", "/api/tokens", {"name": "Everything", "site": "", "scope": "manage"})
    assert refused.status == 403
    assert body(refused)["code"] == "token_all_sites"
    assert json(member, "POST", "/api/tokens", {"name": "One", "site": alpha, "scope": "manage"}).status == 201, "a member still makes one for a site"

    made = body(json(owner, "POST", "/api/tokens", {"name": "Everything", "site": "", "scope": "manage"}))
    assert made["token"]["scope"] == "manage"
    assert made["token"]["site"] == ""
    every = {"authorization": f"Bearer {made['secret']}"}
    assert body(json(every, "GET", "/api/token")) == {"scope": "manage", "site": ""}
    assert json(every, "PATCH", f"/api/sites/{alpha}", {"name": "Alpha two"}).status == 200
    assert json(every, "PATCH", f"/api/sites/{beta}", {"name": "Beta two"}).status == 200
    assert json(every, "POST", f"/api/goals?site={beta}", {"name": "Signup", "kind": "event", "match": "Signup"}).status == 201
    assert json(every, "GET", f"/api/stats?site={alpha}&period=today").status == 200, "it reads every site"
    assert json(every, "PATCH", "/api/sites/missing", {"name": "x"}).status == 404
    assert json(every, "PATCH", f"/api/sites/{alpha}", {"hostnames": "evil.example"}).status == 403, "never moves a site"
    assert json(every, "DELETE", f"/api/sites/{alpha}").status == 403, "never deletes one"
    assert json(every, "POST", "/api/tokens", {"name": "More", "site": ""}).status == 403, "never makes tokens"
    assert json(every, "GET", "/api/people").status != 200, "never sees people"
    assert rl.site(alpha)["name"] == "Alpha two"


def test_inside_a_host_app_with_no_accounts_only_the_owner_can_sign_an_app_in_since_its_sign_in_acts_as_the_owner() -> None:
    # As in a CMS: the host's own check says who may read and who owns it.
    rl = Runlight({"store": Stores.sqlite(":memory:"), "managedSites": True})

    def authorize(request: Request) -> bool | str:
        cookie = request.headers.get("cookie")
        return True if cookie == "owner" else "read" if cookie == "viewer" else False

    handler = rl.routes({"signIn": "/login", "authorize": authorize}).handle
    rl.add_site({"name": "Blog", "hostnames": ["blog.example"]})
    registered = handler(req("/runlight/oauth/register", "POST", {"content-type": "application/json"}, _js.dumps({"client_name": "Runlight for iPhone", "redirect_uris": [APP]})))
    client_id = body(registered)["client_id"]
    params = SearchParams({
        "response_type": "code", "client_id": client_id, "redirect_uri": APP, "scope": "account",
        "code_challenge": "a" * 43, "code_challenge_method": "S256",
    }).to_string()  # fmt: skip

    viewer = handler(req(f"/runlight/oauth/authorize?{params}", "GET", {"cookie": "viewer"}))
    assert viewer.status == 403, "a viewer cannot hand an app the owner's rights"
    forced = handler(req("/runlight/oauth/authorize", "POST", {"cookie": "viewer", "origin": ORIGIN, "content-type": "application/x-www-form-urlencoded"}, f"{params}&decision=allow"))
    assert forced.status == 403, "nor by posting the consent form itself"
    assert forced.headers.get("location") is None

    owner = handler(req(f"/runlight/oauth/authorize?{params}", "GET", {"cookie": "owner"}))
    assert owner.status == 200
    page = owner.text()
    assert re.search(r"wants to sign in to this Runlight as its owner", page), "the owner is told it acts as the owner"
    assert not re.search(r"Changing your password", page), "and promised nothing about passwords, which the host keeps"
