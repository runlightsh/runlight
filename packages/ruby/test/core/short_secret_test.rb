# frozen_string_literal: true

require "test_helper"

# short-secret.test.ts, ported: a secret or token short enough to guess is warned about once each, and Runlight
# still runs.
class CoreShortSecretTest < Minitest::Test
  Core = Runlight::Core

  # Each warning is said once a process, so whatever another test made is forgotten first.
  def setup
    Core.instance_variable_set(:@warned_short, Set.new)
  end

  def site
    { hostnames: ["example.com"] }
  end

  def test_a_secret_or_token_short_enough_to_guess_is_warned_about_once_each_and_runlight_still_runs
    routes = nil
    _, said = capture_io do
      Core.new(store: Runlight::Stores.sqlite(":memory:"), site: site, secret: "s" * 32).routes({ "token" => "t" * 32 })
    end
    assert_equal "", said, "32 characters is long enough"

    _, said = capture_io do
      routes = Core.new(store: Runlight::Stores.sqlite(":memory:"), site: site, secret: "s" * 31).routes({ "token" => "short" })
      Core.new(store: Runlight::Stores.sqlite(":memory:"), site: site, secret: "tiny").routes({ "token" => "tiny" })
    end
    lines = said.lines.map(&:chomp)
    assert_equal 2, lines.length, "once for the secret and once for the token, however many are made"
    assert_match(/the secret is only 31 characters long/, lines[0])
    assert_match(/the token is only 5 characters long/, lines[1])
    assert lines.all? { |line| line.include?("openssl rand -hex 32") }
    refute lines.any? { |line| line.include?("short") || line.include?("s" * 31) }, "never the value itself"
    answer = routes.handle(Runlight::Http::Request.new("https://example.com/runlight/api/sites", headers: { "authorization" => "Bearer short" }))
    assert_equal 200, answer.status
  end
end
