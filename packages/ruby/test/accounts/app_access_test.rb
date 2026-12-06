# frozen_string_literal: true

require "test_helper"
require "base64"
require_relative "../routes/make"

# app-access.test.ts, ported: Sign in with Runlight for the apps, and manage tokens for every site.
class AccountsAppAccessTest < RoutesTestCase
  Json = Runlight::Json
  Request = Runlight::Http::Request
  SearchParams = Runlight::Http::SearchParams
  Url = Runlight::Http::Url

  ORIGIN = "https://example.com"
  APP = "sh.runlight.mac:/oauth"
  PASSWORD = "a long password"

  def req(path, method = "GET", headers = {}, body = "")
    Request.new("#{ORIGIN}#{path}", method: method, headers: headers, body: body)
  end

  def form(path, fields)
    req(path, "POST", { "content-type" => "application/x-www-form-urlencoded" }, SearchParams.new(fields).to_s)
  end

  def cookie_of(response)
    (response.headers.get("set-cookie") || "").split(";").first.to_s
  end

  def b64url(bytes)
    Base64.urlsafe_encode64(bytes, padding: false)
  end

  def json_call(handler, auth, method, path, body = nil)
    handler.call(req("/runlight#{path}", method, auth.merge("content-type" => "application/json"), body.nil? ? "" : Json.encode(body)))
  end

  def body_of(response)
    Json.decode(response.text)
  end

  # Signs an app in with Sign in with Runlight, as the iPhone app does, by whoever `auth` (a cookie or a bearer) is.
  def sign_in_app(handler, auth)
    registered = handler.call(req("/runlight/oauth/register", "POST", { "content-type" => "application/json" },
                                  Json.encode({ "client_name" => "Runlight for iPhone", "redirect_uris" => [APP] })))
    assert_equal 201, registered.status, "a native app's own scheme can be registered"
    client_id = body_of(registered)["client_id"]
    verifier = b64url(SecureRandom.bytes(32))
    params = SearchParams.new({
      "response_type" => "code", "client_id" => client_id, "redirect_uri" => APP, "scope" => "account", "state" => "s",
      "code_challenge" => b64url(OpenSSL::Digest::SHA256.digest(verifier)), "code_challenge_method" => "S256",
    }).to_s
    page = handler.call(req("/runlight/oauth/authorize?#{params}", "GET", auth))
    assert_equal 200, page.status
    consent = page.text
    csrf = consent[/name="csrf" value="([^"]+)"/, 1]
    allow = handler.call(req("/runlight/oauth/authorize", "POST", auth.merge("origin" => ORIGIN, "content-type" => "application/x-www-form-urlencoded"),
                             "#{params}&decision=allow#{csrf.nil? ? "" : "&csrf=#{Runlight::Js.encode_uri_component(csrf)}"}"))
    back = allow.headers.get("location") || ""
    assert back.start_with?("#{APP}?"), "sent back to the app, not #{back}"
    code = Url.new(back).search_params.get("code")
    swapped = handler.call(form("/runlight/oauth/token", { "grant_type" => "authorization_code", "code" => code, "client_id" => client_id,
                                                           "redirect_uri" => APP, "code_verifier" => verifier }))
    answer = body_of(swapped)
    { "token" => answer["access_token"], "consent" => consent, "scope" => answer["scope"] }
  end

  def test_an_app_signed_in_where_there_are_no_accounts_acts_as_the_owner_and_signs_itself_out
    rl = RoutesMake.runlight({ "managedSites" => true })
    routes = rl.routes({ "token" => "secret" })
    handler = ->(r) { routes.handle(r) }
    site = rl.add_site({ "name" => "Blog", "hostnames" => ["blog.example"] })
    signed = sign_in_app(handler, { "authorization" => "Bearer secret" })
    assert_equal "account", signed["scope"]
    assert_match(%r{Runlight for iPhone</strong> wants to sign in to this Runlight as its owner}, signed["consent"])
    assert_match(%r{sends you back to <strong>sh\.runlight\.mac</strong>}, signed["consent"], "the page names the app it goes back to")

    as = { "authorization" => "Bearer #{signed["token"]}" }
    assert_equal({ "scope" => "account", "site" => "", "role" => "owner" }, body_of(json_call(handler, as, "GET", "/api/token")))
    assert_equal 200, json_call(handler, as, "PATCH", "/api/sites/#{site["id"]}", { "name" => "The blog" }).status, "it changes what the owner can"
    assert_equal 201, json_call(handler, as, "POST", "/api/tokens", { "name" => "A script", "site" => "" }).status, "including making tokens"
    assert_equal "The blog", rl.site(site["id"])["name"]
    listed = body_of(handler.call(req("/runlight/api/tokens", "GET", { "authorization" => "Bearer secret" })))["tokens"]
    assert listed.any? { |t| t["scope"] == "account" && t["name"] == "Runlight for iPhone (OAuth)" }, "it shows in Settings, MCP & API"

    assert_equal 200, json_call(handler, as, "DELETE", "/api/token").status
    assert_equal 401, json_call(handler, as, "GET", "/api/token").status, "signed out"
    assert_equal 401, json_call(handler, as, "PATCH", "/api/sites/#{site["id"]}", { "name" => "Again" }).status
  end

  def test_an_app_signed_in_to_an_account_does_what_that_person_can_and_goes_when_their_sessions_end
    rl = Runlight::Core.new({ "store" => Databases.fresh("sqlite"), "managedSites" => true, "secret" => "k" * 64 })
    routes = rl.routes({ "token" => "app-token", "accounts" => true })
    handler = ->(r) { routes.handle(r) }
    alpha = rl.add_site({ "name" => "Alpha", "hostnames" => ["alpha.example"] })
    beta = rl.add_site({ "name" => "Beta", "hostnames" => ["beta.example"] })
    json = ->(auth, method, path, body = nil) { json_call(handler, auth, method, path, body) }
    owner = { "cookie" => cookie_of(handler.call(form("/runlight/setup", { "code" => "app-token", "email" => "owner@example.com", "password" => PASSWORD, "again" => PASSWORD }))) }
    join = lambda do |email, role, site = nil|
      link = Url.new(body_of(json.call(owner, "POST", "/api/people", (site.nil? ? { "allSites" => true } : { "site" => site }).merge("email" => email, "role" => role)))["link"])
      { "cookie" => cookie_of(handler.call(form("/runlight/invite", { "code" => link.search_params.get("code").to_s, "password" => PASSWORD, "again" => PASSWORD }))) }
    end
    viewer = join.call("vi@example.com", "viewer")
    member = join.call("mo@example.com", "member")
    kept = join.call("al@example.com", "member", alpha["id"])
    bearer = ->(token) { { "authorization" => "Bearer #{token}" } }

    owner_app = bearer.call(sign_in_app(handler, owner)["token"])
    viewer_app = bearer.call(sign_in_app(handler, viewer)["token"])
    member_app = bearer.call(sign_in_app(handler, member)["token"])
    kept_app = bearer.call(sign_in_app(handler, kept)["token"])

    assert_equal({ "scope" => "account", "site" => "", "role" => "owner", "email" => "owner@example.com" }, body_of(json.call(owner_app, "GET", "/api/token")))
    assert_equal({ "scope" => "account", "site" => alpha["id"], "role" => "member", "email" => "al@example.com" }, body_of(json.call(kept_app, "GET", "/api/token")))

    # The owner's app does what the owner does, install-wide settings too.
    assert_equal 200, json.call(owner_app, "GET", "/api/people").status
    assert_equal 200, json.call(owner_app, "PATCH", "/api/sites/#{beta["id"]}", { "name" => "Beta two" }).status
    # A viewer's app reads every site and changes nothing.
    assert_equal 200, json.call(viewer_app, "GET", "/api/stats?site=#{beta["id"]}&period=today").status
    assert_equal 403, json.call(viewer_app, "PATCH", "/api/sites/#{beta["id"]}", { "name" => "Nope" }).status
    # A member's app changes sites but not the install-wide controls.
    assert_equal 201, json.call(member_app, "POST", "/api/goals?site=#{beta["id"]}", { "name" => "Signup", "kind" => "event", "match" => "Signup" }).status
    assert_equal 403, json.call(member_app, "GET", "/api/people").status
    # An account kept to one site keeps its app to that site.
    assert_equal 200, json.call(kept_app, "GET", "/api/stats?site=#{alpha["id"]}&period=today").status
    assert_equal 404, json.call(kept_app, "GET", "/api/stats?site=#{beta["id"]}&period=today").status

    # Made a viewer: the app stays signed in, and now only reads.
    member_id = body_of(json.call(member, "GET", "/api/account"))["account"]["id"]
    assert_equal 200, json.call(owner, "PATCH", "/api/people/#{member_id}", { "role" => "viewer" }).status
    assert_equal 200, json.call(member_app, "GET", "/api/token").status
    assert_equal 403, json.call(member_app, "POST", "/api/goals?site=#{beta["id"]}", { "name" => "Again", "kind" => "event", "match" => "x" }).status

    # A new password ends every sign-in, the app's too, as it does every other browser's.
    changed = json.call(viewer, "POST", "/api/account/password", { "current" => PASSWORD, "next" => "another long password" })
    assert_equal 200, changed.status
    assert_equal 401, json.call(viewer_app, "GET", "/api/token").status
    assert_equal 401, json.call(viewer_app, "GET", "/api/stats?site=#{beta["id"]}&period=today").status

    # Removed: gone.
    assert_equal 200, json.call(owner, "DELETE", "/api/people/#{member_id}").status
    assert_equal 401, json.call(member_app, "GET", "/api/token").status
    # The owner's app is untouched by all of that.
    assert_equal 200, json.call(owner_app, "GET", "/api/token").status

    # No pasted token can be an app's sign-in.
    made = json.call(owner, "POST", "/api/tokens", { "name" => "Sneaky", "site" => "", "scope" => "account" })
    assert_equal "read", body_of(made)["token"]["scope"]
  end

  def test_a_manage_token_for_every_site_changes_any_sites_settings_and_only_the_owner_or_an_admin_makes_one
    rl = Runlight::Core.new({ "store" => Databases.fresh("sqlite"), "managedSites" => true, "secret" => "k" * 64 })
    routes = rl.routes({ "token" => "app-token", "accounts" => true })
    handler = ->(r) { routes.handle(r) }
    alpha = rl.add_site({ "name" => "Alpha", "hostnames" => ["alpha.example"] })
    beta = rl.add_site({ "name" => "Beta", "hostnames" => ["beta.example"] })
    json = ->(auth, method, path, body = nil) { json_call(handler, auth, method, path, body) }
    owner = { "cookie" => cookie_of(handler.call(form("/runlight/setup", { "code" => "app-token", "email" => "owner@example.com", "password" => PASSWORD, "again" => PASSWORD }))) }
    link = Url.new(body_of(json.call(owner, "POST", "/api/people", { "allSites" => true, "email" => "mo@example.com", "role" => "member" }))["link"])
    member = { "cookie" => cookie_of(handler.call(form("/runlight/invite", { "code" => link.search_params.get("code").to_s, "password" => PASSWORD, "again" => PASSWORD }))) }

    refused = json.call(member, "POST", "/api/tokens", { "name" => "Everything", "site" => "", "scope" => "manage" })
    assert_equal 403, refused.status
    assert_equal "token_all_sites", body_of(refused)["code"]
    assert_equal 201, json.call(member, "POST", "/api/tokens", { "name" => "One", "site" => alpha["id"], "scope" => "manage" }).status, "a member still makes one for a site"

    made = body_of(json.call(owner, "POST", "/api/tokens", { "name" => "Everything", "site" => "", "scope" => "manage" }))
    assert_equal "manage", made["token"]["scope"]
    assert_equal "", made["token"]["site"]
    every = { "authorization" => "Bearer #{made["secret"]}" }
    assert_equal({ "scope" => "manage", "site" => "" }, body_of(json.call(every, "GET", "/api/token")))
    assert_equal 200, json.call(every, "PATCH", "/api/sites/#{alpha["id"]}", { "name" => "Alpha two" }).status
    assert_equal 200, json.call(every, "PATCH", "/api/sites/#{beta["id"]}", { "name" => "Beta two" }).status
    assert_equal 201, json.call(every, "POST", "/api/goals?site=#{beta["id"]}", { "name" => "Signup", "kind" => "event", "match" => "Signup" }).status
    assert_equal 200, json.call(every, "GET", "/api/stats?site=#{alpha["id"]}&period=today").status, "it reads every site"
    assert_equal 404, json.call(every, "PATCH", "/api/sites/missing", { "name" => "x" }).status
    assert_equal 403, json.call(every, "PATCH", "/api/sites/#{alpha["id"]}", { "hostnames" => "evil.example" }).status, "never moves a site"
    assert_equal 403, json.call(every, "DELETE", "/api/sites/#{alpha["id"]}").status, "never deletes one"
    assert_equal 403, json.call(every, "POST", "/api/tokens", { "name" => "More", "site" => "" }).status, "never makes tokens"
    refute_equal 200, json.call(every, "GET", "/api/people").status, "never sees people"
    assert_equal "Alpha two", rl.site(alpha["id"])["name"]
  end

  def test_inside_a_host_app_with_no_accounts_only_the_owner_can_sign_an_app_in_since_its_sign_in_acts_as_the_owner
    # As in a CMS: the host's own check says who may read and who owns it.
    rl = RoutesMake.runlight({ "managedSites" => true })
    authorize = lambda do |r|
      case r.headers.get("cookie")
      when "owner" then true
      when "viewer" then "read"
      else false
      end
    end
    routes = rl.routes({ "signIn" => "/login", "authorize" => authorize })
    handler = ->(r) { routes.handle(r) }
    rl.add_site({ "name" => "Blog", "hostnames" => ["blog.example"] })
    registered = handler.call(req("/runlight/oauth/register", "POST", { "content-type" => "application/json" },
                                  Json.encode({ "client_name" => "Runlight for iPhone", "redirect_uris" => [APP] })))
    client_id = body_of(registered)["client_id"]
    params = SearchParams.new({
      "response_type" => "code", "client_id" => client_id, "redirect_uri" => APP, "scope" => "account",
      "code_challenge" => "a" * 43, "code_challenge_method" => "S256",
    }).to_s

    viewer = handler.call(req("/runlight/oauth/authorize?#{params}", "GET", { "cookie" => "viewer" }))
    assert_equal 403, viewer.status, "a viewer cannot hand an app the owner's rights"
    forced = handler.call(req("/runlight/oauth/authorize", "POST", { "cookie" => "viewer", "origin" => ORIGIN, "content-type" => "application/x-www-form-urlencoded" },
                              "#{params}&decision=allow"))
    assert_equal 403, forced.status, "nor by posting the consent form itself"
    assert_nil forced.headers.get("location")

    owner = handler.call(req("/runlight/oauth/authorize?#{params}", "GET", { "cookie" => "owner" }))
    assert_equal 200, owner.status
    page = owner.text
    assert_match(/wants to sign in to this Runlight as its owner/, page, "the owner is told it acts as the owner")
    refute_match(/Changing your password/, page, "and promised nothing about passwords, which the host keeps")
  end
end
