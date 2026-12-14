# frozen_string_literal: true

require "test_helper"

# Replays test/fixtures/intl.json, which scripts/ruby-intl.mts writes from Node's ICU: numbers, percents, one
# decimal place, money, dates, and region names as the email reports format them, in every dashboard language.
class IntlTest < Minitest::Test
  FIXTURE = Runlight::Json.decode(File.read(File.expand_path("fixtures/intl.json", __dir__)))

  def number(text)
    case text
    when "NaN" then Float::NAN
    when "Infinity" then Float::INFINITY
    when "-Infinity" then -Float::INFINITY
    else text.match?(/\A-?\d+\z/) ? Integer(text) : Float(text)
    end
  end

  def test_every_case_matches_node
    failures = []
    FIXTURE["cases"].each do |c|
      lang = c["lang"]
      got = case c["kind"]
            when "number" then Runlight::Intl.number(lang, number(c["n"]))
            when "percent" then Runlight::Intl.percent(lang, number(c["n"]))
            when "decimal" then Runlight::Intl.number(lang, number(c["n"]), 1, 1)
            when "currency"
              n = number(c["n"])
              Runlight::Intl.currency(lang, n, c["currency"], n.is_a?(Integer) ? 0 : 2)
            when "monthYear" then Runlight::Intl.month_year(lang, c["date"])
            when "shortDay" then Runlight::Intl.short_day(lang, c["date"], false)
            when "shortDayYear" then Runlight::Intl.short_day(lang, c["date"], true)
            when "region" then Runlight::Intl.region(lang, c["code"])
            end
      failures << "#{Fixtures.label(c)} gave #{got.inspect}" unless got == c["out"]
    end
    assert_empty failures, failures.first(20).join("\n")
  end

  # Dutch puts the minus between the symbol and the amount, where the other languages put it first.
  def test_dutch_writes_the_minus_after_the_symbol
    assert_equal "€\u00a0-1.234.567,89", Runlight::Intl.currency("nl", -1_234_567.891, "EUR", 2)
    assert_equal "US$\u00a0-12,50", Runlight::Intl.currency("nl", -12.5, "USD", 2)
    assert_equal "XYZ\u00a0-3", Runlight::Intl.currency("nl", -3, "XYZ", 0)
    assert_equal "€\u00a0-0", Runlight::Intl.currency("nl", -0.0, "EUR", 0)
    assert_equal "-€1,234,567.89", Runlight::Intl.currency("en", -1_234_567.891, "EUR", 2)
    assert_equal "1.234.567,891", Runlight::Intl.number("nl", 1_234_567.891)
    assert_equal "-12%", Runlight::Intl.percent("nl", -0.12)
    assert_equal "5 mrt 2026", Runlight::Intl.short_day("nl", "2026-03-05", true)
  end
end
