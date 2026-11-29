defmodule Runlight.ShortSecretTest do
  @moduledoc "The SDK's short-secret.test.ts: a secret or token short enough to guess is warned about once each."
  # Not async: each warning is said once a VM, so no other test may say it while this one listens.
  use ExUnit.Case, async: false

  import ExUnit.CaptureLog

  alias Runlight.Http.Request
  alias Runlight.Test.Stores

  defp rl(secret) do
    {store, cleanup} = Stores.store(:sqlite)
    on_exit(cleanup)
    rl = Runlight.new(store: store, site: [hostnames: ["example.com"]], secret: secret)
    Runlight.init(rl)
    rl
  end

  test "a secret or token short enough to guess is warned about once each, and Runlight still runs" do
    for name <- [:secret, :token], do: :persistent_term.erase({Runlight, :warned_short, name})

    long =
      capture_log(fn ->
        Runlight.routes(rl(String.duplicate("s", 32)), token: String.duplicate("t", 32))
      end)

    refute long =~ "characters long", "32 characters is long enough"

    {routes, said} =
      with_log(fn ->
        routes = Runlight.routes(rl(String.duplicate("s", 31)), token: "short")
        Runlight.routes(rl("tiny"), token: "tiny")
        routes
      end)

    lines = said |> String.split("\n") |> Enum.filter(&(&1 =~ "characters long"))
    assert length(lines) == 2, "once for the secret and once for the token, however many are made"
    assert Enum.at(lines, 0) =~ "the secret is only 31 characters long"
    assert Enum.at(lines, 1) =~ "the token is only 5 characters long"
    assert Enum.all?(lines, &(&1 =~ "openssl rand -hex 32"))
    refute Enum.any?(lines, &(&1 =~ "short" or &1 =~ String.duplicate("s", 31))), "never the value itself"

    answer =
      Runlight.Routes.handle(
        routes,
        Request.new("https://example.com/runlight/api/sites", headers: [{"authorization", "Bearer short"}])
      )

    assert answer.status == 200
  end
end
