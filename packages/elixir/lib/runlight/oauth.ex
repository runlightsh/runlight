defmodule Runlight.OAuth do
  @moduledoc false
  # Internal. OAuth for the MCP server, so apps that connect only through
  # OAuth (the Claude and ChatGPT web connectors) can reach it (the SDK's
  # oauth.ts). Runlight is both the resource and the authorization server.
  # The token an app gets is an ordinary API token, so it appears in
  # Settings, API and AI, beside the others. With the "account" scope (asked
  # for by the Runlight apps for iPhone and Mac, as Sign in with Runlight) it
  # acts as the account that allowed it: whatever that person can read and
  # change. With the "cms" scope (asked for by the WordPress, Drupal, and
  # Craft plugins) it is the site's dashboard key, and the answer also carries
  # the site's agents key.

  alias Runlight.Accounts.Pages
  alias Runlight.Crypto
  alias Runlight.Errors
  alias Runlight.Hash
  alias Runlight.Http.Request
  alias Runlight.Http.Response
  alias Runlight.JS
  alias Runlight.JS.Object
  alias Runlight.Messages
  alias Runlight.RateLimit
  alias Runlight.SearchParams
  alias Runlight.Store
  alias Runlight.Url

  @code_ms 5 * 60_000
  # An app stored before client ids were signed, which never finished connecting within a day, is removed.
  @unused_client_ms 86_400_000
  @registrations_per_minute 10
  # The longest client id, which carries the app's name and redirect addresses.
  @max_client_id 2048

  @cors [
    {"access-control-allow-origin", "*"},
    {"access-control-allow-headers", "authorization, content-type, mcp-protocol-version"},
    {"access-control-allow-methods", "GET, POST, OPTIONS"}
  ]

  # The consent page's look, which the sign-in pages share: the Runlight mark over a card that fits any screen. On a
  # phone, where an app opens it in a sheet, the buttons stack full width with Allow on top, and fields keep to 16px
  # text so the browser does not zoom in on them.
  @oauth_css ":root{color-scheme:light dark;--page:#f4f4f5;--card:#fff;--ink:#111827;--muted:#4b5563;--line:#e5e7eb;--field:#fff}" <>
               "@media (prefers-color-scheme:dark){:root{--page:#09090b;--card:#141417;--ink:#fafafa;--muted:#a1a1aa;--line:#27272a;--field:#0c0c0e}}" <>
               "*{box-sizing:border-box}" <>
               "body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--page);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,\"Segoe UI\",Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%}" <>
               "main{width:min(440px,100%);padding:28px;border:1px solid var(--line);border-radius:16px;background:var(--card)}" <>
               ".brand{display:flex;align-items:center;gap:9px;margin:0 0 22px;font-weight:700;font-size:16px}.mark{width:27px;height:27px;flex:none}" <>
               "h1{margin:0 0 12px;font-size:21px;line-height:1.3}p{margin:0 0 16px;color:var(--muted)}p strong{color:var(--ink)}a{color:inherit}" <>
               "label{display:block;margin:0 0 16px;font-size:13px;font-weight:600}" <>
               "select{display:block;width:100%;height:42px;margin-top:6px;padding:0 36px 0 12px;border:1px solid var(--line);border-radius:8px;background:var(--field) url(\"data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 16 16%27%3E%3Cpath d=%27M4 6l4 4 4-4%27 fill=%27none%27 stroke=%27%238a8a93%27 stroke-width=%271.6%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E\") right 12px center/14px no-repeat;color:var(--ink);font:inherit;font-weight:400;appearance:none;cursor:pointer}" <>
               ".note{font-size:13px}.buttons{display:flex;justify-content:flex-end;gap:8px;margin-top:22px}" <>
               "button{height:42px;padding:0 20px;border:0;border-radius:8px;background:var(--ink);color:var(--card);font:inherit;font-weight:600;cursor:pointer}" <>
               "button.ghost{background:none;color:var(--ink);border:1px solid var(--line)}" <>
               "@media (max-width:480px){body{place-items:start center;padding:16px 12px}main{padding:22px}.buttons{flex-direction:column-reverse}.buttons button{width:100%;height:46px}}" <>
               "@media (pointer:coarse){select,input{font-size:16px}}"

  @scopes ["read", "manage", "cms", "account"]
  # The scope the MCP endpoint offers. An MCP client asks for every scope it is offered, so it is offered
  # only read: manage and cms are for a hub and the CMS plugins, which ask for them by name.
  @mcp_scope "read"

  @doc "The scope the MCP endpoint offers, named in its 401 answer."
  def mcp_scope, do: @mcp_scope

  defp base64url(text), do: Base.url_encode64(text, padding: false)

  # The key client ids are signed with, made on first use and kept in the database for every process.
  defp client_key(rl) do
    # Written only if no other request wrote one first, so every process signs with the same key.
    Store.setting_or_add(rl.store, "oauth-key", fn -> Hash.random_id(32) end)
  end

  # The app a client id names, and where to note that it connected.
  defp client_for(rl, id) do
    cond do
      Regex.match?(~r/\A[a-f0-9]{32}\z/, id) ->
        case Store.setting(rl.store, "oauth-client:#{id}") do
          nil -> nil
          stored -> %{client: JS.parse!(stored), used_key: "oauth-client:#{id}"}
        end

      true ->
        with [_, payload, mac] <- Regex.run(~r/\A([A-Za-z0-9_-]{1,2000})\.([a-f0-9]{64})\z/, id),
             true <- JS.len16(id) <= @max_client_id,
             true <- Crypto.constant_time_equal?(mac, Hash.hmac(client_key(rl), payload)),
             bytes when is_binary(bytes) <- Crypto.from_base64url(payload),
             {:ok, %Object{} = meta} <- JS.parse(JS.decode_utf8(bytes)) do
          used_key = "oauth-used:#{Hash.sha256(id)}"
          used = Store.setting(rl.store, used_key)
          client = JS.obj(name: meta["n"], redirects: meta["r"], createdAt: meta["t"])
          client = if used, do: Object.put(client, "usedAt", JS.number(used)), else: client
          %{client: client, used_key: used_key}
        else
          _ -> nil
        end
    end
  end

  defp esc(value), do: JS.escape_html(value)

  defp json(body, status \\ 200) do
    Response.new(
      JS.stringify(body),
      status,
      [
        {"content-type", "application/json; charset=utf-8"},
        {"cache-control", "no-store"},
        {"x-content-type-options", "nosniff"}
      ] ++ @cors
    )
  end

  defp oauth_error(error, description, status \\ 400),
    do: json(JS.obj(error: error, error_description: description), status)

  @doc "base64url of SHA-256, as PKCE's S256 method compares."
  def s256(verifier), do: :crypto.hash(:sha256, verifier) |> base64url()

  # Where an app may be sent back to: an https address, one on this computer, or a native app's own address as
  # RFC 8252 describes, a scheme named for a domain it owns such as sh.runlight.mac:/oauth. Another app could claim
  # the same scheme on a phone, so the code is only good with the PKCE verifier the real app kept. And one that
  # parses as an address at all.
  defp allowed_redirect?(value),
    do:
      (Regex.match?(~r/^https:\/\/[^\/]+/, value) or
         Regex.match?(~r/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//, value) or
         Regex.match?(~r/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+:\/[^\/]/, value)) and
        Url.parse(value) != nil

  # What the consent page names as where the answer goes: the site's host, or a native app's scheme.
  defp destination(redirect) do
    to = Url.new(redirect)

    if to.protocol in ["https:", "http:"],
      do: Url.host(to),
      else: String.trim_trailing(to.protocol, ":")
  end

  # The most an OAuth request's body may be: a registration, a consent form, or a code swap is far smaller.
  @max_body_bytes 64 * 1024

  # A body past the cap is refused where it would be read, since not every host caps a request body before it
  # reaches the app.
  defp capped(request, fun) do
    if Request.longer?(request, @max_body_bytes),
      do: oauth_error("invalid_request", "Send a smaller body", 413),
      else: fun.()
  end

  @doc """
  The key a CMS plugin reports AI agents reading a site's pages with: made on first ask, or a new one that
  replaces it. It is kept sealed with the server's secret, as the mail service's keys are, so a copied
  database alone cannot report for the site; one kept before as plain text is sealed the next time it is read.
  """
  def agents_key(rl, site, replace \\ false) do
    name = "observe-key:#{site}"
    made = fn -> "rlo_" <> Hash.random_id(20) end

    existing =
      if not replace do
        sealed = Crypto.seal(made.(), rl.secret)
        stored = Store.setting_or_add(rl.store, name, fn -> sealed end)
        key = open_agents_key(rl, stored)

        if key && String.starts_with?(stored, "rlo_"),
          do: Store.set_setting(rl.store, name, Crypto.seal(key, rl.secret))

        # One sealed under a secret the server no longer has cannot be shown or checked, so it is replaced.
        key
      end

    existing ||
      (
        key = made.()
        Store.set_setting(rl.store, name, Crypto.seal(key, rl.secret))
        key
      )
  end

  @doc "A site's agents key as kept in its setting: sealed, or plain text from before keys were sealed. Nil when it cannot be opened."
  def open_agents_key(rl, stored),
    do: if(String.starts_with?(stored, "rlo_"), do: stored, else: Crypto.unseal(stored, rl.secret))

  # A redirect address's host as a site's domains are kept: lowercase, with no port and no www.
  defp site_host(redirect),
    do: Url.new(redirect).hostname |> JS.lower() |> String.replace(~r/\.+$/, "") |> String.replace(~r/^www\./, "")

  @doc "The URL that a 401 from the MCP endpoint points clients at, to start OAuth."
  def resource_metadata_url(origin, base), do: "#{origin}#{base}/.well-known/oauth-protected-resource"

  @doc "Answers the OAuth paths, or nil for anything else."
  def response(ctx, %Request{} = request, path, %Url{} = url) do
    rl = ctx.rl
    base = ctx.base
    issuer = "#{Url.origin(url)}#{base}"

    well_known =
      String.starts_with?(path, "/.well-known/oauth-") or String.starts_with?(path, "/.well-known/openid-configuration")

    cond do
      request.method == "OPTIONS" and (well_known or String.starts_with?(path, "/oauth/")) ->
        Response.new(nil, 204, @cors)

      String.starts_with?(path, "/.well-known/oauth-protected-resource") ->
        json(
          JS.obj(
            resource: "#{issuer}/mcp",
            authorization_servers: [issuer],
            scopes_supported: [@mcp_scope],
            bearer_methods_supported: ["header"]
          )
        )

      String.starts_with?(path, "/.well-known/oauth-authorization-server") or
          String.starts_with?(path, "/.well-known/openid-configuration") ->
        json(
          JS.obj(
            issuer: issuer,
            authorization_endpoint: "#{issuer}/oauth/authorize",
            token_endpoint: "#{issuer}/oauth/token",
            registration_endpoint: "#{issuer}/oauth/register",
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
            scopes_supported: @scopes
          )
        )

      path == "/oauth/register" and request.method == "POST" ->
        Runlight.init(rl)
        limit = RateLimit.new(rl.table, :oauth_registrations, @registrations_per_minute)

        if RateLimit.allow?(limit, Runlight.client_ip(rl, request), Runlight.now(rl)) do
          capped(request, fn -> registration(rl, request) end)
        else
          oauth_error(
            "invalid_client_metadata",
            "Too many registrations from this address. Wait a minute and try again.",
            429
          )
        end

      path == "/oauth/authorize" and request.method in ["GET", "POST"] ->
        Runlight.init(rl)

        if request.method == "POST",
          do: capped(request, fn -> authorize(ctx, request, url) end),
          else: authorize(ctx, request, url)

      path == "/oauth/token" and request.method == "POST" ->
        Runlight.init(rl)
        capped(request, fn -> token(ctx, request) end)

      true ->
        nil
    end
  end

  defp registration(rl, request) do
    body =
      case Request.json(request),
        do: (
          {:ok, %Object{} = b} -> b
          _ -> nil
        )

    redirects =
      case body && body["redirect_uris"] do
        list when is_list(list) ->
          list |> Enum.map(&JS.string/1) |> Enum.filter(&allowed_redirect?/1) |> Enum.take(10)

        _ ->
          []
      end

    if redirects == [],
      do:
        oauth_error(
          "invalid_redirect_uri",
          "Register at least one https redirect address, or a native app's own scheme such as com.example.app:/callback"
        ),
      else: register(rl, JS.string(JS.nullish(body && JS.prop(body, "client_name"), "An app")), redirects)
  end

  defp authorize(ctx, request, url) do
    rl = ctx.rl
    base = ctx.base
    form = if request.method == "POST", do: SearchParams.parse(Request.text(request)), else: Url.search_params(url)
    get = fn name -> SearchParams.get(form, name) end
    client_id = get.("client_id") || ""
    found = client_for(rl, client_id)
    client = found && found.client
    redirect = get.("redirect_uri") || ""
    lang = Messages.accepted_language(request)
    h = &Messages.html(lang, &1, &2)

    # Without a known client and one of its own addresses there is nowhere safe to send an answer. An address
    # that does not parse, from an app registered before those were refused, is no address of its own.
    if client == nil or redirect not in (client["redirects"] || []) or Url.parse(redirect) == nil do
      page(lang, h.("oauth.unregisteredTitle", %{}), "<p>#{h.("oauth.startAgain", %{})}</p>", 400)
    else
      back = fn params ->
        to = Url.new(redirect)
        query = Enum.reduce(params, Url.search_params(to), fn {k, v}, q -> SearchParams.set(q, k, v) end)
        state = get.("state")
        query = if state not in [nil, ""], do: SearchParams.set(query, "state", state), else: query
        Response.new(nil, 303, [{"location", Url.href(Url.with_params(to, query))}, {"cache-control", "no-store"}])
      end

      # Until an owner has allowed it once, a request it got wrong ends on a page here.
      refuse = fn params ->
        if JS.truthy?(client["usedAt"]) do
          back.(params)
        else
          said =
            Enum.find_value(params, fn {k, v} -> if k == "error_description", do: v end) ||
              Enum.find_value(params, fn {k, v} -> if k == "error", do: v end)

          page(
            lang,
            h.("oauth.unsupportedTitle", %{}),
            "<p>#{h.("oauth.unsupported", %{"app" => esc(client["name"]), "error" => esc(said)})}</p>",
            400
          )
        end
      end

      challenge = get.("code_challenge") || ""
      # A hub asks for manage and a CMS plugin for cms, each on its own. An app asking for more than one
      # is a generic client asking for everything it was offered, and gets read, the least of them.
      scopes = String.split(get.("scope") || "", ~r/\s+/u) |> Enum.filter(&(&1 in @scopes)) |> Enum.uniq()
      cms = scopes == ["cms"]
      manage = scopes == ["manage"]
      # An app signing in as the person, such as Runlight for iPhone, which can do what they can.
      account = scopes == ["account"]
      # A CMS plugin is for the site it runs on: one of the sites counting its admin's domain, or a new one for it.
      host = site_host(redirect)

      # As the tracker counts: a site that lists the domain, or the only site here when it lists none, which counts any.
      local = Enum.filter(Runlight.sites(rl), &(Runlight.remote(rl, &1["id"]) == nil))

      counting =
        if match?([_], local) and (hd(local)["hostnames"] || []) == [],
          do: local,
          else: Enum.filter(local, &(host in (&1["hostnames"] || [])))

      cond do
        get.("response_type") != "code" ->
          refuse.([{"error", "unsupported_response_type"}])

        get.("code_challenge_method") != "S256" or not Regex.match?(~r/\A[A-Za-z0-9_-]{43,128}\z/, challenge) ->
          refuse.([{"error", "invalid_request"}, {"error_description", "PKCE with S256 is required"}])

        # Signing an app in as the person suits anyone signed in, a viewer too, since it can only do what
        # they can. Where there are no accounts it acts as the owner instead, so there only the owner may
        # allow it.
        not (ctx.is_owner.(request) or
                 (account and ctx[:personal] == true and ctx.is_reader != nil and ctx.is_reader.(request))) ->
          cond do
            # Someone signed in who may only read would be sent to sign in again and again.
            ctx.is_reader && ctx.is_reader.(request) ->
              site_only = ctx[:is_site_only] != nil and ctx.is_site_only.(request)

              page(
                lang,
                h.("oauth.viewerTitle", %{}),
                "<p>#{h.(if(site_only, do: "oauth.siteAccount", else: "oauth.viewer"), %{"app" => esc(client["name"])})}</p>",
                403
              )

            ctx.sign_in ->
              # The site stays, since on the way in it only says which one to offer first.
              here = "#{url.pathname}?#{SearchParams.to_string(Enum.reject(form, fn {k, _} -> k == "decision" end))}"

              Response.new(nil, 303, [
                {"location", "#{ctx.sign_in}?next=#{JS.encode_uri_component(here)}"},
                {"cache-control", "no-store"}
              ])

            true ->
              link =
                ~s(<a href="#{esc(if base == "", do: "/", else: base)}">#{esc(Url.host(url) <> if(base == "", do: "/", else: base))}</a>)

              page(
                lang,
                h.("oauth.signInTitle", %{}),
                "<p>#{h.("oauth.signIn", %{"link" => link, "app" => esc(client["name"])})}</p>",
                401
              )
          end

        request.method == "GET" ->
          mode =
            cond do
              cms -> {:cms, host, counting}
              account -> {:account, ctx[:personal] == true}
              true -> manage
            end

          consent(rl, base, client, form, redirect, lang, mode, ctx[:csrf])

        true ->
          # The consent form posts here from this page only; a form from another site is refused.
          origin = Request.header(request, "origin")

          cond do
            origin not in [nil, ""] and origin != Url.origin(url) ->
              page(lang, h.("oauth.anotherSiteTitle", %{}), "<p>#{h.("oauth.startAgain", %{})}</p>", 403)

            get.("decision") != "allow" ->
              back.([{"error", "access_denied"}])

            true ->
              site = get.("site") || ""

              case if(cms, do: cms_site(rl, site, host, counting), else: {:ok, site}) do
                {:ok, site} ->
                  scope =
                    cond do
                      cms -> "cms"
                      manage -> "manage"
                      account -> "account"
                      true -> "read"
                    end

                  allow(ctx, request, back, site, %{
                    client: client_id,
                    redirect: redirect,
                    challenge: challenge,
                    scope: scope
                  })

                {:error, description} ->
                  back.([{"error", "invalid_request"}, {"error_description", description}])
              end
          end
      end
    end
  end

  # The site a CMS plugin gets: "new" is the first counting site, or else a new one for its host.
  defp cms_site(rl, site, host, counting) do
    site =
      cond do
        site == "new" ->
          try do
            case counting do
              [first | _] -> first["id"]
              [] -> if rl.managed_sites, do: Runlight.add_site(rl, JS.obj(hostnames: [host]))["id"], else: ""
            end
          rescue
            # Such as an address, which a site cannot count by: there is no new site to make.
            error ->
              if Errors.range?(error), do: {:error, Exception.message(error)}, else: reraise(error, __STACKTRACE__)
          end

        Enum.any?(counting, &(&1["id"] == site)) ->
          site

        true ->
          ""
      end

    case site do
      {:error, _} = error -> error
      "" -> {:error, "Pick a site that counts #{host}"}
      site -> {:ok, site}
    end
  end

  # The code for an allowed request, once its site is known.
  defp allow(ctx, request, back, site, ask) do
    rl = ctx.rl

    cond do
      site != "" and Runlight.site(rl, site) == nil ->
        back.([{"error", "invalid_request"}, {"error_description", "Unknown site"}])

      ask.scope == "manage" and (site == "" or Runlight.remote(rl, site) != nil) ->
        back.([{"error", "invalid_request"}, {"error_description", "Pick the site to manage"}])

      true ->
        # The person's own sign-in reaches the sites their account does, so it names none.
        site = if ask.scope == "account", do: "", else: site
        code = Hash.random_id(32)
        by = if ctx.account_of, do: ctx.account_of.(request)

        grant =
          JS.obj(
            client: ask.client,
            redirect: ask.redirect,
            challenge: ask.challenge,
            site: site,
            scope: ask.scope,
            expires: Runlight.now(rl) + @code_ms,
            by: if(by, do: by, else: :undefined)
          )

        Store.set_setting(rl.store, "oauth-code:#{Hash.sha256(code)}", JS.stringify(grant))
        back.([{"code", code}])
    end
  end

  # `csrf` gives the token the consent form sends back in its csrf field, for the app's own check of where it
  # comes from.
  defp consent(rl, base, client, form, redirect, lang, mode, csrf) do
    fields =
      ~w(response_type client_id redirect_uri code_challenge code_challenge_method state scope resource)
      |> Enum.map_join(fn k ->
        case SearchParams.get(form, k) do
          nil -> ""
          v -> ~s(<input type="hidden" name="#{k}" value="#{esc(v)}">)
        end
      end)

    hidden = fields <> if(csrf, do: ~s(<input type="hidden" name="csrf" value="#{esc(csrf.())}">), else: "")

    name = esc(client["name"])
    # The app names itself, so the page also shows where the answer goes, which it cannot fake.
    sends_to =
      ~s(<p class="note">#{Messages.html(lang, "oauth.sendsTo", %{"host" => "<strong>#{esc(destination(redirect))}</strong>"})}</p>)

    case mode do
      {:cms, host, counting} -> cms_consent(rl, base, lang, name, hidden, sends_to, host, counting)
      {:account, personal} -> account_consent(base, lang, name, hidden, sends_to, personal)
      true -> manage_consent(rl, base, lang, name, hidden, sends_to, form)
      false -> read_consent(rl, base, lang, name, hidden, sends_to)
    end
  end

  defp cms_consent(rl, base, lang, name, hidden, sends_to, host, counting) do
    h = &Messages.html(lang, &1, &2)

    if counting == [] and not rl.managed_sites do
      page(
        lang,
        h.("oauth.addSiteTitle", %{}),
        "<p>#{h.("oauth.addSite", %{"host" => "<strong>#{esc(host)}</strong>", "app" => name})}</p>",
        400
      )
    else
      choices =
        Enum.map_join(counting, fn s -> ~s(<option value="#{esc(s["id"])}">#{esc(s["name"])}</option>) end) <>
          if(rl.managed_sites and counting == [],
            do: ~s(<option value="new">#{h.("oauth.newSite", %{"host" => esc(host)})}</option>),
            else: ""
          )

      page(
        lang,
        h.("oauth.connectTitle", %{"app" => name}),
        """
        <p>#{h.("oauth.cmsIntro", %{"app" => "<strong>#{name}</strong>", "host" => "<strong>#{esc(host)}</strong>"})}</p>
        <p>#{h.("oauth.cmsDetail", %{})}</p>
        #{sends_to}
        <form method="post" action="#{esc(base)}/oauth/authorize">#{hidden}
        <label>#{h.("app.site", %{})}<select name="site">#{choices}</select></label>
        <p class="note">#{h.("oauth.cmsNote", %{"app" => name})}</p>
        <div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">#{h.("oauth.deny", %{})}</button><button type="submit" name="decision" value="allow">#{h.("oauth.allow", %{})}</button></div></form>\
        """
      )
    end
  end

  # The person's own sign-in has no site to pick: it reaches the sites their account does. Where there are no
  # accounts (`personal` false) it acts as the owner, and says so.
  defp account_consent(base, lang, name, hidden, sends_to, personal) do
    h = &Messages.html(lang, &1, &2)

    page(
      lang,
      h.("oauth.connectTitle", %{"app" => name}),
      """
      <p>#{h.(if(personal, do: "oauth.accountIntro", else: "oauth.ownerIntro"), %{"app" => "<strong>#{name}</strong>"})}</p>
      <p>#{h.(if(personal, do: "oauth.accountDetail", else: "oauth.ownerDetail"), %{})}</p>
      #{sends_to}
      <form method="post" action="#{esc(base)}/oauth/authorize">#{hidden}
      <p class="note">#{h.("oauth.accountNote", %{"app" => name})}</p>
      <div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">#{h.("oauth.deny", %{})}</button><button type="submit" name="decision" value="allow">#{h.("oauth.allow", %{})}</button></div></form>\
      """
    )
  end

  defp manage_consent(rl, base, lang, name, hidden, sends_to, form) do
    h = &Messages.html(lang, &1, &2)
    # Changing settings is for one site at a time, so there is no "every site" here.
    sites = Enum.filter(Runlight.sites(rl), &(Runlight.remote(rl, &1["id"]) == nil))
    wanted = SearchParams.get(form, "site") || ""

    choices =
      Enum.map_join(sites, fn s ->
        ~s(<option value="#{esc(s["id"])}"#{if s["id"] == wanted, do: " selected", else: ""}>#{esc(s["name"])}</option>)
      end)

    page(
      lang,
      h.("oauth.connectTitle", %{"app" => name}),
      """
      <p>#{h.("oauth.manageIntro", %{"app" => "<strong>#{name}</strong>"})}</p>
      <p>#{h.("oauth.manageDetail", %{})}</p>
      #{sends_to}
      <form method="post" action="#{esc(base)}/oauth/authorize">#{hidden}
      <label>#{h.("app.site", %{})}<select name="site">#{choices}</select></label>
      <p class="note">#{h.("oauth.manageNote", %{"app" => name})}</p>
      <div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">#{h.("oauth.deny", %{})}</button><button type="submit" name="decision" value="allow">#{h.("oauth.allow", %{})}</button></div></form>\
      """
    )
  end

  defp read_consent(rl, base, lang, name, hidden, sends_to) do
    h = &Messages.html(lang, &1, &2)
    sites = Runlight.sites(rl)

    options =
      Enum.map_join(sites, fn s ->
        ~s(<option value="#{esc(s["id"])}">#{h.("oauth.siteOnly", %{"site" => esc(s["name"])})}</option>)
      end)

    page(
      lang,
      h.("oauth.connectTitle", %{"app" => name}),
      """
      <p>#{h.("oauth.readIntro", %{"app" => "<strong>#{name}</strong>"})}</p>
      #{sends_to}
      <form method="post" action="#{esc(base)}/oauth/authorize">#{hidden}
      <label>#{h.("oauth.readSites", %{})}<select name="site"><option value="">#{h.("tokens.allSites", %{})}</option>#{if length(sites) > 1, do: options, else: ""}</select></label>
      <p class="note">#{h.("oauth.readNote", %{})}</p>
      <div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">#{h.("oauth.deny", %{})}</button><button type="submit" name="decision" value="allow">#{h.("oauth.allow", %{})}</button></div></form>\
      """
    )
  end

  defp token(ctx, request) do
    _rl = ctx.rl
    type = (Request.header(request, "content-type") || "") |> String.split(";") |> hd() |> JS.trim()

    form =
      if type == "application/json" do
        case Request.json(request) do
          {:ok, %Object{} = body} -> Enum.map(Object.to_list(body), fn {k, v} -> {k, JS.string(v)} end)
          _ -> []
        end
      else
        SearchParams.parse(Request.text(request))
      end

    get = fn name -> SearchParams.get(form, name) end

    if get.("grant_type") != "authorization_code",
      do: oauth_error("unsupported_grant_type", "Only authorization_code is supported"),
      else: exchange(ctx, request, get)
  end

  defp exchange(ctx, _request, get) do
    rl = ctx.rl
    key = "oauth-code:#{Hash.sha256(get.("code") || "")}"
    # A code works once: it is gone before anything else is checked, and of two swaps at once only one gets it.
    stored = Store.take_setting(rl.store, key)
    grant = stored && JS.parse!(stored)

    cond do
      grant == nil or grant["expires"] < Runlight.now(rl) ->
        oauth_error("invalid_grant", "The code has expired or was already used")

      grant["client"] != get.("client_id") or grant["redirect"] != get.("redirect_uri") ->
        oauth_error("invalid_grant", "The code was issued to another app")

      s256(get.("code_verifier") || "") != grant["challenge"] ->
        oauth_error("invalid_grant", "The code verifier does not match")

      true ->
        # The first row an app gets here: it has connected, so a request it gets wrong may go back to it.
        found = client_for(rl, grant["client"])
        client = (found && found.client) || Object.new()

        if found && not JS.truthy?(found.client["usedAt"]) do
          if String.starts_with?(found.used_key, "oauth-client:"),
            do:
              Store.set_setting(
                rl.store,
                found.used_key,
                JS.stringify(Object.put(found.client, "usedAt", Runlight.now(rl)))
              ),
            else: Store.set_setting(rl.store, found.used_key, JS.string(Runlight.now(rl)))
        end

        secret = "rl_" <> Hash.random_id(20)
        scope = if grant["scope"] in ["cms", "manage", "account"], do: grant["scope"], else: "read"
        issue(ctx, grant, client, secret, scope)
    end
  end

  # The token for a code that checked out.
  defp issue(ctx, grant, client, secret, scope) do
    rl = ctx.rl

    # Where there are accounts, an app's sign-in is a person's, so one allowed by nobody in particular cannot be made.
    if scope == "account" and ctx.account_of != nil and not JS.truthy?(grant["by"]) do
      oauth_error("invalid_grant", "Sign in to Runlight to allow this app")
    else
      row =
        JS.obj(
          id: Hash.random_id(),
          name: JS.slice("#{client["name"] || "An app"} (OAuth)", 0, 100),
          site: grant["site"],
          # A CMS plugin's token is the site's dashboard key, which only opens its read-only dashboard there.
          scope: if(scope == "cms", do: "embed", else: scope),
          hash: Hash.sha256(secret),
          hint: JS.slice(secret, -4),
          createdAt: Runlight.now(rl),
          lastUsedAt: nil
        )

      Store.insert_token(rl.store, row)

      # Someone removed, or no longer an owner, between allowing the app and its swapping the code gets nothing.
      if (JS.truthy?(grant["by"]) and ctx.token_made) && not ctx.token_made.(row, grant["by"]) do
        Store.delete_token(rl.store, row["id"])
        oauth_error("invalid_grant", "Whoever allowed this app can no longer connect it")
      else
        # A hub's own address, from where it asked to be sent back, so the picker only ever sends choices there.
        if scope == "manage",
          do: Store.set_setting(rl.store, "token-origin:#{row["id"]}", Url.origin(Url.new(grant["redirect"])))

        out = JS.obj(access_token: secret, token_type: "Bearer", scope: scope)

        cond do
          # A CMS plugin gets the site's agents key too, so connecting fills in every key its settings ask for.
          scope == "cms" ->
            json(Object.put(Object.put(out, "site", grant["site"]), "agents_key", agents_key(rl, grant["site"])))

          # site is not part of OAuth, but a hub needs to know which site it was given.
          JS.truthy?(grant["site"]) ->
            json(Object.put(out, "site", grant["site"]))

          true ->
            json(out)
        end
      end
    end
  end

  # Registers a client by signing its name and addresses into its id, so nothing is stored until an owner allows it.
  defp register(rl, name, redirects) do
    now = Runlight.now(rl)

    # Apps stored before ids were signed, which never connected, and codes nobody exchanged are cleared away.
    for %{key: key, value: value} <- Store.settings_starting_with(rl.store, "oauth-client:") do
      client = JS.parse!(value)

      if not JS.truthy?(client["usedAt"]) and now - client["createdAt"] >= @unused_client_ms,
        do: Store.set_setting(rl.store, key, nil)
    end

    for %{key: key, value: value} <- Store.settings_starting_with(rl.store, "oauth-code:") do
      if JS.number(JS.nullish(JS.parse!(value)["expires"], 0)) < now, do: Store.set_setting(rl.store, key, nil)
    end

    name = JS.or_else(name |> JS.trim() |> JS.slice(0, 80), "An app")
    payload = base64url(JS.stringify(JS.obj(n: name, r: redirects, t: now)))
    id = "#{payload}.#{Hash.hmac(client_key(rl), payload)}"

    if JS.len16(id) > @max_client_id do
      oauth_error("invalid_client_metadata", "Register fewer or shorter redirect addresses")
    else
      json(
        JS.obj(
          client_id: id,
          client_name: name,
          redirect_uris: redirects,
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code"],
          response_types: ["code"]
        ),
        201
      )
    end
  end

  defp page(lang, title, body, status \\ 200) do
    Response.new(
      ~s(<!doctype html><html lang="#{lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>#{title} | Runlight</title>\n) <>
        ~s|<style>#{@oauth_css}</style></head><body><main><div class="brand">#{Pages.mark()}<span>Runlight</span></div><h1>#{title}</h1>#{body}</main></body></html>|,
      status,
      [
        {"content-type", "text/html; charset=utf-8"},
        {"cache-control", "no-store"},
        # No form-action rule: browsers apply it to the redirect back to the app after Allow.
        {"content-security-policy",
         "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'"},
        {"x-frame-options", "DENY"},
        # same-origin, not no-referrer: under no-referrer a form post carries Origin: null, which the consent check
        # refuses.
        {"referrer-policy", "same-origin"}
      ]
    )
  end
end
