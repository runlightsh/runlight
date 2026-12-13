# frozen_string_literal: true

require "fileutils"
require "stringio"

module Runlight
  module Server
    # The standalone server: Runlight's routes at the root of their own domain, behind a sign-in, with sites managed
    # in the dashboard and short links answered on any domain pointed at it. This is the port of
    # packages/server/src/server.ts. Config builds one from the environment or a config.rb, and it is a Rack app:
    # config.ru runs `Runlight::Server::Standalone.app` under any Rack server, and `runlight serve` runs the same
    # app with Puma, or WEBrick when Puma is not installed.
    #
    # The names the owner and admins signed in from are kept in the database, so every process serving the same
    # database knows them, and the scheduled check runs every five minutes in the server itself, or from cron
    # (`runlight cron`).
    class Standalone
      # The server's own pages, which answer as the server on every name it is reached at, a link domain too.
      SERVER_PATHS = ["/login", "/logout", "/setup", "/invite", "/healthz", "/auth.css", "/auth.js", "/api", "/mcp",
                      "/s.js", "/pick.js", "/pick-return", "/pick-return.js", "/logo.png", "/e", "/embed"].freeze

      # The most names remembered as the server's own. The first ones stay and later ones are not learned, so
      # a server reached at more names than this needs RUNLIGHT_URL to keep the rest from becoming link domains.
      MAX_OWN_HOSTS = 20

      # The collect endpoint's limit, and everyone else's, as every Rack entry point keeps them.
      MAX_COLLECT_BODY = Http::Request::MAX_COLLECT_BODY
      MAX_BODY = Http::Request::MAX_BODY

      # How often the server runs the scheduled check, in seconds.
      EVERY = 5 * 60

      TOO_LARGE = Json.encode({ "error" => "That request is too large" })
      # Shorter than this, a secret or token set by hand is short enough to guess.
      SHORTEST = 32
      private_constant :TOO_LARGE

      # What to say at start about a secret or token someone set by hand that is short enough to guess, or nil.
      # The server still starts, since refusing would stop an install that ran before this was checked.
      def self.short_warning(name, value)
        return nil if value.nil? || Js.length(value) >= SHORTEST

        does = name == "RUNLIGHT_SECRET" ? "It signs every session and encrypts the saved mail and assistant keys" : "Anyone who guesses it has the whole API, as the owner"
        "Runlight: WARNING: #{name} is only #{Js.length(value)} characters long. #{does}. Set it to #{SHORTEST} or more random characters, such as the output of: openssl rand -hex 32"
      end

      attr_reader :runlight, :accounts, :web, :routes

      # The standalone server from the environment and config.rb in root (the working folder by default), as a Rack
      # app. With schedule, the scheduled check (salts, email reports, retention, and rollups) and this month's
      # location data run now and every five minutes in a thread of their own, as the Node server runs them.
      def self.app(root = Dir.pwd, file = nil, schedule: true)
        config = Config.new(root, file)
        server = config.standalone
        server.runlight.init
        server.schedule(config) if schedule
        server
      end

      # options (String keys, as Config passes them, or symbols in snake_case):
      # - store: the SqlStore
      # - secret: signs sessions and encrypts saved keys. Keep it stable.
      # - token: also accepted as a bearer token on the API, for scripts. When there is no setupCode, the first
      #   account is made with it instead.
      # - url: the dashboard's public address, such as https://stats.example.com. It can never become a link
      #   domain, short links never answer on it, and emails link to it whatever Host header a request carries.
      # - trustProxy: whether X-Forwarded-For and friends count, for the visitor's address and the name a request
      #   came in on. Left unset they count only from a proxy on this computer or a private network; true believes
      #   them from anywhere, false never, and a header's name reads that one alone.
      # - geo, geoCredit, now, fetcher: as the Core's and the routes' options of those names.
      # - setupCode: the one-time code that unlocks /setup while no account exists; setupWhere (true) says it is
      #   written in setup.txt, for the page that asks for it.
      # - cronSecret: a bearer secret for POST /api/check, for a scheduler that calls it over HTTP.
      # - observeKey: one key for every site's AI agent reports.
      # - updateAgentRanges: download the address lists AI companies publish once a day, to check AI agent fetches
      #   against. Default false; Config turns it on unless RUNLIGHT_AGENT_RANGES is off.
      def initialize(options)
        options = Options.normalize(options)
        @store = options["store"]
        now = options["now"] || -> { Process.clock_gettime(Process::CLOCK_REALTIME, :millisecond) }
        @now = now
        @token = options["token"].nil? || options["token"] == "" ? nil : options["token"].to_s
        @trust_proxy = options["trustProxy"]
        @public_url = options["url"].nil? || options["url"] == "" ? nil : Http::Url.new(options["url"].to_s)
        @public_host = @public_url.nil? ? nil : Routes.host_name(@public_url.host)
        @own_hosts = nil
        @schedule = nil
        # Where each request came from, as the handler was told, for the routes' callbacks, which get the request alone.
        @contexts = WeakKeys.new
        # A token short enough to guess gets ten wrong tries per address in fifteen minutes, after which that
        # address's tries are all refused until the time is up. A long one cannot be guessed, so nothing is counted
        # for it and nobody's wrong tries can keep a script that shares their address out. Counted in this
        # process alone, as every count keyed by an address is.
        @guessable = !@token.nil? && Js.length(@token) < SHORTEST
        @guesses = Accounts::Throttle.new(@store, "token", 10, memory: true)

        core = {
          "store" => @store,
          "managedSites" => true,
          "secret" => options["secret"],
          "now" => now,
        }
        # Unset stays unset, so the Core's default applies and it can warn when nothing sits in front.
        core["trustProxy"] = @trust_proxy unless @trust_proxy.nil?
        core["geo"] = options["geo"] unless options["geo"].nil?
        core["fetcher"] = options["fetcher"] unless options["fetcher"].nil?
        core["updateAgentRanges"] = options["updateAgentRanges"] ? true : false
        @runlight = rl = Core.new(core)

        # Accounts, shared with apps that turn them on. The first one is made with the one-time code, or with the
        # token when there is no code, and emails link to the public address, or else the first name the owner or
        # an admin of every site signed in from.
        code = options["setupCode"]
        first = if !code.nil? && code != "" then { "code" => code }
                elsif !@token.nil? then { "token" => @token }
                else "locked"
                end
        web = {
          "runlight" => rl,
          "secret" => options["secret"],
          "base" => "",
          "now" => now,
          "firstAccount" => first,
          "home" => -> { @public_url&.origin || (known_hosts[0].nil? ? nil : "https://#{known_hosts[0]}") },
          "forgot" => "https://runlight.sh/docs/ruby/#forgotten-passwords",
        }
        web["setupWhere"] = options["setupWhere"] unless options["setupWhere"].nil?
        @web = Accounts::Web.new(web)
        @accounts = @web.accounts

        cron_secret = options["cronSecret"]
        routes = {
          "basePath" => "",
          # Without a secret of its own, the cron route is never needed: the server runs the check itself.
          "cronSecret" => cron_secret.nil? || cron_secret == "" ? Hashing.random_id(32) : cron_secret.to_s,
          "observeKey" => options["observeKey"].to_s,
          "signOut" => "/logout",
          "signIn" => "/login",
          "geoCredit" => options["geoCredit"] ? true : false,
          "accounts" => @web,
          "authorize" => lambda do |request|
            auth = request.headers.get("authorization") || ""
            given = auth.downcase.start_with?("bearer ") ? Js.trim(auth[7..]) : ""
            # A token made in Settings (rl_...) is the routes' to check, never a guess at this one.
            if !@token.nil? && given != "" && (!given.start_with?("rl_") || @token.start_with?("rl_"))
              from = rl.client_ip(request, @contexts[request] || {})
              from = "unknown" if from == ""
              unless @guessable && @guesses.blocked(from, @now.call)
                next true if Accounts::Crypto.same_text(given, @token)

                @guesses.record_failure(from, @now.call) if @guessable
              end
            end

            access = @web.access(request)
            # An admin kept to one site has full access to it, but must not choose the address every email links to.
            learn_host(request) if access == true && @web.signed_in(request)&.[]("site").nil?
            access
          end,
          "ownHosts" => -> { known_hosts },
        }
        routes["origin"] = @public_url.origin unless @public_url.nil?
        @routes = rl.routes(routes)
        # A link at one of the server's own paths would open at /go/<slug> and never on a link domain, where the
        # server's page answers first, so no new link takes one.
        rl.links.reserved = SERVER_PATHS.map { |path| path[1..] }.freeze
        # With no proxy in front, nothing else would compress the tracker and the dashboard.
        @compress = Compress.new
      end

      # The answer to one request, gzipped where Compress allows it. context: { "ip" => the client's address }.
      def handle(request, context = {})
        @compress.call(request, answer(request, context))
      end

      # The Rack entry point: answers the request, then does the work left after answering (a retention change's
      # deletions) once the server has sent the answer. Bodies past the limits the Node server keeps get a 413.
      def call(env)
        limit = Http::Request.limit_for("#{env["SCRIPT_NAME"]}#{env["PATH_INFO"]}")
        method = env["REQUEST_METHOD"].to_s.upcase
        unless %w[GET HEAD].include?(method)
          text = Http::Request.read_capped(env, limit)
          return [413, { "content-type" => "application/json" }, [TOO_LARGE]] if text.nil?

          env["rack.input"] = StringIO.new(text)
        end
        request = Http::Request.from_rack(env)
        status, headers, body = handle(request, { "ip" => request.remote_address }).to_rack
        body = [] if method == "HEAD"
        [status, headers, Finished.new(body, -> { idle })]
      end

      # Starts the scheduled work in a thread of its own: now, then every five minutes. A run that starts while
      # another process (`runlight cron`, or another worker) is still going leaves it to that one.
      def schedule(config, every = EVERY)
        @schedule ||= Thread.new do
          Thread.current.name = "runlight-schedule"
          loop do
            tick(config)
            sleep(every)
          end
        end
      end

      # Stops the schedule, for a server shutting down.
      def stop
        @schedule&.kill
        @schedule = nil
      end

      # The scheduled work: salts, email reports that are due, retention, and rollups.
      def check
        result = @runlight.check
        @runlight.idle
        result
      end

      private

      # The answer to one request, as the server's pages and the routes give it.
      def answer(request, context)
        path = Http::Url.new(request.url).pathname
        @contexts[request] = context
        begin
          # A domain pointed at this server for short links answers at its root, with links one segment deep. The
          # server's own pages and its public address never answer as links, and "/" stays the dashboard for someone
          # signed in, so a link domain added on the dashboard's own name can always be removed again. /go/:slug is
          # the server's own link path, which a link domain answers as a path with no link (a 404), as every adapter
          # does.
          own = request.method == "GET" && path.match?(%r{\A/go/[^/]+/?\z})
          linkable = path == Core::LINK_DOMAIN_CHECK || own ||
                     (path.match?(%r{\A/[^/]*\z}) && !SERVER_PATHS.include?(path) &&
                      !(path == "/" && !@web.signed_in(request).nil?))
          if linkable && !(!@public_host.nil? && host_of(request) == @public_host)
            linked = @runlight.link_domain_response(request, context)
            return linked unless linked.nil?
          end
          if path == "/healthz"
            return Http::Response.new("ok", status: 200, headers: { "content-type" => "text/plain", "cache-control" => "no-store" })
          end
          return @runlight.link_handler.call(request, context) if own

          # Everything else, the sign-in pages and People included, is the routes'.
          @routes.handle(request, context)
        rescue StandardError => e
          warn "Runlight: #{e.message}"
          Routes.coded("Internal error", "internal", 500)
        end
      end

      # One run of the schedule, as `runlight cron` runs it, with whatever goes wrong said and left for next time.
      def tick(config)
        lock = begin
          File.open("#{config.data_dir}/cron.lock", File::RDWR | File::CREAT, 0o600)
        rescue SystemCallError
          nil
        end
        begin
          if lock.nil? || lock.flock(File::LOCK_EX | File::LOCK_NB)
            begin
              check
              # The setup link is no use once someone has an account.
              FileUtils.rm_f(config.setup_file) if File.file?(config.setup_file) && @accounts.count.positive?
            rescue StandardError => e
              warn "Runlight: the scheduled check failed: #{e.message}"
            end
            begin
              config.db_ip&.refresh(@now.call)
            rescue StandardError => e
              warn "Runlight: could not refresh location data: #{e.message}"
            end
          end
        ensure
          lock&.close
        end
        # Another process may have downloaded the release this one reads.
        config.db_ip&.load_newest
      rescue StandardError => e
        warn "Runlight: the scheduled check failed: #{e.message}"
      end

      def idle
        @runlight.idle
      rescue StandardError => e
        warn "Runlight: #{e.message}"
      end

      # The name a request came in on, read as link domains read it: a proxy's X-Forwarded-Host only where the
      # library believes a proxy's headers at all, so a client that reaches the server straight from the internet
      # cannot name the host itself.
      def host_of(request)
        forwarded = @runlight.forwarded_host(request, @contexts[request] || {})
        Routes.host_name(forwarded || request.headers.get("host") || Http::Url.new(request.url).host)
      end

      def saved_hosts
        @runlight.init
        begin
          saved = Json.decode(@store.setting("server-hosts") || "[]")
        rescue StandardError
          return []
        end
        saved.is_a?(Array) ? saved.grep(String) : []
      end

      # The names the owner and admins signed in from, kept in the database, so a link domain can never be one of
      # them even when whoever adds it picks another Host header.
      def known_hosts
        @own_hosts ||= saved_hosts
      end

      # Only the owner and admins teach the server its names, and only one who can see every site, since anyone
      # else could fill the list with made-up ones, and without RUNLIGHT_URL the first name is where invitations and
      # sign-in links point. Only real domain names. Names that are already link domains are left out.
      def learn_host(request)
        host = host_of(request)
        known = known_hosts
        return if !host.match?(Routes::DOMAIN_NAME) || known.include?(host) || known.length >= MAX_OWN_HOSTS
        return if @store.link_domains.any? { |domain| domain["domain"] == host }

        known = known.dup
        # Another process may have saved names since this one read them.
        saved_hosts.each { |saved| known << saved unless known.include?(saved) }
        known << host
        @own_hosts = known.first(MAX_OWN_HOSTS)
        @store.set_setting("server-hosts", Json.encode(@own_hosts))
      end

      # A Rack body that runs a block once the server has sent it and closes it.
      class Finished
        def initialize(body, after)
          @body = body
          @after = after
        end

        def each(&block)
          @body.each(&block)
        end

        def close
          @body.close if @body.respond_to?(:close)
        ensure
          @after.call
        end
      end
      private_constant :Finished
    end
  end
end
