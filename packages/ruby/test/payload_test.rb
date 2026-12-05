# frozen_string_literal: true

require "test_helper"

# Replays tracker bodies through parse_payload, as the TypeScript SDK read them.
class PayloadTest < Minitest::Test
  Payload = Runlight::Payload
  Json = Runlight::Json

  def test_fixture
    fixture = Fixtures.load("payload")
    assert_equal fixture["maxBody"], Payload::MAX_BODY
    fixture["cases"].each do |c|
      payload = Payload.parse_payload(c["text"])
      unless payload.nil?
        payload["url"] = payload["url"].href
        payload["props"] = payload["props"].nil? ? nil : Json.encode(payload["props"])
      end
      assert_equal Json.encode(c["payload"]), Json.encode(payload), Fixtures.label(c["text"])
    end
  end

  def test_a_time_is_kept_rounded_up_so_it_never_grades_better_than_it_was
    # Google's lines all fall on a step, so a value just over one stays over it.
    [[0, 0], [2500, 2500], [2501, 2510], [2509.9, 2510], [4001, 4010], [201, 210], [10_000, 10_000], [10_001, 10_100]].each do |given, kept|
      assert_equal kept, Payload.round_vital(given), "#{given} ms"
    end
    # Layout shift in thousandths, worked out in whole ten-thousandths so 0.07 is 70 and not 71.
    [[0, 0], [0.07, 70], [0.1, 100], [0.1001, 101], [0.25, 250], [0.2501, 251], [1.0001, 1010], [12, 10_000]].each do |given, kept|
      assert_equal kept, Payload.round_shift(given), "CLS #{given}"
    end
  end

  def test_a_vitals_hit_needs_its_pageviews_id_and_at_least_one_sane_number
    base = { "k" => "vitals", "u" => "https://example.com/", "i" => "pv1" }
    parse = ->(body) { Payload.parse_payload(Json.encode(body)) }
    assert_equal({ "lcp" => 2510, "inp" => nil, "cls" => 70, "fcp" => nil, "ttfb" => 300 }, parse.call(base.merge("v" => { "l" => 2501, "c" => 0.07, "t" => 300 }))["vitals"])
    assert_nil parse.call(base.merge("i" => "", "v" => { "l" => 1000 })), "no pageview"
    assert_nil parse.call(base.merge("v" => {})), "nothing measured"
    assert_nil Payload.parse_payload('{"k":"vitals","u":"https://example.com/","i":"pv1","v":{"l":"1000","c":-1,"f":1e400,"t":70000}}'),
               "nothing sane: text, negative, infinite, past a minute"
    assert_nil parse.call(base.merge("v" => [1000])), "not an object"
    # Vitals sent with another kind of hit are not read.
    assert_nil parse.call({ "k" => "pageview", "u" => "https://example.com/", "i" => "pv1", "v" => { "l" => 1000 } })["vitals"]
  end

  def test_props_with_index_keys_stay_an_object
    payload = Payload.parse_payload('{"k":"event","u":"https://example.com/","n":"x","p":{"1":"b","0":"a"}}')
    assert_equal '{"0":"a","1":"b"}', Json.encode(payload["props"])
  end
end
