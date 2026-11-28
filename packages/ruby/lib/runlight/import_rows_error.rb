# frozen_string_literal: true

module Runlight
  # Why imported daily totals were refused, as a code the dashboard says in its own words.
  class ImportRowsError < RangeError
    attr_reader :code, :params

    def initialize(message, code, params = {})
      super(message)
      @code = code
      @params = params
    end
  end
end
