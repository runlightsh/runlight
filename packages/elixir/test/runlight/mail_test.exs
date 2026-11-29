defmodule Runlight.MailTest do
  @moduledoc """
  The SDK's mail.test.ts, and the mail parts of the outbound fixture
  (scripts/php-fixtures-outbound.mts): every service sends the TypeScript
  SDK's exact requests, SigV4 signs as AWS and the SDK do, MIME is written
  the same, and an SMTP server hears the same conversation.
  """
  use ExUnit.Case, async: true

  alias Runlight.Crypto
  alias Runlight.Http.Request
  alias Runlight.Http.Response
  alias Runlight.JS
  alias Runlight.JS.Object
  alias Runlight.Mail
  alias Runlight.Mail.Ses
  alias Runlight.Mail.Smtp
  alias Runlight.MailError
  alias Runlight.Test.FakeFetcher
  alias Runlight.Test.Fixtures
  alias Runlight.Test.SmtpServer
  alias Runlight.Test.Stores

  @message %{
    to: "jon@example.com",
    from: "reports@example.com",
    from_name: "Runlight",
    subject: "Hello",
    html: "<p>Hi</p>",
    text: "Hi",
    headers: [{"List-Unsubscribe", "<https://x/u>"}]
  }

  setup_all do
    {:ok, fixture: Fixtures.php("outbound.json")}
  end

  defp message(%Object{} = m) do
    %{
      to: m["to"],
      from: m["from"],
      from_name: m["fromName"],
      subject: m["subject"],
      html: m["html"],
      text: m["text"],
      headers: if(m["headers"], do: Object.to_list(m["headers"]), else: nil)
    }
  end

  # Records every request, its headers sorted by name as iterating Fetch Headers gives them.
  defp recorder(answer) do
    me = self()

    fn url, opts ->
      headers = opts |> Keyword.get(:headers, []) |> Enum.map(fn {k, v} -> {String.downcase(k), v} end) |> Enum.sort()

      send(
        me,
        {:request,
         JS.obj(
           method: Keyword.get(opts, :method, "GET"),
           url: url,
           headers: JS.obj(headers),
           body: Keyword.get(opts, :body, "")
         )}
      )

      answer.()
    end
  end

  defp requests(acc \\ []) do
    receive do
      {:request, r} -> requests(acc ++ [r])
    after
      0 -> acc
    end
  end

  # JSON with every object's keys sorted, as deepEqual compares them.
  defp canon(v), do: JS.stringify(sorted(v))

  defp sorted(%Object{} = o),
    do: o |> Object.to_list() |> Enum.sort() |> Enum.map(fn {k, v} -> {k, sorted(v)} end) |> Object.new()

  defp sorted(l) when is_list(l), do: Enum.map(l, &sorted/1)
  defp sorted(v), do: v

  defp uuids do
    counter = :counters.new(1, [])

    fn ->
      :counters.add(counter, 1, 1)
      "00000000-0000-4000-8000-" <> String.pad_leading(Integer.to_string(:counters.get(counter, 1)), 12, "0")
    end
  end

  test "keys sealed by TypeScript open here, and only with the same secret", %{fixture: f} do
    for c <- f["sealed"] do
      assert Crypto.unseal(c["sealed"], c["secret"]) == c["value"]
      assert Crypto.unseal(c["sealed"], c["secret"] <> "!") == nil
      # A key that does not open (an IV under 12 bytes) has no value to seal again.
      if c["value"] != nil, do: assert(Crypto.unseal(Crypto.seal(c["value"], c["secret"]), c["secret"]) == c["value"])
    end

    assert Crypto.unseal(Crypto.seal("x", nil), nil) == "x"
    assert Crypto.unseal("v1:AAAA:AAAA", "server secret") == nil
    assert Crypto.unseal("v2:a:b", "server secret") == nil
  end

  test "SigV4 matches AWS's published example and the SDK", %{fixture: f} do
    headers =
      Ses.sign_v4(%{
        method: "GET",
        url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
        body: "",
        region: "us-east-1",
        service: "iam",
        access_key_id: "AKIDEXAMPLE",
        secret_access_key: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
        now: 1_440_938_160_000,
        headers: [{"content-type", "application/x-www-form-urlencoded; charset=utf-8"}]
      })

    assert List.keyfind(headers, "authorization", 0) ==
             {"authorization",
              "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7"}

    for c <- f["signatures"] do
      i = c["input"]

      got =
        Ses.sign_v4(%{
          method: i["method"],
          url: i["url"],
          body: i["body"],
          region: i["region"],
          service: i["service"],
          access_key_id: i["accessKeyId"],
          secret_access_key: i["secretAccessKey"],
          now: i["now"],
          headers: Object.to_list(i["headers"])
        })

      assert JS.obj(got) == c["headers"], i["url"]
    end
  end

  test "every service sends the TypeScript requests exactly", %{fixture: f} do
    for {c, i} <- Enum.with_index(f["mail"]) do
      answer = c["answer"]

      fetch =
        recorder(fn ->
          if answer == "unreachable",
            do: {:error, %RuntimeError{message: "fetch failed"}},
            else: {:ok, %Response{status: answer["status"], body: answer["body"]}}
        end)

      error =
        try do
          Mail.deliver(fetch, c["config"], message(c["message"]), now: f["now"])
          nil
        rescue
          e in MailError -> JS.obj(message: e.message, code: e.code, params: JS.obj(e.params))
        end

      label = "case #{i}: #{JS.stringify(c["config"])}"
      assert JS.stringify(requests()) == JS.stringify(c["requests"]), label
      assert canon(error) == canon(c["error"]), label
    end
  end

  test "each service gets the request it documents" do
    ok = fn -> {:ok, %Response{status: 200, body: "{}"}} end
    Mail.deliver(recorder(ok), JS.obj(service: "resend", apiKey: "re_1"), @message)
    [r] = requests()
    assert r["url"] == "https://api.resend.com/emails"
    assert r["headers"]["authorization"] == "Bearer re_1"
    assert JS.parse!(r["body"])["from"] == "Runlight <reports@example.com>"

    Mail.deliver(recorder(ok), JS.obj(service: "webhook", url: "https://hooks.example.com/mail", secret: "s"), @message)
    [r] = requests()
    assert r["headers"]["x-runlight-signature"] =~ ~r/\Asha256=[a-f0-9]{64}\z/

    refused = fn -> {:ok, %Response{status: 401, body: "nope"}} end

    assert_raise MailError, ~r/api.sendgrid.com answered 401/, fn ->
      Mail.deliver(recorder(refused), JS.obj(service: "sendgrid", apiKey: "bad"), @message)
    end

    assert_raise MailError, ~r/must use https/, fn ->
      Mail.deliver(recorder(refused), JS.obj(service: "webhook", url: "http://example.com/x"), @message)
    end

    assert_raise MailError, ~r/Enter the api key/, fn ->
      Mail.deliver(recorder(refused), JS.obj(service: "resend"), @message)
    end

    assert hd(Mail.services())["id"] == "ses"

    assert %MailError{code: "mail_failed", params: %{"detail" => "Something"}} =
             MailError.exception(message: "Something")
  end

  test "service messages match TypeScript", %{fixture: f} do
    for c <- f["replies"], do: assert(Mail.service_message(c["reply"]) == c["message"], c["reply"])
  end

  test "MIME matches TypeScript", %{fixture: f} do
    for c <- f["mimes"] do
      assert Smtp.mime(message(c["message"]), c["from"], c["now"], uuids()) == c["mime"]
    end

    raw = Smtp.mime(%{@message | subject: "Café report"}, "Runlight <reports@example.com>")
    assert raw =~ ~r/Subject: =\?UTF-8\?B\?/
    assert raw =~ ~r/boundary="rl-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"/
  end

  test "SMTP has the TypeScript conversation", %{fixture: f} do
    {port, pid} = SmtpServer.start()

    for c <- f["smtp"] do
      config =
        c["config"]
        |> Object.put("service", "smtp")
        |> Object.put("host", "127.0.0.1")
        |> Object.put("port", Integer.to_string(port))

      error =
        try do
          Smtp.send(config, message(c["message"]), c["from"], 60_000, now: f["now"], uuid: uuids())
          nil
        rescue
          e in MailError -> JS.obj(message: e.message, code: e.code, params: JS.obj(e.params))
        end

      assert canon(error) == canon(c["error"])
      assert SmtpServer.conversation().received == c["received"]
    end

    SmtpServer.stop(pid)
  end

  test "SMTP through the transports sends too" do
    {port, pid} = SmtpServer.start()

    Mail.deliver(
      fn _, _ -> raise "no fetch" end,
      JS.obj(service: "smtp", host: "127.0.0.1", port: "#{port}", security: "none"),
      @message
    )

    assert SmtpServer.conversation().received =~ "From: Runlight <reports@example.com>\r\n"
    SmtpServer.stop(pid)
  end

  test "an SMTP server that trickles is cut off at the deadline" do
    {port, pid} = SmtpServer.start(:trickle)
    started = System.monotonic_time(:millisecond)

    error =
      assert_raise MailError, fn ->
        Smtp.send(
          JS.obj(service: "smtp", host: "127.0.0.1", port: "#{port}", security: "none"),
          @message,
          "reports@example.com",
          600
        )
      end

    assert error.code == "mail_slow"
    assert error.params == %{"host" => "127.0.0.1:#{port}"}
    assert error.message == "SMTP: 127.0.0.1:#{port} took longer than 1 s"
    assert System.monotonic_time(:millisecond) - started < 2000
    # The deadline is the line above; this only waits for the server to see the connection closed, which a busy
    # machine can take a while to schedule.
    assert SmtpServer.conversation().closed
    SmtpServer.stop(pid)
  end

  test "SMTP: never a link-local or metadata address, and something that is not a mail server is not quoted" do
    for host <- ["169.254.169.254", "[fd00:ec2::254]"] do
      error =
        assert_raise MailError, fn ->
          Smtp.send(JS.obj(service: "smtp", host: host, port: "25", security: "none"), @message, "reports@example.com")
        end

      assert error.code == "address_refused", host
    end

    {store, cleanup} = Runlight.Test.Stores.store(:sqlite)
    on_exit(cleanup)
    rl = Runlight.new(store: store, secret: String.duplicate("s", 64))
    Runlight.init(rl)

    error =
      assert_raise MailError, fn ->
        Runlight.save_mail_settings(
          rl,
          JS.obj(
            service: "smtp",
            host: "metadata.google.internal",
            port: "587",
            security: "starttls",
            from: "a@example.com"
          )
        )
      end

    assert error.code == "address_refused"

    {:ok, listen} = :gen_tcp.listen(0, [:binary, ip: {127, 0, 0, 1}, active: false, reuseaddr: true])
    {:ok, port} = :inet.port(listen)

    server =
      Task.async(fn ->
        {:ok, socket} = :gen_tcp.accept(listen, 5000)
        :gen_tcp.send(socket, "HTTP/1.1 400 Bad Request\r\nsecret: internal\r\n\r\n")
        :gen_tcp.close(socket)
      end)

    error =
      assert_raise MailError, fn ->
        Smtp.send(
          JS.obj(service: "smtp", host: "127.0.0.1", port: "#{port}", security: "none"),
          @message,
          "reports@example.com"
        )
      end

    Task.await(server)
    :gen_tcp.close(listen)
    assert error.message =~ "did not answer as a mail server does"
    refute error.message =~ ~r/internal|HTTP/
  end

  test "SMTP that cannot connect says so" do
    {:ok, probe} = :gen_tcp.listen(0, ip: {127, 0, 0, 1})
    {:ok, port} = :inet.port(probe)
    :gen_tcp.close(probe)

    error =
      assert_raise MailError, fn ->
        Smtp.send(
          JS.obj(service: "smtp", host: "127.0.0.1", port: "#{port}", security: "none"),
          @message,
          "reports@example.com"
        )
      end

    assert error.code == "mail_unreachable"
    assert List.keyfind(error.params, "host", 0) == {"host", "127.0.0.1:#{port}"}
    assert String.starts_with?(error.message, "SMTP: could not connect to 127.0.0.1:#{port}: ")
  end

  test "the app's own mailer sends until a service saved in the dashboard takes its place" do
    {store, cleanup} = Stores.store(:sqlite)
    on_exit(cleanup)
    {:ok, clock} = Agent.start_link(fn -> JS.date_utc(2026, 9, 5, 12) end)
    {:ok, sent} = Agent.start_link(fn -> [] end)
    {:ok, fail} = Agent.start_link(fn -> "" end)
    {fetcher, requests} = FakeFetcher.new(fn _, _ -> {:ok, Response.new("{}")} end)

    send_app = fn m ->
      case Agent.get(fail, & &1) do
        "" -> Agent.update(sent, &(&1 ++ [m]))
        reason -> raise reason
      end
    end

    rl =
      Runlight.new(
        store: store,
        site: [name: "Example", hostnames: ["example.com"]],
        now: fn -> Agent.get(clock, & &1) end,
        fetcher: fetcher,
        mail: [from: "site@example.com", from_name: "Example", via: "WordPress (WP Mail SMTP)", send: send_app]
      )

    routes = Runlight.routes(rl, token: "t")

    call = fn method, path, body ->
      answer =
        Runlight.Routes.handle(
          routes,
          Request.new("https://stats.example.com/runlight#{path}",
            method: method,
            headers: [{"authorization", "Bearer t"}, {"content-type", "application/json"}],
            body: if(body, do: Jason.encode!(body), else: "")
          )
        )

      {answer.status, Jason.decode!(answer.body)}
    end

    sent_list = fn -> Agent.get(sent, & &1) end

    {200, app} = call.("GET", "/api/mail", nil)

    assert Map.take(app, ~w(source service from fromName fields saved app)) == %{
             "source" => "app",
             "service" => "",
             "from" => "site@example.com",
             "fromName" => "Example",
             "fields" => %{},
             "saved" => [],
             "app" => %{
               "via" => "WordPress (WP Mail SMTP)",
               "from" => "site@example.com",
               "fromName" => "Example",
               "replaced" => false
             }
           }

    assert {200, _} = call.("POST", "/api/mail/test", %{to: "jon@example.com"})
    assert [first] = sent_list.()
    assert {first.to, first.from, first.from_name} == {"jon@example.com", "site@example.com", "Example"}
    assert first.text =~ "WordPress (WP Mail SMTP)", "the test names the app's mailer"

    # Reports go through it too, with the unsubscribe headers.
    assert {201, _} = call.("POST", "/api/reports", %{email: "jon@example.com", frequency: "weekly"})
    Agent.update(clock, &(&1 + 7 * 86_400_000))
    assert Runlight.send_reports(rl) == %{sent: 1, failed: 0}
    headers = Map.new(Enum.at(sent_list.(), 1).headers)
    assert headers["List-Unsubscribe"] =~ ~r"\A<https://stats\.example\.com/runlight/unsubscribe/[a-f0-9]{32}>\z"
    assert headers["List-Unsubscribe-Post"] == "List-Unsubscribe=One-Click"

    # A failure comes back as a mail error naming the mailer.
    Agent.update(fail, fn _ -> "SMTP connect() failed" end)

    assert call.("POST", "/api/mail/test", %{to: "jon@example.com"}) ==
             {400,
              %{
                "error" => "WordPress (WP Mail SMTP) could not send it: SMTP connect() failed",
                "code" => "mail_app_failed",
                "params" => %{"via" => "WordPress (WP Mail SMTP)", "detail" => "SMTP connect() failed"}
              }}

    Agent.update(fail, fn _ -> "" end)

    # A service saved in the dashboard takes its place.
    assert {200, _} =
             call.("PUT", "/api/mail", %{service: "resend", apiKey: "re_live_key", from: "reports@example.com"})

    {200, replaced} = call.("GET", "/api/mail", nil)

    assert {replaced["source"], replaced["service"], replaced["from"], replaced["app"]} ==
             {"dashboard", "resend", "reports@example.com",
              %{
                "via" => "WordPress (WP Mail SMTP)",
                "from" => "site@example.com",
                "fromName" => "Example",
                "replaced" => true
              }}

    assert {200, _} = call.("POST", "/api/mail/test", %{to: "jon@example.com"})
    assert length(FakeFetcher.requests(requests)) == 1, "through the saved service"
    assert length(sent_list.()) == 2, "and not the app's mailer"

    # Removing it goes back to the app's mailer.
    assert {200, _} = call.("DELETE", "/api/mail", nil)
    assert {200, %{"source" => "app"}} = call.("GET", "/api/mail", nil)
    assert {200, _} = call.("POST", "/api/mail/test", %{to: "jon@example.com"})
    assert length(sent_list.()) == 3
  end

  test "the app's mailer needs a from address, and without one the answer has no app" do
    {store, cleanup} = Stores.store(:sqlite)
    on_exit(cleanup)

    assert_raise ArgumentError, ~r/from address/, fn ->
      Runlight.new(store: store, mail: [from: "", via: "Drupal", send: fn _ -> :ok end])
    end

    rl = Runlight.new(store: store)

    answer =
      Runlight.Routes.handle(
        Runlight.routes(rl, token: "t"),
        Request.new("https://stats.example.com/runlight/api/mail", headers: [{"authorization", "Bearer t"}])
      )

    answer = Jason.decode!(answer.body)
    assert answer["source"] == nil
    refute Map.has_key?(answer, "app"), "an install without an app mailer answers as before"
  end

  test "mail_services names the services Settings offers, and a saved one not offered counts as none" do
    {store, cleanup} = Stores.store(:sqlite)
    on_exit(cleanup)
    secret = String.duplicate("k", 32)

    assert_raise ArgumentError, ~s(Runlight: mail_services names "pigeon", which is not a mail service), fn ->
      Runlight.new(store: store, mail_services: ["webhook", "pigeon"])
    end

    # Saved where every service is offered, then read where Resend is not.
    everything = Runlight.new(store: store, secret: secret)
    Runlight.save_mail_settings(everything, JS.obj(service: "resend", apiKey: "re_key", from: "r@example.com"))
    assert Runlight.mail_settings(everything)["service"] == "resend"

    app = [from: "site@example.com", via: "Drupal", send: fn _ -> :ok end]
    rl = Runlight.new(store: store, secret: secret, mail: app, mail_services: ["webhook", "postmark"])
    assert Enum.map(rl.mail_services, & &1["id"]) == ["postmark", "webhook"], "in the services' own order"
    assert Runlight.mail_settings(rl)["source"] == "app", "a service not offered counts as none"
    assert Runlight.mail_settings(Runlight.new(store: store, secret: secret, mail_services: [])) == nil

    error =
      assert_raise MailError, fn ->
        Runlight.save_mail_settings(rl, JS.obj(service: "resend", apiKey: "re_key", from: "r@example.com"))
      end

    assert {error.message, error.code, error.params} ==
             {"Resend is not offered here. Pick another mail service", "mail_service", [{"service", "resend"}]}

    error = assert_raise MailError, fn -> Runlight.save_mail_settings(rl, JS.obj(service: "pigeon")) end
    assert {error.message, error.code, error.params} == {"Pick a mail service", "mail_service", %{}}

    answer =
      Runlight.Routes.handle(
        Runlight.routes(rl, token: "t"),
        Request.new("https://stats.example.com/runlight/api/mail", headers: [{"authorization", "Bearer t"}])
      )

    assert answer.body |> Jason.decode!() |> Map.fetch!("services") |> Enum.map(& &1["id"]) == ["postmark", "webhook"]
  end

  test "tests asked for at once send one, samples wait a minute per site, and a site sends at most 20 in an hour" do
    {store, cleanup} = Stores.store(:sqlite)
    on_exit(cleanup)
    {:ok, clock} = Agent.start_link(fn -> 1_791_374_400_000 end)
    {:ok, sent} = Agent.start_link(fn -> [] end)
    {:ok, fail} = Agent.start_link(fn -> "" end)

    send_app = fn m ->
      # Slow, as a real service is, so requests sent together are all waiting at once.
      Process.sleep(20)

      case Agent.get(fail, & &1) do
        "" -> Agent.update(sent, &(&1 ++ [m]))
        "exit" -> exit(:timeout)
        reason -> raise reason
      end
    end

    rl =
      Runlight.new(
        store: store,
        sites: [[id: "blog", hostnames: ["blog.example.com"]], [id: "shop", hostnames: ["shop.example.com"]]],
        now: fn -> Agent.get(clock, & &1) end,
        mail: [from: "site@example.com", via: "WordPress", send: send_app]
      )

    token = String.duplicate("t", 32)
    routes = Runlight.routes(rl, token: token, origin: "https://stats.example.com")
    tick = fn ms -> Agent.update(clock, &(&1 + ms)) end

    call = fn method, path, body ->
      answer =
        Runlight.Routes.handle(
          routes,
          Request.new("https://stats.example.com/runlight#{path}",
            method: method,
            headers: [{"authorization", "Bearer #{token}"}, {"content-type", "application/json"}],
            body: if(body, do: Jason.encode!(body), else: "")
          )
        )

      {answer.status, Jason.decode!(answer.body)}
    end

    test_mail = fn -> elem(call.("POST", "/api/mail/test", %{to: "jon@example.com"}), 0) end

    # Five tests at once: the minute is taken before the first goes out, so one is sent.
    tests = 1..5 |> Enum.map(fn _ -> Task.async(test_mail) end) |> Enum.map(&Task.await/1)
    assert Enum.sort(tests) == [200, 429, 429, 429, 429]
    assert length(Agent.get(sent, & &1)) == 1

    # A test that failed gives its minute back, so it can be tried again once the setting is fixed.
    tick.(60_000)
    Agent.update(fail, fn _ -> "SMTP connect() failed" end)
    assert test_mail.() == 400
    # So does one whose mailer exits rather than raising, as a call that timed out does, and its hour comes back too.
    Agent.update(fail, fn _ -> "exit" end)
    assert catch_exit(test_mail.()) == :timeout
    Agent.update(fail, fn _ -> "" end)
    assert test_mail.() == 200
    assert length(Agent.get(sent, & &1)) == 2

    # Samples wait a minute for the whole site, so another report, or one deleted and added again, starts no new count.
    report = fn site, email ->
      {201, %{"report" => %{"id" => id}}} =
        call.("POST", "/api/reports?site=#{site}", %{email: email, frequency: "weekly"})

      id
    end

    sample = fn site, id -> call.("POST", "/api/reports/#{id}/send?site=#{site}", nil) end

    first = report.("blog", "a@example.com")
    second = report.("blog", "b@example.com")
    assert {200, _} = sample.("blog", first)
    assert {429, %{"code" => "sample_soon"}} = sample.("blog", second)
    assert {200, _} = call.("DELETE", "/api/reports/#{first}?site=blog", nil)
    added = report.("blog", "a@example.com")
    assert {429, _} = sample.("blog", added)
    shop = report.("shop", "c@example.com")
    assert {200, _} = sample.("shop", shop), "another site has its own minute"

    # A minute apart, a site's samples still stop at 20 an hour, and the install's tests at 20 too.
    for i <- 1..19 do
      tick.(60_000)
      assert {200, _} = sample.("blog", if(rem(i, 2) == 1, do: second, else: added)), "sample #{i + 1}"
    end

    tick.(60_000)

    assert sample.("blog", second) ==
             {429,
              %{
                "error" => "20 test emails and samples went out in the last hour. Try again later.",
                "code" => "mail_hourly",
                "params" => %{"count" => "20"}
              }}

    assert {200, _} = sample.("shop", shop), "another site is not held up"

    for i <- 2..19 do
      tick.(60_000)
      assert test_mail.() == 200, "test #{i + 1}"
    end

    tick.(60_000)
    assert {429, %{"code" => "mail_hourly"}} = call.("POST", "/api/mail/test", %{to: "jon@example.com"})

    # An hour after the first ones, they can go again.
    tick.(60 * 60_000)
    assert {200, _} = sample.("blog", second)
    assert test_mail.() == 200
  end
end
