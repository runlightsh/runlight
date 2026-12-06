# frozen_string_literal: true

require "openssl"

module Runlight
  # OAuth for the MCP server, so apps that connect only through OAuth (the
  # Claude and ChatGPT web connectors) can reach it. Runlight is both the
  # resource and the authorization server:
  #
  # - /.well-known/oauth-protected-resource names the MCP endpoint and this server.
  # - /.well-known/oauth-authorization-server lists the endpoints below.
  # - POST /oauth/register lets a client register itself (public clients, no secret).
  # - /oauth/authorize asks the signed-in owner to allow the client, every site or one.
  # - POST /oauth/token swaps the one-time code, checked with PKCE, for a token.
  #
  # The token is an ordinary API token, so it appears in Settings, API and AI,
  # beside the others, and deleting it there disconnects the app. It reads
  # stats, or with the "manage" scope (asked for by a Runlight hub) it also
  # changes one site's settings. With the "account" scope (asked for by the
  # Runlight apps for iPhone and Mac, as Sign in with Runlight) it acts as the
  # account that allowed it: whatever that person can read and change. With the
  # "cms" scope (asked for by the WordPress, Drupal, and Craft plugins) it is the site's dashboard key, which
  # only opens its read-only dashboard in the CMS, and the answer also carries
  # the site's agents key, so connecting fills in the plugin's settings.
  #
  # The context the routes pass is a Hash: "runlight", "base", "isOwner" (callable(request) giving a bool), and
  # optionally "signIn" (String), "isReader" (callable(request) giving a bool), "personal" (whether Runlight's own
  # accounts are on, so an app's sign-in acts as the person who allowed it rather than as the owner), "accountOf"
  # (callable(request) giving an account id or nil), "tokenMade" (callable(token, by) giving a bool), and "csrf" (callable giving the
  # token the consent form sends back in its csrf field).
  module OAuth
    CODE_MS = 5 * 60_000
    # An app stored before client ids were signed, which never finished connecting within a day, is removed.
    UNUSED_CLIENT_MS = 86_400_000
    # Registrations one address may make a minute.
    REGISTRATIONS_PER_MINUTE = 10
    # The longest client id, which carries the app's name and redirect addresses.
    MAX_CLIENT_ID = 2048
    SCOPES = %w[read manage cms account].freeze
    # The scope the MCP endpoint offers. An MCP client asks for every scope it is offered, so it is offered
    # only read: manage and cms are for a hub and the CMS plugins, which ask for them by name.
    MCP_SCOPE = "read"
    # The most an OAuth request's body may be: a registration, a consent form, or a code swap is far smaller.
    MAX_BODY_BYTES = 64 * 1024

    # Each install's per-address count of registrations, kept in this process as TypeScript keeps it and as the
    # tracker's rate limit is: under a key made at start, dropped whole at the end of each minute, and never
    # written anywhere.
    REGISTRATIONS = WeakKeys.new
    REGISTRATIONS_LOCK = Mutex.new

    CORS = {
      "access-control-allow-origin" => "*",
      "access-control-allow-headers" => "authorization, content-type, mcp-protocol-version",
      "access-control-allow-methods" => "GET, POST, OPTIONS",
    }.freeze

    # The consent page's look, which the sign-in pages share: the Runlight mark over a card that fits any screen. On a
    # phone, where an app opens it in a sheet, the buttons stack full width with Allow on top, and fields keep to 16px
    # text so the browser does not zoom in on them.
    OAUTH_CSS = ":root{color-scheme:light dark;--page:#f4f4f5;--card:#fff;--ink:#111827;--muted:#4b5563;--line:#e5e7eb;--field:#fff}" \
                "@media (prefers-color-scheme:dark){:root{--page:#09090b;--card:#141417;--ink:#fafafa;--muted:#a1a1aa;--line:#27272a;--field:#0c0c0e}}" \
                "*{box-sizing:border-box}" \
                'body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--page);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%}' \
                "main{width:min(440px,100%);padding:28px;border:1px solid var(--line);border-radius:16px;background:var(--card)}" \
                ".brand{display:flex;align-items:center;gap:9px;margin:0 0 22px;font-weight:700;font-size:16px}.mark{width:27px;height:27px;flex:none}" \
                "h1{margin:0 0 12px;font-size:21px;line-height:1.3}p{margin:0 0 16px;color:var(--muted)}p strong{color:var(--ink)}a{color:inherit}" \
                "label{display:block;margin:0 0 16px;font-size:13px;font-weight:600}" \
                'select{display:block;width:100%;height:42px;margin-top:6px;padding:0 36px 0 12px;border:1px solid var(--line);border-radius:8px;background:var(--field) url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 16 16%27%3E%3Cpath d=%27M4 6l4 4 4-4%27 fill=%27none%27 stroke=%27%238a8a93%27 stroke-width=%271.6%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E") right 12px center/14px no-repeat;color:var(--ink);font:inherit;font-weight:400;appearance:none;cursor:pointer}' \
                ".note{font-size:13px}.buttons{display:flex;justify-content:flex-end;gap:8px;margin-top:22px}" \
                "button{height:42px;padding:0 20px;border:0;border-radius:8px;background:var(--ink);color:var(--card);font:inherit;font-weight:600;cursor:pointer}" \
                "button.ghost{background:none;color:var(--ink);border:1px solid var(--line)}" \
                "@media (max-width:480px){body{place-items:start center;padding:16px 12px}main{padding:22px}.buttons{flex-direction:column-reverse}.buttons button{width:100%;height:46px}}" \
                "@media (pointer:coarse){select,input{font-size:16px}}"

    ESCAPES = { "&" => "&amp;", "<" => "&lt;", ">" => "&gt;", '"' => "&quot;", "'" => "&#39;" }.freeze
    private_constant :REGISTRATIONS, :REGISTRATIONS_LOCK, :CORS, :ESCAPES, :SCOPES, :MAX_BODY_BYTES, :OAUTH_CSS

    module_function

    # base64url of SHA-256, as PKCE's S256 method compares.
    def s256(verifier)
      base64url(OpenSSL::Digest::SHA256.digest(verifier))
    end

    # The key a CMS plugin reports AI agents reading a site's pages with: made on first ask, or a new one that
    # replaces it. It is kept sealed with the server's secret, as the mail service's keys are, so a copied
    # database alone cannot report for the site; one kept before as plain text is sealed the next time it is read.
    def agents_key(runlight, site, replace = false)
      name = "observe-key:#{site}"
      unless replace
        made = Mail::Secret.seal("rlo_#{Hashing.random_id(20)}", runlight.secret)
        stored = runlight.store.setting_or_add(name) { made }
        key = open_agents_key(runlight, stored)
        runlight.store.set_setting(name, Mail::Secret.seal(key, runlight.secret)) if key && stored.start_with?("rlo_")
        # One sealed under a secret the server no longer has cannot be shown or checked, so it is replaced.
        return key if key
      end
      key = "rlo_#{Hashing.random_id(20)}"
      runlight.store.set_setting(name, Mail::Secret.seal(key, runlight.secret))
      key
    end

    # A site's agents key as kept in its setting: sealed, or plain text from before keys were sealed. Nil when it cannot be opened.
    def open_agents_key(runlight, stored)
      stored.start_with?("rlo_") ? stored : Mail::Secret.unseal(stored, runlight.secret)
    end

    # The URL that a 401 from the MCP endpoint points clients at, to start OAuth.
    def resource_metadata_url(origin, base)
      "#{origin}#{base}/.well-known/oauth-protected-resource"
    end

    # Answers the OAuth paths, or returns nil for anything else. `path` is
    # relative to the routes' base; the two well-known documents are also answered
    # at the site's root (`/.well-known/...`) for clients that look there.
    #
    # context: {"ip" => the connection's address}, optional.
    def oauth_response(ctx, request, path, url, context = {})
      respond(ctx, request, path, url, context)
    rescue Http::BodyTooLong
      # Capped here, since not every host caps a request body before it reaches the app.
      oauth_error("invalid_request", "Send a smaller body", 413)
    end

    def respond(ctx, request, path, url, context)
      runlight = ctx["runlight"]
      base = ctx["base"].to_s
      issuer = "#{url.origin}#{base}"
      known = path
      if request.method == "OPTIONS" &&
         (known.start_with?("/.well-known/oauth-") || known.start_with?("/.well-known/openid-configuration") || path.start_with?("/oauth/"))
        return Http::Response.new("", status: 204, headers: CORS)
      end

      if known.start_with?("/.well-known/oauth-protected-resource")
        return json({ "resource" => "#{issuer}/mcp", "authorization_servers" => [issuer], "scopes_supported" => [MCP_SCOPE], "bearer_methods_supported" => ["header"] })
      end
      if known.start_with?("/.well-known/oauth-authorization-server") || known.start_with?("/.well-known/openid-configuration")
        return json({
          "issuer" => issuer,
          "authorization_endpoint" => "#{issuer}/oauth/authorize",
          "token_endpoint" => "#{issuer}/oauth/token",
          "registration_endpoint" => "#{issuer}/oauth/register",
          "response_types_supported" => ["code"],
          "grant_types_supported" => ["authorization_code"],
          "code_challenge_methods_supported" => ["S256"],
          "token_endpoint_auth_methods_supported" => ["none"],
          "scopes_supported" => SCOPES,
        })
      end

      if path == "/oauth/register" && request.method == "POST"
        runlight.init
        unless allow_registration(runlight, runlight.client_ip(request, context))
          return oauth_error("invalid_client_metadata", "Too many registrations from this address. Wait a minute and try again.", 429)
        end

        parsed, body = Js.parse_json(Body.request_text(request, MAX_BODY_BYTES))
        body = nil unless parsed
        uris = !body.nil? && Js.object?(body) ? Js.get(body, "redirect_uris") : nil
        redirects = []
        redirects = uris.map { |u| Js.string(u) }.select { |u| allowed_redirect(u) }.first(10) if uris.is_a?(Array)
        if redirects.empty?
          return oauth_error("invalid_redirect_uri", "Register at least one https redirect address, or a native app's own scheme such as com.example.app:/callback")
        end

        name = !body.nil? && Js.object?(body) ? Js.get(body, "client_name") : nil
        return register(runlight, Js.string(name.nil? || name.equal?(UNDEFINED) ? "An app" : name), redirects)
      end

      if path == "/oauth/authorize" && (request.method == "GET" || request.method == "POST")
        runlight.init
        translator = Messages.translator(Messages.accepted_language(request))
        h = translator["html"]
        lang = translator["lang"]
        page = ->(title, body, status = 200) { page_in(lang, title, body, status) }
        # The app's own check of who is asking reads the same request, whose body is kept as text, so it can find
        # the csrf field there each time it is asked.
        form = request.method == "POST" ? Http::SearchParams.new(Body.request_text(request, MAX_BODY_BYTES)) : url.search_params
        client_id = form.get("client_id") || ""
        client = client_for(runlight, client_id)&.fetch("client", nil)
        redirect = form.get("redirect_uri") || ""
        # Without a known client and one of its own addresses there is nowhere safe to send an answer.
        # An address that does not parse, from an app registered before those were refused, is no address of its own.
        if client.nil? || !Array(client["redirects"]).include?(redirect) || Http::Url.parse(redirect).nil?
          return page.call(h.call("oauth.unregisteredTitle"), "<p>#{h.call("oauth.startAgain")}</p>", 400)
        end

        back = lambda do |params|
          to = Http::Url.new(redirect)
          query = to.search_params
          params.each { |k, v| query.set(k, v) }
          state = form.get("state")
          query.set("state", state) if !state.nil? && state != ""
          to.search_params = query
          Http::Response.new("", status: 303, headers: { "location" => to.href, "cache-control" => "no-store" })
        end
        # Anyone can register an app with any address, so until an owner has allowed it once, a request
        # it got wrong ends on a page here rather than sending a visitor who is not signed in on to it.
        refuse = lambda do |params|
          if client.key?("usedAt") && Js.truthy?(client["usedAt"])
            back.call(params)
          else
            page.call(h.call("oauth.unsupportedTitle"),
                      "<p>#{h.call("oauth.unsupported", { "app" => esc(client["name"].to_s), "error" => esc(params["error_description"] || params["error"]) })}</p>", 400)
          end
        end
        return refuse.call({ "error" => "unsupported_response_type" }) if form.get("response_type") != "code"

        challenge = form.get("code_challenge") || ""
        if form.get("code_challenge_method") != "S256" || !challenge.match?(/\A[A-Za-z0-9_-]{43,128}\z/)
          return refuse.call({ "error" => "invalid_request", "error_description" => "PKCE with S256 is required" })
        end

        # A hub asks for manage and a CMS plugin for cms, each on its own. An app asking for more than one
        # is a generic client asking for everything it was offered, and gets read, the least of them.
        scopes = (form.get("scope") || "").split(/[#{Js::SPACE}]+/o).select { |s| SCOPES.include?(s) }.uniq
        cms = scopes == ["cms"]
        manage = scopes == ["manage"]
        # An app signing in as the person, such as Runlight for iPhone, which can do what they can.
        account = scopes == ["account"]
        name = client["name"].to_s
        # A CMS plugin is for the site it runs on: one of the sites counting its admin's domain, or a new one for it.
        host = site_host(redirect)
        # As the tracker counts: a site that lists the domain, or the only site here when it lists none, which counts any.
        local = runlight.sites.select { |s| runlight.remote(s["id"]).nil? }
        counting = local.length == 1 && local[0]["hostnames"].empty? ? local : local.select { |s| s["hostnames"].include?(host) }

        # Signing an app in as the person suits anyone signed in, a viewer too, since it can only do what they can. Where
        # there are no accounts it acts as the owner instead, so there only the owner may allow it.
        allowed = ctx["isOwner"].call(request) || (account && ctx["personal"] && ctx["isReader"] ? ctx["isReader"].call(request) : false)
        unless allowed
          # Someone signed in who may only read would be sent to sign in again and again.
          if ctx["isReader"]&.call(request)
            site_only = ctx["isSiteOnly"] ? ctx["isSiteOnly"].call(request) : false
            return page.call(h.call("oauth.viewerTitle"), "<p>#{h.call(site_only ? "oauth.siteAccount" : "oauth.viewer", { "app" => esc(name) })}</p>", 403)
          end

          # The site stays, since on the way in it only says which one to offer first.
          kept = Http::SearchParams.new
          form.each { |k, v| kept.append(k, v) if k != "decision" }
          here = "#{url.pathname}?#{kept}"
          unless ctx["signIn"].nil?
            return Http::Response.new("", status: 303, headers: { "location" => "#{ctx["signIn"]}?next=#{Js.encode_uri_component(here)}", "cache-control" => "no-store" })
          end

          home = base == "" ? "/" : base
          return page.call(h.call("oauth.signInTitle"),
                           "<p>#{h.call("oauth.signIn", { "link" => "<a href=\"#{esc(home)}\">#{esc("#{url.host}#{home}")}</a>", "app" => esc(name) })}</p>", 401)
        end

        if request.method == "GET"
          hidden = +""
          %w[response_type client_id redirect_uri code_challenge code_challenge_method state scope resource].each do |k|
            hidden << "<input type=\"hidden\" name=\"#{k}\" value=\"#{esc(form.get(k))}\">" unless form.get(k).nil?
          end
          hidden << "<input type=\"hidden\" name=\"csrf\" value=\"#{esc(ctx["csrf"].call.to_s)}\">" if ctx["csrf"]
          # The app names itself, so the page also shows where the answer goes, which it cannot fake.
          sends_to = "<p class=\"note\">#{h.call("oauth.sendsTo", { "host" => "<strong>#{esc(destination(redirect))}</strong>" })}</p>"
          buttons = "<div class=\"buttons\"><button type=\"submit\" name=\"decision\" value=\"deny\" class=\"ghost\">#{h.call("oauth.deny")}</button>" \
                    "<button type=\"submit\" name=\"decision\" value=\"allow\">#{h.call("oauth.allow")}</button></div></form>"
          if cms
            if counting.empty? && !runlight.managed_sites
              return page.call(h.call("oauth.addSiteTitle"),
                               "<p>#{h.call("oauth.addSite", { "host" => "<strong>#{esc(host)}</strong>", "app" => esc(name) })}</p>", 400)
            end

            choices = +""
            counting.each { |s| choices << "<option value=\"#{esc(s["id"])}\">#{esc(s["name"])}</option>" }
            choices << "<option value=\"new\">#{h.call("oauth.newSite", { "host" => esc(host) })}</option>" if runlight.managed_sites && counting.empty?
            return page.call(
              h.call("oauth.connectTitle", { "app" => esc(name) }),
              "<p>#{h.call("oauth.cmsIntro", { "app" => "<strong>#{esc(name)}</strong>", "host" => "<strong>#{esc(host)}</strong>" })}</p>\n" \
              "<p>#{h.call("oauth.cmsDetail")}</p>\n" \
              "#{sends_to}\n" \
              "<form method=\"post\" action=\"#{esc(base)}/oauth/authorize\">#{hidden}\n" \
              "<label>#{h.call("app.site")}<select name=\"site\">#{choices}</select></label>\n" \
              "<p class=\"note\">#{h.call("oauth.cmsNote", { "app" => esc(name) })}</p>\n" \
              "#{buttons}",
            )
          end
          if account
            return page.call(
              h.call("oauth.connectTitle", { "app" => esc(name) }),
              "<p>#{h.call(ctx["personal"] ? "oauth.accountIntro" : "oauth.ownerIntro", { "app" => "<strong>#{esc(name)}</strong>" })}</p>\n" \
              "<p>#{h.call(ctx["personal"] ? "oauth.accountDetail" : "oauth.ownerDetail")}</p>\n" \
              "#{sends_to}\n" \
              "<form method=\"post\" action=\"#{esc(base)}/oauth/authorize\">#{hidden}\n" \
              "<p class=\"note\">#{h.call("oauth.accountNote", { "app" => esc(name) })}</p>\n" \
              "#{buttons}",
            )
          end
          sites = runlight.sites
          if manage
            # Changing settings is for one site at a time, so there is no "every site" here.
            wanted = form.get("site") || ""
            choices = +""
            sites.each do |s|
              next unless runlight.remote(s["id"]).nil?

              choices << "<option value=\"#{esc(s["id"])}\"#{s["id"] == wanted ? " selected" : ""}>#{esc(s["name"])}</option>"
            end
            return page.call(
              h.call("oauth.connectTitle", { "app" => esc(name) }),
              "<p>#{h.call("oauth.manageIntro", { "app" => "<strong>#{esc(name)}</strong>" })}</p>\n" \
              "<p>#{h.call("oauth.manageDetail")}</p>\n" \
              "#{sends_to}\n" \
              "<form method=\"post\" action=\"#{esc(base)}/oauth/authorize\">#{hidden}\n" \
              "<label>#{h.call("app.site")}<select name=\"site\">#{choices}</select></label>\n" \
              "<p class=\"note\">#{h.call("oauth.manageNote", { "app" => esc(name) })}</p>\n" \
              "#{buttons}",
            )
          end
          options = +""
          sites.each { |s| options << "<option value=\"#{esc(s["id"])}\">#{h.call("oauth.siteOnly", { "site" => esc(s["name"]) })}</option>" }
          return page.call(
            h.call("oauth.connectTitle", { "app" => esc(name) }),
            "<p>#{h.call("oauth.readIntro", { "app" => "<strong>#{esc(name)}</strong>" })}</p>\n" \
            "#{sends_to}\n" \
            "<form method=\"post\" action=\"#{esc(base)}/oauth/authorize\">#{hidden}\n" \
            "<label>#{h.call("oauth.readSites")}<select name=\"site\"><option value=\"\">#{h.call("tokens.allSites")}</option>#{sites.length > 1 ? options : ""}</select></label>\n" \
            "<p class=\"note\">#{h.call("oauth.readNote")}</p>\n" \
            "#{buttons}",
          )
        end
        # The consent form posts here from this page only; a form from another site is refused.
        origin = request.headers.get("origin")
        return page.call(h.call("oauth.anotherSiteTitle"), "<p>#{h.call("oauth.startAgain")}</p>", 403) if !origin.nil? && origin != "" && origin != url.origin
        return back.call({ "error" => "access_denied" }) if form.get("decision") != "allow"

        site = form.get("site") || ""
        if cms
          if site == "new"
            begin
              site = if !counting.empty? then counting[0]["id"]
                     elsif runlight.managed_sites then runlight.add_site({ "hostnames" => [host] })["id"]
                     else ""
                     end
            rescue RangeError => e
              # Such as an address, which a site cannot count by: there is no new site to make.
              return back.call({ "error" => "invalid_request", "error_description" => e.message })
            end
          elsif counting.none? { |s| s["id"] == site }
            site = ""
          end
          return back.call({ "error" => "invalid_request", "error_description" => "Pick a site that counts #{host}" }) if site == ""
        end
        return back.call({ "error" => "invalid_request", "error_description" => "Unknown site" }) if site != "" && runlight.site(site).nil?
        if manage && (site == "" || !runlight.remote(site).nil?)
          return back.call({ "error" => "invalid_request", "error_description" => "Pick the site to manage" })
        end
        # The person's own sign-in reaches the sites their account does, so it names none.
        site = "" if account

        code = Hashing.random_id(32)
        by = ctx["accountOf"]&.call(request)
        grant = { "client" => client_id, "redirect" => redirect, "challenge" => challenge, "site" => site, "scope" => cms ? "cms" : manage ? "manage" : account ? "account" : "read",
                  "expires" => runlight.now + CODE_MS }
        grant["by"] = by if !by.nil? && by != ""
        runlight.store.set_setting("oauth-code:#{Hashing.sha256(code)}", Json.encode(grant))
        return back.call({ "code" => code })
      end

      if path == "/oauth/token" && request.method == "POST"
        runlight.init
        type = (request.headers.get("content-type") || "").split(";", -1)[0].to_s.strip
        text = Body.request_text(request, MAX_BODY_BYTES)
        form = type == "application/json" ? json_form(text) : Http::SearchParams.new(text)
        return oauth_error("unsupported_grant_type", "Only authorization_code is supported") if form.get("grant_type") != "authorization_code"

        key = "oauth-code:#{Hashing.sha256(form.get("code") || "")}"
        # A code works once: it is gone before anything else is checked, and of two swaps at once only one gets it.
        stored = runlight.store.take_setting(key)
        grant = !stored.nil? && stored != "" ? Json.decode(stored) : nil
        return oauth_error("invalid_grant", "The code has expired or was already used") if grant.nil? || grant["expires"] < runlight.now
        if grant["client"] != form.get("client_id") || grant["redirect"] != form.get("redirect_uri")
          return oauth_error("invalid_grant", "The code was issued to another app")
        end
        return oauth_error("invalid_grant", "The code verifier does not match") if s256(form.get("code_verifier") || "") != grant["challenge"]

        # The first row an app gets here: it has connected, so a request it gets wrong may go back to it.
        found = client_for(runlight, grant["client"].to_s)
        client = found.nil? ? {} : found["client"]
        if !found.nil? && !Js.truthy?(found["client"]["usedAt"])
          stored_client = found["usedKey"].start_with?("oauth-client:")
          used = found["client"].merge("usedAt" => runlight.now)
          runlight.store.set_setting(found["usedKey"], stored_client ? Json.encode(used) : runlight.now.to_s)
        end
        secret = "rl_#{Hashing.random_id(20)}"
        scope = if grant["scope"] == "cms" then "cms"
                elsif grant["scope"] == "manage" then "manage"
                elsif grant["scope"] == "account" then "account"
                else "read"
                end
        # Where there are accounts, an app's sign-in is a person's, so one allowed by nobody in particular cannot be made.
        if scope == "account" && ctx["accountOf"] && (grant["by"].nil? || grant["by"] == "")
          return oauth_error("invalid_grant", "Sign in to Runlight to allow this app")
        end
        # A CMS plugin's token is the site's dashboard key, which only opens its read-only dashboard there.
        row = {
          "id" => Hashing.random_id,
          "name" => Js.slice("#{Js.string(client["name"].nil? ? "An app" : client["name"])} (OAuth)", 0, 100),
          "site" => grant["site"].to_s,
          "scope" => scope == "cms" ? "embed" : scope,
          "hash" => Hashing.sha256(secret),
          "hint" => secret[-4..],
          "createdAt" => runlight.now,
          "lastUsedAt" => nil,
        }
        runlight.store.insert_token(row)
        # Someone removed, or no longer an owner, between allowing the app and its swapping the code gets nothing.
        if !grant["by"].nil? && grant["by"] != "" && ctx["tokenMade"] && !ctx["tokenMade"].call(row, grant["by"].to_s)
          runlight.store.delete_token(row["id"])
          return oauth_error("invalid_grant", "Whoever allowed this app can no longer connect it")
        end
        # A hub's own address, from where it asked to be sent back, so the picker only ever sends choices there.
        runlight.store.set_setting("token-origin:#{row["id"]}", Http::Url.new(grant["redirect"].to_s).origin) if scope == "manage"
        # A CMS plugin gets the site's agents key too, so connecting fills in every key its settings ask for.
        if scope == "cms"
          return json({ "access_token" => secret, "token_type" => "Bearer", "scope" => scope, "site" => grant["site"],
                        "agents_key" => agents_key(runlight, grant["site"].to_s) })
        end
        # site is not part of OAuth, but a hub needs to know which site it was given.
        answer = { "access_token" => secret, "token_type" => "Bearer", "scope" => scope }
        answer["site"] = grant["site"] if grant["site"] != ""
        return json(answer)
      end

      nil
    end

    def base64url(text)
      [text].pack("m0").tr("+/", "-_").delete("=")
    end

    def from_base64url(text)
      text.tr("-_", "+/").unpack1("m")
    end

    # The key client ids are signed with, made on first use and kept in the database for every process.
    def client_key(runlight)
      # Written only if no other request wrote one first, so every process signs with the same key.
      runlight.store.setting_or_add("oauth-key") { Hashing.random_id(32) }
    end

    # The app a client id names, and where to note that it connected: {"client" => ..., "usedKey" => ...}, or nil.
    # A new id carries the app's name and addresses, signed, so registering stores nothing and a flood of
    # registrations fills nothing. Ids from before that were stored.
    def client_for(runlight, id)
      if id.match?(/\A[a-f0-9]{32}\z/)
        stored = runlight.store.setting("oauth-client:#{id}")
        return !stored.nil? && stored != "" ? { "client" => Json.decode(stored), "usedKey" => "oauth-client:#{id}" } : nil
      end
      parts = id.match(/\A([A-Za-z0-9_-]{1,2000})\.([a-f0-9]{64})\z/)
      return nil if parts.nil? || id.bytesize > MAX_CLIENT_ID
      return nil unless constant_time_equal(parts[2], Hashing.hmac(client_key(runlight), parts[1]))

      meta = Json.decode(Js.scrub(from_base64url(parts[1])))
      used_key = "oauth-used:#{Hashing.sha256(id)}"
      used = runlight.store.setting(used_key)
      client = { "name" => meta["n"], "redirects" => meta["r"], "createdAt" => meta["t"] }
      client["usedAt"] = Js.number(used) if !used.nil? && used != ""
      { "client" => client, "usedKey" => used_key }
    end

    # A redirect address's host as a site's domains are kept: lowercase, with no port and no www.
    def site_host(redirect)
      Http::Url.new(redirect).hostname.downcase.sub(/\.+\z/, "").sub(/\Awww\./, "")
    end

    def constant_time_equal(a, b)
      a.bytesize == b.bytesize && OpenSSL.fixed_length_secure_compare(a, b)
    end

    def esc(value)
      value.to_s.gsub(/[&<>"']/, ESCAPES)
    end

    def json(body, status = 200)
      Http::Response.new(Json.encode(body), status: status, headers: { "content-type" => "application/json; charset=utf-8", "cache-control" => "no-store", "x-content-type-options" => "nosniff" }.merge(CORS))
    end

    def oauth_error(error, description, status = 400)
      json({ "error" => error, "error_description" => description }, status)
    end

    # Where an app may be sent back to: an https address, one on this computer, or a native app's own address as
    # RFC 8252 describes, a scheme named for a domain it owns such as sh.runlight.mac:/oauth. Another app could claim
    # the same scheme on a phone, so the code is only good with the PKCE verifier the real app kept. And one that
    # parses as an address at all.
    def allowed_redirect(value)
      (value.match?(%r{\Ahttps://[^/]+}) || value.match?(%r{\Ahttp://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?/}) ||
        value.match?(%r{\A[a-z][a-z0-9-]*(\.[a-z0-9-]+)+:/[^/]})) && !Http::Url.parse(value).nil?
    end

    # What the consent page names as where the answer goes: the site's host, or a native app's scheme.
    def destination(redirect)
      to = Http::Url.new(redirect)
      %w[https: http:].include?(to.protocol) ? to.host : to.protocol.chomp(":")
    end

    # `new URLSearchParams(Object.entries(await request.json() ?? {}))`, each value as String() writes it.
    def json_form(text)
      parsed, body = Js.parse_json(text)
      form = Http::SearchParams.new
      return form if !parsed || body.nil?

      case body
      when Hash then body.each { |k, v| form.append(k.to_s, Js.string(v)) }
      when Array then body.each_with_index { |v, i| form.append(i.to_s, Js.string(v)) }
      when String then body.each_char.with_index { |c, i| form.append(i.to_s, c) }
      end
      form
    end

    # Counts a registration from an address and says whether it is under the limit for this minute. The count
    # is kept in this process, keyed by a hash of the address, so no address is ever kept or written down.
    def allow_registration(runlight, ip)
      limit = REGISTRATIONS_LOCK.synchronize do
        REGISTRATIONS[runlight] ||= RateLimit.new(REGISTRATIONS_PER_MINUTE, -> { runlight.now })
      end
      limit.allow(ip)
    end

    # Registers a client by signing its name and addresses into its id, so
    # nothing is stored until an owner allows it and the app swaps its code.
    def register(runlight, name, redirects)
      now = runlight.now
      # Apps stored before ids were signed, which never connected, and codes nobody exchanged are cleared away.
      runlight.store.settings_starting_with("oauth-client:").each do |entry|
        client = Json.decode(entry["value"])
        runlight.store.set_setting(entry["key"], nil) if !Js.truthy?(client["usedAt"]) && now - client["createdAt"] >= UNUSED_CLIENT_MS
      end
      runlight.store.settings_starting_with("oauth-code:").each do |entry|
        code = Json.try_decode(entry["value"])
        runlight.store.set_setting(entry["key"], nil) if Js.number(code.is_a?(Hash) ? (code["expires"] || 0) : 0) < now
      end
      trimmed = Js.slice(Js.trim(name), 0, 80)
      client_name = trimmed == "" ? "An app" : trimmed
      payload = base64url(Json.encode({ "n" => client_name, "r" => redirects, "t" => now }))
      id = "#{payload}.#{Hashing.hmac(client_key(runlight), payload)}"
      return oauth_error("invalid_client_metadata", "Register fewer or shorter redirect addresses") if id.bytesize > MAX_CLIENT_ID

      json({ "client_id" => id, "client_name" => client_name, "redirect_uris" => redirects, "token_endpoint_auth_method" => "none",
             "grant_types" => ["authorization_code"], "response_types" => ["code"] }, 201)
    end

    # A page in the visitor's language, with a title already written as HTML.
    def page_in(lang, title, body, status = 200)
      Http::Response.new(
        "<!doctype html><html lang=\"#{lang}\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex\"><title>#{title} | Runlight</title>\n" \
        "<style>#{OAUTH_CSS}</style></head><body><main><div class=\"brand\">#{Accounts::Pages::MARK}<span>Runlight</span></div><h1>" \
        "#{title}</h1>#{body}</main></body></html>",
        status: status,
        headers: {
          "content-type" => "text/html; charset=utf-8",
          "cache-control" => "no-store",
          # No form-action rule: browsers apply it to the redirect back to the app after Allow.
          "content-security-policy" => "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'",
          "x-frame-options" => "DENY",
          # same-origin, not no-referrer: under no-referrer a form post carries Origin: null, which the consent check refuses.
          "referrer-policy" => "same-origin",
        },
      )
    end

    private_class_method :respond, :base64url, :from_base64url, :client_key, :client_for, :site_host, :constant_time_equal, :esc, :json, :oauth_error,
                         :allowed_redirect, :destination, :json_form, :allow_registration, :register, :page_in
  end
end
