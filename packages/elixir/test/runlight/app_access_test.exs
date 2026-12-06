defmodule Runlight.AppAccessTest do
  @moduledoc "Sign in with Runlight for the apps, and manage tokens for every site, as packages/sdk/test/app-access.test.ts checks them."
  use ExUnit.Case, async: true

  alias Runlight.Http.Request
  alias Runlight.Http.Response
  alias Runlight.JS
  alias Runlight.Test.Stores

  @origin "https://example.com"
  @app "sh.runlight.mac:/oauth"
  @password "a long password"

  defp req(path, opts), do: Request.new(@origin <> path, opts)

  defp form(path, fields),
    do:
      req(path,
        method: "POST",
        headers: [{"content-type", "application/x-www-form-urlencoded"}],
        body: URI.encode_query(fields)
      )

  defp cookie_of(response), do: (Response.header(response, "set-cookie") || "") |> String.split(";") |> hd()

  defp b64url(bytes), do: Base.url_encode64(bytes, padding: false)

  defp body(response), do: Jason.decode!(response.body)

  defp json(handler, auth, method, path, payload \\ nil) do
    handler.(
      req("/runlight" <> path,
        method: method,
        headers: auth ++ [{"content-type", "application/json"}],
        body: if(payload == nil, do: "", else: Jason.encode!(payload))
      )
    )
  end

  defp new_rl(opts) do
    {store, cleanup} = Stores.store(:sqlite)
    on_exit(cleanup)
    rl = Runlight.new([store: store, managed_sites: true] ++ opts)
    Runlight.init(rl)
    rl
  end

  defp add_site(rl, name, host), do: Runlight.add_site(rl, JS.obj(name: name, hostnames: [host]))

  # Signs an app in with Sign in with Runlight, as the iPhone app does, by whoever `auth` (a cookie or a bearer) is.
  defp sign_in_app(handler, auth) do
    registered =
      handler.(
        req("/runlight/oauth/register",
          method: "POST",
          headers: [{"content-type", "application/json"}],
          body: Jason.encode!(%{client_name: "Runlight for iPhone", redirect_uris: [@app]})
        )
      )

    assert registered.status == 201, "a native app's own scheme can be registered"
    client_id = body(registered)["client_id"]
    verifier = b64url(:crypto.strong_rand_bytes(32))

    params =
      URI.encode_query([
        {"response_type", "code"},
        {"client_id", client_id},
        {"redirect_uri", @app},
        {"scope", "account"},
        {"state", "s"},
        {"code_challenge", b64url(:crypto.hash(:sha256, verifier))},
        {"code_challenge_method", "S256"}
      ])

    page = handler.(req("/runlight/oauth/authorize?" <> params, headers: auth))
    assert page.status == 200
    consent = page.body

    csrf =
      case Regex.run(~r/name="csrf" value="([^"]+)"/, consent) do
        [_, value] -> "&csrf=" <> URI.encode_www_form(value)
        _ -> ""
      end

    allow =
      handler.(
        req("/runlight/oauth/authorize",
          method: "POST",
          headers: auth ++ [{"origin", @origin}, {"content-type", "application/x-www-form-urlencoded"}],
          body: params <> "&decision=allow" <> csrf
        )
      )

    back = Response.header(allow, "location") || ""
    assert String.starts_with?(back, @app <> "?"), "sent back to the app, not #{back}"
    code = URI.decode_query(URI.parse(back).query)["code"]

    swapped =
      handler.(
        form("/runlight/oauth/token", %{
          grant_type: "authorization_code",
          code: code,
          client_id: client_id,
          redirect_uri: @app,
          code_verifier: verifier
        })
      )

    answer = body(swapped)
    %{token: answer["access_token"], consent: consent, scope: answer["scope"]}
  end

  # The owner of an install with accounts, signed in with a cookie.
  defp owner_of(handler) do
    [
      {"cookie",
       cookie_of(
         handler.(
           form("/runlight/setup", %{
             code: "app-token",
             email: "owner@example.com",
             password: @password,
             again: @password
           })
         )
       )}
    ]
  end

  defp join(handler, owner, email, role, site \\ nil) do
    where = if site, do: %{site: site}, else: %{allSites: true}

    link =
      URI.parse(
        body(json(handler, owner, "POST", "/api/people", Map.merge(where, %{email: email, role: role})))["link"]
      )

    code = URI.decode_query(link.query)["code"]
    [{"cookie", cookie_of(handler.(form("/runlight/invite", %{code: code, password: @password, again: @password})))}]
  end

  defp bearer(token), do: [{"authorization", "Bearer " <> token}]

  test "an app signed in where there are no accounts acts as the owner, and signs itself out" do
    rl = new_rl([])
    routes = Runlight.routes(rl, token: "secret")
    handler = &Runlight.Routes.handle(routes, &1)
    site = add_site(rl, "Blog", "blog.example")
    %{token: token, consent: consent, scope: scope} = sign_in_app(handler, bearer("secret"))
    assert scope == "account"
    assert consent =~ ~r/Runlight for iPhone<\/strong> wants to sign in to this Runlight as its owner/

    assert consent =~ ~r/sends you back to <strong>sh\.runlight\.mac<\/strong>/,
           "the page names the app it goes back to"

    as = bearer(token)
    assert body(json(handler, as, "GET", "/api/token")) == %{"scope" => "account", "site" => "", "role" => "owner"}

    assert json(handler, as, "PATCH", "/api/sites/#{site["id"]}", %{name: "The blog"}).status == 200,
           "it changes what the owner can"

    assert json(handler, as, "POST", "/api/tokens", %{name: "A script", site: ""}).status == 201,
           "including making tokens"

    assert Runlight.site(rl, site["id"])["name"] == "The blog"
    listed = body(handler.(req("/runlight/api/tokens", headers: bearer("secret"))))["tokens"]

    assert Enum.any?(listed, &(&1["scope"] == "account" and &1["name"] == "Runlight for iPhone (OAuth)")),
           "it shows in Settings, MCP & API"

    assert json(handler, as, "DELETE", "/api/token").status == 200
    assert json(handler, as, "GET", "/api/token").status == 401, "signed out"
    assert json(handler, as, "PATCH", "/api/sites/#{site["id"]}", %{name: "Again"}).status == 401
  end

  test "an app signed in to an account does what that person can, and goes when their sessions end" do
    rl = new_rl(secret: String.duplicate("k", 64))
    routes = Runlight.routes(rl, token: "app-token", accounts: true)
    handler = &Runlight.Routes.handle(routes, &1)
    alpha = add_site(rl, "Alpha", "alpha.example")
    beta = add_site(rl, "Beta", "beta.example")
    owner = owner_of(handler)
    viewer = join(handler, owner, "vi@example.com", "viewer")
    member = join(handler, owner, "mo@example.com", "member")
    kept = join(handler, owner, "al@example.com", "member", alpha["id"])

    owner_app = bearer(sign_in_app(handler, owner).token)
    viewer_app = bearer(sign_in_app(handler, viewer).token)
    member_app = bearer(sign_in_app(handler, member).token)
    kept_app = bearer(sign_in_app(handler, kept).token)

    assert body(json(handler, owner_app, "GET", "/api/token")) ==
             %{"scope" => "account", "site" => "", "role" => "owner", "email" => "owner@example.com"}

    assert body(json(handler, kept_app, "GET", "/api/token")) ==
             %{"scope" => "account", "site" => alpha["id"], "role" => "member", "email" => "al@example.com"}

    # The owner's app does what the owner does, install-wide settings too.
    assert json(handler, owner_app, "GET", "/api/people").status == 200
    assert json(handler, owner_app, "PATCH", "/api/sites/#{beta["id"]}", %{name: "Beta two"}).status == 200
    # A viewer's app reads every site and changes nothing.
    assert json(handler, viewer_app, "GET", "/api/stats?site=#{beta["id"]}&period=today").status == 200
    assert json(handler, viewer_app, "PATCH", "/api/sites/#{beta["id"]}", %{name: "Nope"}).status == 403
    # A member's app changes sites but not the install-wide controls.
    goal = %{name: "Signup", kind: "event", match: "Signup"}
    assert json(handler, member_app, "POST", "/api/goals?site=#{beta["id"]}", goal).status == 201
    assert json(handler, member_app, "GET", "/api/people").status == 403
    # An account kept to one site keeps its app to that site.
    assert json(handler, kept_app, "GET", "/api/stats?site=#{alpha["id"]}&period=today").status == 200
    assert json(handler, kept_app, "GET", "/api/stats?site=#{beta["id"]}&period=today").status == 404

    # Made a viewer: the app stays signed in, and now only reads.
    member_id = body(json(handler, member, "GET", "/api/account"))["account"]["id"]
    assert json(handler, owner, "PATCH", "/api/people/#{member_id}", %{role: "viewer"}).status == 200
    assert json(handler, member_app, "GET", "/api/token").status == 200
    again = %{name: "Again", kind: "event", match: "x"}
    assert json(handler, member_app, "POST", "/api/goals?site=#{beta["id"]}", again).status == 403

    # A new password ends every sign-in, the app's too, as it does every other browser's.
    changed =
      json(handler, viewer, "POST", "/api/account/password", %{current: @password, next: "another long password"})

    assert changed.status == 200
    assert json(handler, viewer_app, "GET", "/api/token").status == 401
    assert json(handler, viewer_app, "GET", "/api/stats?site=#{beta["id"]}&period=today").status == 401

    # Removed: gone.
    assert json(handler, owner, "DELETE", "/api/people/#{member_id}").status == 200
    assert json(handler, member_app, "GET", "/api/token").status == 401
    # The owner's app is untouched by all of that.
    assert json(handler, owner_app, "GET", "/api/token").status == 200

    # No pasted token can be an app's sign-in.
    made = json(handler, owner, "POST", "/api/tokens", %{name: "Sneaky", site: "", scope: "account"})
    assert body(made)["token"]["scope"] == "read"
  end

  test "a manage token for every site changes any site's settings, and only the owner or an admin makes one" do
    rl = new_rl(secret: String.duplicate("k", 64))
    routes = Runlight.routes(rl, token: "app-token", accounts: true)
    handler = &Runlight.Routes.handle(routes, &1)
    alpha = add_site(rl, "Alpha", "alpha.example")
    beta = add_site(rl, "Beta", "beta.example")
    owner = owner_of(handler)
    member = join(handler, owner, "mo@example.com", "member")

    refused = json(handler, member, "POST", "/api/tokens", %{name: "Everything", site: "", scope: "manage"})
    assert refused.status == 403
    assert body(refused)["code"] == "token_all_sites"

    assert json(handler, member, "POST", "/api/tokens", %{name: "One", site: alpha["id"], scope: "manage"}).status ==
             201,
           "a member still makes one for a site"

    made = body(json(handler, owner, "POST", "/api/tokens", %{name: "Everything", site: "", scope: "manage"}))
    assert made["token"]["scope"] == "manage"
    assert made["token"]["site"] == ""
    every = bearer(made["secret"])
    assert body(json(handler, every, "GET", "/api/token")) == %{"scope" => "manage", "site" => ""}
    assert json(handler, every, "PATCH", "/api/sites/#{alpha["id"]}", %{name: "Alpha two"}).status == 200
    assert json(handler, every, "PATCH", "/api/sites/#{beta["id"]}", %{name: "Beta two"}).status == 200
    goal = %{name: "Signup", kind: "event", match: "Signup"}
    assert json(handler, every, "POST", "/api/goals?site=#{beta["id"]}", goal).status == 201

    assert json(handler, every, "GET", "/api/stats?site=#{alpha["id"]}&period=today").status == 200,
           "it reads every site"

    assert json(handler, every, "PATCH", "/api/sites/missing", %{name: "x"}).status == 404

    assert json(handler, every, "PATCH", "/api/sites/#{alpha["id"]}", %{hostnames: "evil.example"}).status == 403,
           "never moves a site"

    assert json(handler, every, "DELETE", "/api/sites/#{alpha["id"]}").status == 403, "never deletes one"
    assert json(handler, every, "POST", "/api/tokens", %{name: "More", site: ""}).status == 403, "never makes tokens"
    assert json(handler, every, "GET", "/api/people").status != 200, "never sees people"
    assert Runlight.site(rl, alpha["id"])["name"] == "Alpha two"
  end

  test "inside a host app with no accounts, only the owner can sign an app in, since its sign-in acts as the owner" do
    # As in a CMS: the host's own check says who may read and who owns it.
    rl = new_rl([])

    authorize = fn request ->
      case Request.header(request, "cookie") do
        "owner" -> true
        "viewer" -> "read"
        _ -> false
      end
    end

    routes = Runlight.routes(rl, sign_in: "/login", authorize: authorize)
    handler = &Runlight.Routes.handle(routes, &1)
    add_site(rl, "Blog", "blog.example")

    registered =
      handler.(
        req("/runlight/oauth/register",
          method: "POST",
          headers: [{"content-type", "application/json"}],
          body: Jason.encode!(%{client_name: "Runlight for iPhone", redirect_uris: [@app]})
        )
      )

    client_id = body(registered)["client_id"]

    params =
      URI.encode_query([
        {"response_type", "code"},
        {"client_id", client_id},
        {"redirect_uri", @app},
        {"scope", "account"},
        {"code_challenge", String.duplicate("a", 43)},
        {"code_challenge_method", "S256"}
      ])

    viewer = handler.(req("/runlight/oauth/authorize?" <> params, headers: [{"cookie", "viewer"}]))
    assert viewer.status == 403, "a viewer cannot hand an app the owner's rights"

    forced =
      handler.(
        req("/runlight/oauth/authorize",
          method: "POST",
          headers: [
            {"cookie", "viewer"},
            {"origin", @origin},
            {"content-type", "application/x-www-form-urlencoded"}
          ],
          body: params <> "&decision=allow"
        )
      )

    assert forced.status == 403, "nor by posting the consent form itself"
    assert Response.header(forced, "location") == nil

    owner = handler.(req("/runlight/oauth/authorize?" <> params, headers: [{"cookie", "owner"}]))
    assert owner.status == 200
    page = owner.body
    assert page =~ ~r/wants to sign in to this Runlight as its owner/, "the owner is told it acts as the owner"
    refute page =~ ~r/Changing your password/, "and promised nothing about passwords, which the host keeps"
  end
end
