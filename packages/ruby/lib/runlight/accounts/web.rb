# frozen_string_literal: true

require "ipaddr"

module Runlight
  module Accounts
    # Accounts on the web: sign-in, the code step, invites, first-run setup, and the Account and People APIs, under
    # the base path the routes answer at. The standalone server and an app with routes(accounts: true) share it.
    #
    # Who may create the first account ("firstAccount"): the server's printed one-time code ({"code" => ...}), the
    # app's token ({"token" => ...}), anyone ("open", for development), or nobody yet ("locked").
    class Web
      HTML = {
        "content-type" => "text/html; charset=utf-8",
        "cache-control" => "no-store",
        "content-security-policy" => "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        "x-frame-options" => "DENY",
        "referrer-policy" => "same-origin",
      }.freeze

      DEVICE_COOKIE = "runlight_device"
      # The most a sign-in form or an account change may weigh: a few fields, far smaller than this.
      MAX_BODY_BYTES = 64 * 1024
      # Who made each token, kept beside it as a setting, so removing someone or making them a viewer deletes them.
      MADE_BY = "token-by:"
      # An app sign-in's mark, signed as a session is (Accounts#app_mark), kept beside its token.
      APP_MARK = "token-mark:"
      # The prefix every API token starts with.
      TOKEN_PREFIX = "rl_"
      # When each account was last sent a sign-in link, at most one a minute; a setting, so every process sees it.
      LINK_SENT = "login-link-sent:"
      ESCAPES = { "&" => "&amp;", "<" => "&lt;", ">" => "&gt;", '"' => "&quot;", "'" => "&#39;" }.freeze
      private_constant :HTML, :DEVICE_COOKIE, :MAX_BODY_BYTES, :MADE_BY, :APP_MARK, :TOKEN_PREFIX, :LINK_SENT, :ESCAPES

      attr_reader :accounts

      # options: "runlight" (the Core, or anything with store, mail_settings, send_mail, and client_ip), "secret",
      # "base", "now" (a callable giving milliseconds), "firstAccount", "home" (optional, a callable giving the
      # install's own origin or nil), "forgot", and "setupWhere" (optional, true), which says the setup
      # link with the one-time code is in the file setup.txt, not in a log.
      def initialize(options)
        @rl = options["runlight"]
        @store = @rl.store
        @base = options["base"]
        @now = options["now"]
        @first = options["firstAccount"]
        @home = options["home"]
        @forgot = options["forgot"]
        @setup_where = options["setupWhere"]
        @accounts = Accounts.new(@store, options["secret"])
        @cookie_path = @base == "" ? "/" : @base
        @home_path = "#{@base}/"
        @asks_for_token = @first.is_a?(Hash) && @first.key?("token")
        @existing = false
        # Wrong passwords are counted three times. Per account and address, ten tries;
        # per account from anywhere, fifty, so a caller who invents a new address
        # for every try still cannot guess on and on. Addresses come from
        # forwarding headers a client can write, so they never stand alone. And per
        # address across every account, thirty, so one caller trying made-up emails
        # cannot keep the server hashing; a request with no known address skips that one,
        # since it would hold up everyone at once.
        # Each try counts before the password is checked, and a right one is taken back.
        # The two keyed by an address are counted in this process and never written down (an IPv6 address
        # counts as its /64, which is one caller's to pick from); the one per account is kept in the database,
        # so every process shares it.
        @per_address = Throttle.new(@store, "address", 10, memory: true)
        @per_account = Throttle.new(@store, "account", 50)
        @per_ip = Throttle.new(@store, "ip", 30, memory: true)
        # Six-digit codes: five wrong tries an account, then a lock of fifteen minutes that doubles each time the
        # tries run out again, up to a day, so guessing on and on gets about five tries a day. A browser that
        # signed in to the account before counts on its own, so its owner is never held up by others' guesses.
        # Five tries to confirm the first code. Password re-checks in Account: ten.
        @code_tries = Lockout.new(@store, "code", 5)
        @confirm_tries = Throttle.new(@store, "confirm", 5)
        @rechecks = Throttle.new(@store, "recheck", 10)
        # Each request is looked up once, since its rights are asked about several times.
        @seen = WeakKeys.new
      end

      # A random one-time code, such as the one a server prints to unlock its first account.
      def self.setup_code
        Crypto.base64url(Crypto.random_bytes(9))
      end

      def has_account?
        @existing = @existing || @accounts.count.positive?
      end

      # Only a path on this install, so a sign-in can never send someone elsewhere.
      # Browsers drop tabs and newlines from a URL and read a backslash as a slash,
      # so "/\t/evil.example" would leave; anything with those is refused outright,
      # and what is left must resolve to this origin. A path that resolves to one
      # starting "//", as "/..//evil.example" does, would leave from the Location
      # header, so that goes home too.
      def safe_next(value)
        return @home_path if value.nil? || value == "" || !value.start_with?("/") || value.match?(/[\x00-\x1f\x7f\\]/)

        url = Http::Url.parse(value, "http://runlight.invalid")
        return @home_path if url.nil? || url.origin != "http://runlight.invalid"

        path = "#{url.pathname}#{url.search}#{url.hash}"
        path.start_with?("//") || path.start_with?("/\\") ? @home_path : path
      end

      # The address a caller's tries are counted under. One caller has a whole IPv6 /64 to send from, often
      # more, so every address in it counts as the same; an IPv4 address written inside IPv6 counts as the
      # IPv4 one. Anything that is not an address counts as it came.
      def self.address_key(ip)
        return "" if ip == ""

        address = IPAddr.new(ip.to_s.sub(/%.*\z/m, "").delete_prefix("[").delete_suffix("]"))
        address = address.native if address.ipv6? && address.ipv4_mapped?
        address.ipv6? ? "#{address.mask(64)}/64" : address.to_s
      rescue ArgumentError
        ip.to_s
      end

      def signed_in(request)
        return @seen[request][0] if @seen.key?(request)

        found = who_is_signed_in(request)
        @seen[request] = [found]
        found
      end

      # What a signed-in person may do: everything (owner and admin, true), "member", "read" (viewer), or nothing (false).
      def access(request)
        user = signed_in(request)
        return false if user.nil?

        # A member changes everything but the install-wide controls; a viewer reads every site and changes nothing.
        if user["role"] == "owner" || user["role"] == "admin"
          true
        else
          user["role"] == "member" ? "member" : "read"
        end
      end

      def account_of(request)
        signed_in(request)&.fetch("id", nil)
      end

      # Notes who made a token. A viewer makes no tokens; someone removed or made a viewer since allowing an app
      # gets none for it, and false takes the token back. An app's sign-in is the exception: it acts as the person,
      # so anyone may sign in to an app.
      def token_made(token, by)
        user = @accounts.by_id(by)
        return false if user.nil?

        if token["scope"] == "account"
          @store.set_setting("#{APP_MARK}#{token["id"]}", @accounts.app_mark(user, token["id"]))
        elsif !user["site"].nil? || user["role"].nil? || user["role"] == "viewer"
          return false
        end

        @store.set_setting("#{MADE_BY}#{token["id"]}", by)
        true
      end

      # The ids of the tokens an account made.
      def tokens_of(by)
        @store.settings_starting_with(MADE_BY).select { |row| row["value"] == by }.map { |row| row["key"][MADE_BY.length..] }.to_set
      end

      # Answers an account page or API request at a path under the base, or nil for anything else.
      # context: {"ip" => the connection's address}, optional.
      def handle(request, path, context = {})
        answer(request, path, context)
      rescue Http::BodyTooLong
        too_large
      end

      def confirm_password(request)
        user = signed_in(request)
        return coded("Sign in first", "sign_in", 401) if user.nil?
        input = body(request)
        return coded("Send JSON", "send_json", 415) if input.nil?
        recheck(user, input, "password", ["Your password is not right", "password_wrong"])
      rescue Http::BodyTooLong
        too_large
      end

      private

      # A body past the cap is refused here, since not every host caps a request body before it reaches the app.
      def too_large
        coded("Send a smaller body", "body_too_large", 413)
      end

      def answer(request, path, context)
        if path == "/api/account" || path.start_with?("/api/account/") || path == "/api/people" || path.start_with?("/api/people/") ||
           path.start_with?("/api/invites/")
          return api(request, path)
        end

        page = pages(request, path, context)
        return page unless page.nil?

        # The dashboard itself: straight to sign-in, or to setting up the first account.
        if (path == "/" || path == "") && request.method == "GET" && signed_in(request).nil?
          return @first == "open" || @asks_for_token ? redirect("#{@base}/setup") : setup_locked(Messages.accepted_language(request)) unless has_account?

          search = Http::Url.new(request.url).search
          return redirect("#{@base}/login#{search == "" ? "" : "?next=#{Js.encode_uri_component("#{@home_path}#{search}")}"}")
        end
        nil
      end

      def now
        @now.call
      end

      # The store's tables, settings among them, which the throttles keep their counts in (TypeScript keeps them
      # in memory), so a fresh install's first sign-in or two-factor change finds them there.
      def ready
        @rl.init if @rl.respond_to?(:init)
      end

      def home_origin
        @home&.call
      end

      def read_cookie(request, name)
        (request.headers.get("cookie") || "").split(";", -1).each do |part|
          pieces = Js.trim(part).split("=", -1)
          key = pieces.shift || ""
          return pieces.join("=") if key == name
        end
        ""
      end

      def secure?(request)
        Http::Url.new(request.url).protocol == "https:" || request.headers.get("x-forwarded-proto") == "https"
      end

      # An error the dashboard words in its own language, as the routes send them.
      def coded(error, code, status, params = nil)
        body = { "error" => error, "code" => code }
        body["params"] = params unless params.nil?
        headers = { "content-type" => "application/json; charset=utf-8", "cache-control" => "no-store", "x-content-type-options" => "nosniff" }
        Http::Response.new(Json.encode(body), status: status, headers: headers)
      end

      def esc(text)
        text.to_s.gsub(/[&<>"']/, ESCAPES)
      end

      def html(body, status = 200, extra = {})
        Http::Response.new(body, status: status, headers: HTML.merge(extra))
      end

      def redirect(location, extra = {})
        Http::Response.new("", status: 303, headers: { "location" => location, "cache-control" => "no-store" }.merge(extra))
      end

      def reply(body, status = 200, extra = {})
        Http::Response.new(Json.encode(body), status: status, headers: { "content-type" => "application/json; charset=utf-8", "cache-control" => "no-store" }.merge(extra))
      end

      def person(u)
        { **(u["site"].nil? ? {} : { "site" => u["site"] }), "id" => u["id"], "email" => u["email"], "role" => u["role"], "createdAt" => u["createdAt"], "twoFactor" => u["twoFactor"], "recoveryLeft" => u["recoveryLeft"] }
      end

      def invite_view(i)
        { **(i["site"].nil? ? {} : { "site" => i["site"] }), "id" => i["id"], "email" => i["email"], "role" => i["role"], "invitedBy" => i["invitedBy"], "createdAt" => i["createdAt"], "expiresAt" => i["expiresAt"] }
      end

      # The media type of a request's body, as a cross-site form cannot send application/json.
      def media_type(request)
        Js.lower(Js.trim((request.headers.get("content-type") || "").split(";", -1)[0] || ""))
      end

      # A JSON body by its media type, which a cross-site form cannot send.
      def body(request)
        return nil if media_type(request) != "application/json"

        parsed, value = Js.parse_json(Body.request_text(request, MAX_BODY_BYTES))
        parsed && value.is_a?(Hash) ? value : nil
      end

      # A posted form's fields. Raises Http::BodyTooLong for one past the cap.
      def form_of(request)
        Http::SearchParams.new(Body.request_text(request, MAX_BODY_BYTES))
      end

      # `String(input[field] ?? "")`.
      def field(input, name)
        value = Js.get(input, name)
        value.nil? || value.equal?(UNDEFINED) ? "" : Js.string(value)
      end

      def who_is_signed_in(request)
        value = read_cookie(request, Accounts::SESSION_COOKIE)
        return app_signed_in(request) if value == ""

        # A cookie that is not valid percent-encoding is nobody's session, never an error.
        decoded = Js.decode_uri_component(value)
        return nil if decoded.nil?

        @accounts.from_session(decoded, now)
      end

      # Someone signed in through an app: a token of the account scope, sent as a bearer, acts as the account that
      # allowed it, for as long as that account's sessions would last.
      def app_signed_in(request)
        header = request.headers.get("authorization") || ""
        given = Js.lower(header).start_with?("bearer ") ? Js.trim(header[7..]) : ""
        return nil unless given.start_with?(TOKEN_PREFIX)

        ready
        row = @store.token_by_hash(Hashing.sha256(given))
        return nil if row.nil? || row["scope"] != "account"

        by = @store.setting("#{MADE_BY}#{row["id"]}")
        mark = @store.setting("#{APP_MARK}#{row["id"]}")
        return nil if by.nil? || by == "" || mark.nil? || mark == ""

        user = @accounts.from_app_mark(by, row["id"], mark)
        # At most once a minute, so an app checking every few seconds does not write each time.
        @store.touch_token(row["id"], now) if !user.nil? && (row["lastUsedAt"].nil? || now - row["lastUsedAt"] > 60_000)
        user
      end

      def drop_tokens_of(id, keep_app_sign_ins = false)
        @store.settings_starting_with(MADE_BY).each do |row|
          next if row["value"] != id

          token = row["key"][MADE_BY.length..]
          mark = @store.setting("#{APP_MARK}#{token}")
          next if keep_app_sign_ins && !mark.nil? && mark != ""

          @store.delete_token(token)
          @store.set_setting(row["key"], nil)
          @store.set_setting("#{APP_MARK}#{token}", nil)
        end
      end

      def session_cookie(request, value, max_age)
        "#{Accounts::SESSION_COOKIE}=#{Js.encode_uri_component(value)}; Path=#{@cookie_path}; HttpOnly; SameSite=Lax; Max-Age=#{max_age}" \
          "#{secure?(request) ? "; Secure" : ""}"
      end

      # The redirect after signing in: a session, and the mark that this browser has signed in to the account.
      def signed_in_to(request, user, next_path)
        headers = Http::Headers.new({ "location" => next_path, "cache-control" => "no-store" })
        headers.append("set-cookie", session_cookie(request, @accounts.session_for(user, now), Accounts::SESSION_MS / 1000))
        headers.append("set-cookie", "#{DEVICE_COOKIE}=#{Js.encode_uri_component(@accounts.device_for(user))}; Path=#{@cookie_path}; HttpOnly; SameSite=Lax; " \
                                     "Max-Age=#{365 * 86_400}#{secure?(request) ? "; Secure" : ""}")
        Http::Response.new("", status: 303, headers: headers)
      end

      # The first account's gate: what the setup form must carry.
      def setup_ok(given)
        return true if @first == "open"
        return false if @first == "locked"

        Crypto.same_text(given, (@first["code"] || @first["token"]).to_s)
      end

      # Why there is no setup form.
      def setup_locked(lang)
        html(@first == "locked" ? Pages.setup_needs_token_page(@base, lang) : Pages.setup_locked_page(@base, Js.truthy?(@setup_where), lang), 403)
      end

      # An account's problem in the visitor's language, where the dashboard has words for it; English as it was raised.
      def reason(lang, error)
        key = "error.#{error.is_a?(AccountError) ? error.code : ""}"
        t = Messages.translator(lang)["t"]
        lang == "en" || t.call(key) == key ? error.message : t.call(key, error.is_a?(AccountError) ? error.params : {})
      end

      # Emails an invite through the mail service when there is one. The link
      # always comes back too, for the inviter to pass on another way.
      def send_invite(request, invite, code)
        origin = home_origin || Http::Url.new(request.url).origin
        link = "#{origin}#{@base}/invite?code=#{code}"
        host = Http::Url.new(origin).host
        what = Pages.role_text(invite["role"], invite["site"])
        return { "link" => link, "emailed" => false } unless @rl.mail_settings

        begin
          @rl.send_mail({
            "to" => invite["email"],
            "subject" => "#{invite["invitedBy"]} invited you to Runlight",
            "text" => "#{invite["invitedBy"]} invited you to the Runlight at #{host} as #{what}.\n\nChoose a password to join:\n#{link}\n\nThe link works for seven days.\n",
            "html" => "<div style=\"font:15px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#111827;max-width:480px\">#{Brand.email_logo("#{origin}#{@base}")}<p>" \
                      "#{esc(invite["invitedBy"])} invited you to the Runlight at #{esc(host)} as #{esc(what)}.</p><p><a href=\"#{esc(link)}\" " \
                      "style=\"display:inline-block;padding:10px 18px;border-radius:8px;background:#111827;color:#ffffff;text-decoration:none;font-weight:600\">" \
                      "Choose a password and join</a></p><p style=\"color:#6b7280;font-size:13px\">The link works for seven days. If you were not expecting this, " \
                      "you can ignore it.</p></div>",
          })
          { "link" => link, "emailed" => true }
        rescue StandardError => e
          # The mail service's code and its details too, so the dashboard can say what went wrong in its own language.
          # Only a String `code` counts, as TypeScript reads `typeof failed.code === "string"`.
          out = { "link" => link, "emailed" => false, "mailError" => e.message }
          if e.respond_to?(:code) && e.code.is_a?(String)
            out["mailCode"] = e.code
            params = e.respond_to?(:params) ? e.params : nil
            out["mailParams"] = params.is_a?(Hash) ? params : {}
          end
          out
        end
      end

      # Emails a sign-in link to an account held up by others' failed tries, at
      # most once a minute. Only to the install's own address, never the Host of
      # the request, so without one known there is no link.
      def send_link(user, next_path)
        origin = home_origin
        return false if origin.nil? || origin == ""

        key = "#{LINK_SENT}#{user["id"]}"
        return true if now - Js.number(@store.setting(key) || 0) < 60_000

        @store.set_setting(key, now.to_s)
        link = "#{origin}#{@base}/login/link?#{Http::SearchParams.new({ "ticket" => @accounts.link_for(user, now), "next" => next_path })}"
        host = Http::Url.new(origin).host
        @rl.send_mail({
          "to" => user["email"],
          "subject" => "Sign in to Runlight",
          "text" => "Someone, most likely you, signed in to Runlight at #{host} with your password while your account was held up by too many failed tries.\n\n" \
                    "Sign in with this link within fifteen minutes:\n#{link}\n\nIf this was not you, change your password, since someone knows it.\n",
          "html" => "<div style=\"font:15px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#111827;max-width:480px\">#{Brand.email_logo("#{origin}#{@base}")}" \
                    "<p>Someone, most likely you, signed in to Runlight at #{esc(host)} with your password while your account was held up by too many failed tries.</p>" \
                    "<p><a href=\"#{esc(link)}\" style=\"display:inline-block;padding:10px 18px;border-radius:8px;background:#111827;color:#ffffff;" \
                    "text-decoration:none;font-weight:600\">Sign in</a></p><p style=\"color:#6b7280;font-size:13px\">The link works for fifteen minutes. " \
                    "If this was not you, change your password, since someone knows it.</p></div>",
        })
        true
      end

      def pages(request, path, context)
        url = Http::Url.new(request.url)
        query = url.search_params
        method = request.method
        base = @base
        lang = Messages.accepted_language(request)
        t = Messages.translator(lang)["t"]
        if path == "/auth.css"
          return Http::Response.new(Pages::AUTH_CSS, status: 200, headers: { "content-type" => "text/css; charset=utf-8", "cache-control" => "public, max-age=3600" })
        end
        if path == "/auth.js"
          return Http::Response.new(Pages.auth_js(query.get("lang") || "en"), status: 200, headers: { "content-type" => "application/javascript; charset=utf-8", "cache-control" => "public, max-age=3600" })
        end
        # A form posted from another site, or a sibling one, could sign someone in to an account that is not theirs or
        # plant a session, so these pages take forms only from their own. The browser says where a request came from.
        cross_site = %w[cross-site same-site].include?(request.headers.get("sec-fetch-site") || "")
        if cross_site && (method == "POST" || path == "/logout") && %w[/setup /login /login/code /invite /logout].include?(path)
          return html(Pages.login_page(base, { "error" => t.call("oauth.anotherSiteTitle"), "next" => @home_path, "forgot" => @forgot }, lang), 403)
        end

        if path == "/setup"
          return redirect("#{base}/login") if has_account?

          if method == "GET"
            code = query.get("code") || ""
            return setup_locked(lang) if @first == "locked"
            # The app's token is typed in; the server's code comes in the link it printed.
            return html(Pages.setup_page(base, { "code" => "", "askCode" => @asks_for_token }, lang)) if @asks_for_token || @first == "open"

            return setup_ok(code) ? html(Pages.setup_page(base, { "code" => code }, lang)) : setup_locked(lang)
          end
          if method == "POST"
            form = form_of(request)
            code = form.get("code") || ""
            unless setup_ok(code)
              if @asks_for_token
                return html(Pages.setup_page(base, { "code" => "", "askCode" => true, "error" => t.call("auth.tokenWrong"), "email" => form.get("email") || "" }, lang), 403)
              end

              return setup_locked(lang)
            end
            again = ->(error) { { "code" => @asks_for_token ? "" : code, "askCode" => @asks_for_token, "error" => error, "email" => form.get("email") || "" } }
            # Asked twice, since a typo here would lock the first owner out.
            return html(Pages.setup_page(base, again.call(t.call("auth.mismatch")), lang), 400) if (form.get("password") || "") != (form.get("again") || "")

            begin
              user = @accounts.set_up(form.get("email") || "", form.get("password") || "", now)
              @existing = true
              # Another setup made the first account a moment before, so this one signs in like anyone else.
              return redirect("#{base}/login") if user.nil?

              return redirect(@home_path, { "set-cookie" => session_cookie(request, @accounts.session_for(user, now), Accounts::SESSION_MS / 1000) })
            rescue RangeError => e
              return html(Pages.setup_page(base, again.call(reason(lang, e)), lang), 400)
            end
          end
        end

        if path == "/login"
          unless has_account?
            return setup_locked(lang) if @first == "locked"

            return @first == "open" || @asks_for_token ? redirect("#{base}/setup") : setup_locked(lang)
          end
          return html(Pages.login_page(base, { "next" => safe_next(query.get("next")), "forgot" => @forgot }, lang)) if method == "GET"
          return login(request, context) if method == "POST"
        end

        # The link a locked account's owner is emailed: the code step with two-factor on, else straight in.
        if path == "/login/link" && method == "GET"
          next_path = safe_next(query.get("next"))
          user = @accounts.from_link(query.get("ticket") || "", now)
          if user.nil?
            return html(Pages.login_page(base, { "error" => t.call("auth.linkExpired"), "next" => next_path, "forgot" => @forgot }, lang), 410)
          end
          return html(Pages.code_page(base, { "pending" => @accounts.pending_for(user, now), "next" => next_path }, lang)) if user["twoFactor"]

          return signed_in_to(request, user, next_path)
        end

        if path == "/login/code" && method == "POST"
          ready
          form = form_of(request)
          next_path = safe_next(form.get("next"))
          user = @accounts.from_pending(form.get("pending") || "", now)
          return redirect("#{base}/login?next=#{Js.encode_uri_component(next_path)}") if user.nil?

          # Counted before the check, so a burst cannot get past five. A browser the account signed in from
          # before has its own count, which only someone holding that browser's mark can use up.
          tries = @accounts.trusts_device(read_cookie(request, DEVICE_COOKIE), user) ? "#{user["id"]}\ndevice" : user["id"]
          unless @code_tries.take(tries, now)
            return html(Pages.code_page(base, { "pending" => form.get("pending") || "", "next" => next_path, "error" => t.call("error.too_many_tries") }, lang), 429)
          end
          unless @accounts.check_second_factor(user["id"], form.get("code") || "", now)
            return html(Pages.code_page(base, { "pending" => form.get("pending") || "", "next" => next_path,
                                                "error" => t.call("auth.codeWrong") }, lang), 401)
          end

          @code_tries.clear(tries)
          return signed_in_to(request, user, next_path)
        end

        # Signing out ends this browser's session; the account page can end them everywhere.
        if path == "/logout"
          return redirect("#{base}/login", { "set-cookie" => session_cookie(request, "", 0) })
        end

        if path == "/invite"
          if method == "GET"
            code = query.get("code") || ""
            invite = @accounts.invite_by_code(code, now)
            return html(Pages.invite_gone_page(base, lang), 410) if invite.nil?

            return html(Pages.invite_page(base, { "code" => code, "email" => invite["email"], "role" => invite["role"], "site" => invite["site"], "host" => url.host }, lang))
          end
          if method == "POST"
            form = form_of(request)
            code = form.get("code") || ""
            invite = @accounts.invite_by_code(code, now)
            return html(Pages.invite_gone_page(base, lang), 410) if invite.nil?

            again = lambda do |error|
              html(Pages.invite_page(base, { "code" => code, "email" => invite["email"], "role" => invite["role"], "site" => invite["site"], "host" => url.host, "error" => error }, lang), 400)
            end
            return again.call(t.call("auth.mismatch")) if (form.get("password") || "") != (form.get("again") || "")

            begin
              user = @accounts.accept_invite(code, form.get("password") || "", now)
              @existing = true
              return redirect(@home_path, { "set-cookie" => session_cookie(request, @accounts.session_for(user, now), Accounts::SESSION_MS / 1000) })
            rescue RangeError => e
              return html(Pages.invite_gone_page(base, lang), 410) if e.is_a?(AccountError) && e.code == "invite_gone"

              return again.call(reason(lang, e))
            end
          end
        end
        nil
      end

      def login(request, context)
        ready
        base = @base
        form = form_of(request)
        email = form.get("email") || ""
        password = form.get("password") || ""
        next_path = safe_next(form.get("next"))
        account = Js.lower(Js.trim(email))
        ip = self.class.address_key(@rl.client_ip(request, context))
        pair = "#{account}\n#{ip == "" ? "unknown" : ip}"
        lang = Messages.accepted_language(request)
        t = Messages.translator(lang)["t"]
        login_page = ->(opts) { Pages.login_page(base, opts.merge("next" => next_path, "forgot" => @forgot) { |_k, mine, _theirs| mine }, lang) }
        too_many = -> { html(login_page.call({ "error" => t.call("error.too_many_tries"), "email" => email }), 429) }
        return too_many.call if ip != "" && !@per_ip.take(ip, now)
        return too_many.call unless @per_address.take(pair, now)

        # A browser that signed in to the account before is never held up by others' failures.
        known = @accounts.by_email(account)
        trusted = !known.nil? && @accounts.trusts_device(read_cookie(request, DEVICE_COOKIE), known)
        over = !trusted && !@per_account.take(account, now)
        # Past the account's limit, a right password and a wrong one get the same answer, and so does every
        # account, with two-factor on or not, and an email with no account, so guessing from many addresses
        # learns nothing about either. The owner still gets in: a right password emails a sign-in link, which
        # leads to the code step when two-factor is on.
        if over
          home = home_origin
          return too_many.call if !@rl.mail_settings || home.nil? || home == ""

          user = @accounts.sign_in(email, password, known: trusted)
          unless user.nil?
            # Sent once the answer is out, as TypeScript does, so a right password takes no longer to answer than a
            # wrong one.
            @rl.later do
              send_link(user, next_path)
            rescue StandardError => e
              warn "Runlight: could not send a sign-in link #{e.message}"
            end
          end
          return html(login_page.call({ "error" => t.call("auth.tooManyLink"), "email" => email }), 429)
        end
        user = @accounts.sign_in(email, password, known: trusted)
        return html(login_page.call({ "error" => t.call("auth.wrongPassword"), "email" => email }), 401) if user.nil?


        @per_address.clear(pair, now)
        @per_ip.forgive(ip, now) if ip != ""
        @per_account.forgive(account, now) unless trusted
        # With two-factor on, the password only earns the second step.
        return html(Pages.code_page(base, { "pending" => @accounts.pending_for(user, now), "next" => next_path }, lang)) if user["twoFactor"]

        signed_in_to(request, user, next_path)
      rescue AccountError => e
        # Too many password checks already waiting, so this one was never run: try again in a moment.
        raise unless e.code == "busy"

        html(login_page.call({ "error" => reason(lang, e), "email" => email }), 503, { "retry-after" => "5" })
      end

      def recheck(user, input, name, wrong)
        return coded("Too many tries. Wait fifteen minutes and try again.", "too_many_tries", 429) unless @rechecks.take(user["id"], now)
        begin
          # Someone signed in already: their check is not held up by sign-in tries from strangers.
          right = @accounts.sign_in(user["email"], field(input, name), known: true)
        rescue AccountError => e
          raise unless e.code == "busy"

          return coded("Runlight is busy checking other sign-ins. Try again in a moment.", "busy", 503)
        end
        return coded(wrong[0], wrong[1], 400) if right.nil?

        @rechecks.forgive(user["id"], now)
        nil
      end

      # Your own account, and for the owner and admins, everyone else's.
      def api(request, path)
        user = signed_in(request)
        return coded("Sign in first", "sign_in", 401) if user.nil?

        ready
        now = self.now
        method = request.method
        # Writes must be JSON, which a form on another page cannot send, even those with no body.
        return coded("Send JSON", "send_json", 415) if method == "POST" && media_type(request) != "application/json"
        return reply({ "account" => person(user) }) if path == "/api/account" && method == "GET"

        # Ends the account's sessions in every browser, this one too, so a cookie copied before stops working.
        if path == "/api/account/sign-out-everywhere" && method == "POST"
          @accounts.end_sessions(user["id"])
          return reply({ "ok" => true }, 200, { "set-cookie" => session_cookie(request, "", 0) })
        end

        fresh = ->(updated) { { "set-cookie" => session_cookie(request, @accounts.session_for(updated, now), Accounts::SESSION_MS / 1000) } }
        if path == "/api/account/password" && method == "POST"
          input = body(request)
          return coded("Send JSON", "send_json", 415) if input.nil?

          refused = recheck(user, input, "current", ["Your current password is not right", "password_current_wrong"])
          return refused unless refused.nil?

          begin
            updated = @accounts.set_password(user["email"], field(input, "next"), now)
            # Asked for after a password got out: the tokens and apps the account made could still read on.
            drop_tokens_of(user["id"]) if input["revokeTokens"] == true
            # The new password ends every other sign-in; this browser gets a fresh one.
            return reply({ "ok" => true }, 200, fresh.call(updated))
          rescue AccountError => e
            return coded(e.message, e.code, 400, e.params)
          end
        end
        # Two-factor: turning it on, confirming the first code, new recovery codes, and turning it off.
        # Each change asks for the password again, so a browser left signed in cannot quietly change it.
        if path.start_with?("/api/account/2fa") && method == "POST"
          input = body(request)
          return coded("Send JSON", "send_json", 415) if input.nil?

          action = path["/api/account/2fa".length..]
          # Confirming asks for no password, so it has its own few tries, after which the set-up starts again.
          if action == "/confirm"
            unless @confirm_tries.take(user["id"], now)
              @accounts.cancel_two_factor_setup(user["id"])
              return coded("Too many wrong codes. Start turning on two-factor sign-in again.", "twofactor_restart", 429)
            end
            codes = @accounts.confirm_two_factor(user["id"], field(input, "code").gsub(/[#{Js::SPACE}]/o, ""), now)
            return coded("That code is not right. Check the time on your phone and try the next one.", "code_wrong", 400) if codes.nil?

            @confirm_tries.clear(user["id"], now)
            # Turning it on signs out every other browser; this one gets a new session.
            updated = @accounts.by_id(user["id"])
            return reply({ "recovery" => codes }, 200, fresh.call(updated))
          end
          refused = recheck(user, input, "password", ["Your password is not right", "password_wrong"])
          return refused unless refused.nil?

          if action == "/start"
            @confirm_tries.clear(user["id"], now)
            secret = @accounts.start_two_factor(user["id"])
            return reply({ "secret" => secret, "uri" => Crypto.otpauth_uri(secret, user["email"], Http::Url.new(request.url).host) })
          end
          if action == "/recovery"
            return coded("Turn on two-factor sign-in first", "twofactor_off", 400) unless user["twoFactor"]

            return reply({ "recovery" => @accounts.new_recovery_codes(user["id"]) })
          end
          if action == "/disable"
            @accounts.disable_two_factor(user["id"])
            # Sessions follow two-factor's state, so this browser gets a new one and stays signed in.
            updated = @accounts.by_id(user["id"])
            return reply({ "ok" => true }, 200, fresh.call(updated))
          end
          return coded("Not found", "not_found", 404)
        end
        return coded("Only the owner or an admin can manage people", "people_owner", 403) if !user["site"].nil? || (user["role"] != "owner" && user["role"] != "admin")

        # The owner or an admin can turn off someone else's two-factor, for a coworker who lost both phone and recovery
        # codes, though never the owner's. It asks for their password like every other two-factor change, and their own
        # goes through Account.
        if (reset = path.match(%r{\A/api/people/([a-f0-9]{24})/2fa\z})) && method == "DELETE"
          return coded("Turn off your own two-factor sign-in under Account", "twofactor_self", 400) if reset[1] == user["id"]

          input = body(request)
          return coded("Send JSON", "send_json", 415) if input.nil?

          refused = recheck(user, input, "password", ["Your password is not right", "password_wrong"])
          return refused unless refused.nil?

          target = @accounts.by_id(reset[1])
          return coded("Unknown account", "unknown_account", 404) if target.nil?
          return coded("Only the owner can change the owner's account", "owner_protected", 403) if target["role"] == "owner"

          @accounts.disable_two_factor(reset[1])
          return reply({ "ok" => true })
        end
        # The owner hands ownership to an admin and becomes an admin, after typing their password again.
        if (hand_over = path.match(%r{\A/api/people/([a-f0-9]{24})/owner\z})) && method == "POST"
          return coded("Only the owner can hand over ownership", "owner_hand_over", 403) if user["role"] != "owner"

          input = body(request)
          return coded("Send JSON", "send_json", 415) if input.nil?

          refused = recheck(user, input, "password", ["Your password is not right", "password_wrong"])
          return refused unless refused.nil?

          begin
            @accounts.hand_over(user["id"], hand_over[1])
            return reply({ "people" => @accounts.list.map { |u| person(u) } })
          rescue AccountError => e
            return coded(e.message, e.code, e.code == "unknown_account" ? 404 : 400, e.params)
          end
        end
        # Nobody is invited as, or made, the owner: there is one, and they hand it over themselves.
        role_of = ->(value) { %w[admin member viewer].include?(value) ? value : nil }
        if path == "/api/people" && method == "GET"
          return reply({ "people" => @accounts.list.map { |u| person(u) }, "invites" => @accounts.invites(now).map { |i| invite_view(i) } })
        end
        if path == "/api/people" && method == "POST"
          input = body(request)
          return coded("Send JSON", "send_json", 415) if input.nil?

          role = role_of.call(Js.get(input, "role"))
          return coded("Pick admin, member, or viewer", "role_needed", 400) if role.nil?

          email = Js.lower(Js.trim(field(input, "email")))
          return coded("#{email} already has an account", "account_exists", 409, { "email" => email }) unless @accounts.by_email(email).nil?

          begin
            @rl.init
            site = input["allSites"] == true ? nil : input["site"]
            return coded("Choose a site or explicitly invite to all sites", "invite_site", 400) if input["allSites"] != true && (!site.is_a?(String) || site.empty?)
            return coded("Unknown site", "unknown_site", 404) if !site.nil? && @rl.site(site).nil?
            made = @accounts.invite(email, role, user["email"], now, site)
            return reply({ "invite" => invite_view(made["invite"]) }.merge(send_invite(request, made["invite"], made["code"])), 201)
          rescue AccountError => e
            return coded(e.message, e.code, 400, e.params)
          end
        end
        if (invite_match = path.match(%r{\A/api/invites/([a-f0-9]{24})(/resend)?\z}))
          resend = !invite_match[2].nil? && invite_match[2] != ""
          if method == "DELETE" && !resend
            return @accounts.cancel_invite(invite_match[1]) ? reply({ "ok" => true }) : coded("Unknown invite", "unknown_invite", 404)
          end
          if method == "POST" && resend
            old = @accounts.invites(now).find { |one| one["id"] == invite_match[1] }
            return coded("Unknown invite", "unknown_invite", 404) if old.nil?

            # A new link replaces the old one, which stops working.
            made = @accounts.invite(old["email"], old["role"], user["email"], now, old["site"])
            return reply({ "invite" => invite_view(made["invite"]) }.merge(send_invite(request, made["invite"], made["code"])))
          end
        end
        if (match = path.match(%r{\A/api/people/([a-f0-9]{24})\z})) && (method == "PATCH" || method == "DELETE")
          begin
            if method == "DELETE"
              return coded("You cannot remove yourself", "remove_self", 400) if match[1] == user["id"]

              @accounts.remove(match[1])
              # The tokens they made, and the apps they connected, stop working with them.
              drop_tokens_of(match[1])
              return reply({ "ok" => true })
            end
            input = body(request)
            return coded("Send JSON", "send_json", 415) if input.nil?

            role = role_of.call(Js.get(input, "role"))
            return coded("Pick admin, member, or viewer", "role_needed", 400) if role.nil?

            changed = @accounts.set_role(match[1], role)
            # A viewer changes nothing, so the tokens they made before go too.
            drop_tokens_of(match[1], true) if role == "viewer"
            return reply({ "person" => person(changed) })
          rescue AccountError => e
            status = if e.code == "unknown_account" then 404
                     elsif e.code == "owner_protected" then 403
                     else 400
                     end
            return coded(e.message, e.code, status, e.params)
          end
        end
        coded("Not found", "not_found", 404)
      end

    end
  end
end
