# frozen_string_literal: true

require "zlib"

module Runlight
  module Server
    # Gzips what the standalone server sends to anyone, for a server with no proxy in front to do it. Only public
    # responses: the tracker, and the dashboard's scripts, styles, and data. A page or an answer with anything
    # private in it is never compressed, so no secret is ever compressed beside text a visitor chose, which is what
    # BREACH reads secrets from. Each public response says it varies by Accept-Encoding, compressed or not,
    # so a cache in between keeps the two apart. This is the port of packages/server/src/compress.ts, and only the
    # standalone server uses it, never the routes or Rack app an app mounts.
    class Compress
      # Smaller bodies gain too little to be worth the work, and can come out larger.
      MIN_COMPRESSED = 1024
      # Compressed bodies kept, each under its validator, so the tracker and dashboard are compressed once.
      KEPT = 64

      COMPRESSIBLE = %r{\A(text/|application/(javascript|json|manifest\+json)|image/svg\+xml)}

      # Whether the request takes gzip: named, or by `*`, with a weight above zero.
      def self.accepts_gzip?(request)
        header = request.headers.get("accept-encoding")
        return false if header.nil? || header.empty?

        star = nil
        header.split(",", -1).each do |part|
          name, *params = Js.lower(Js.trim(part)).split(";", -1)
          q = params.map { |param| Js.trim(param) }.find { |param| param.start_with?("q=") }
          weight = q.nil? ? 1 : Js.number(q[2..])
          wanted = weight.to_f.finite? && weight.positive?
          return wanted if %w[gzip x-gzip].include?(name)

          star = wanted if name == "*"
        end
        star == true
      end

      def initialize
        @kept = {}
        # Puma answers from several threads.
        @lock = Mutex.new
      end

      # The response as it goes out: compressed when it is public and the request takes gzip, and otherwise as it was.
      def call(request, response)
        cache_control = response.headers.get("cache-control") || ""
        return response if !cache_control.match?(/\bpublic\b/) || cache_control.match?(/\bno-transform\b/)

        headers = response.headers.dup
        headers.append("vary", "Accept-Encoding") unless (headers.get("vary") || "").match?(/\baccept-encoding\b/i)
        type = headers.get("content-type") || ""
        if response.status != 200 || request.method != "GET" || headers.has?("content-encoding") ||
           !type.match?(COMPRESSIBLE) || !Compress.accepts_gzip?(request)
          return Http::Response.new(body_of(response), status: response.status, headers: headers)
        end

        body = response.text
        return Http::Response.new(body, status: response.status, headers: headers) if body.bytesize < MIN_COMPRESSED

        # An immutable asset is named by its content, and anything else public carries an etag that changes with it.
        etag = headers.get("etag")
        path = Http::Url.new(request.url).pathname
        key = if !etag.nil? then "#{path} #{etag}"
              elsif cache_control.match?(/\bimmutable\b/) then path
              end
        packed = key.nil? ? nil : @lock.synchronize { @kept[key] }
        if packed.nil?
          # Kept bodies are compressed once, so they take the smallest; the rest the usual level, at less cost.
          packed = Zlib.gzip(body, level: key.nil? ? Zlib::DEFAULT_COMPRESSION : Zlib::BEST_COMPRESSION).freeze
          unless key.nil?
            @lock.synchronize do
              @kept.shift if @kept.size >= KEPT && !@kept.key?(key)
              @kept[key] = packed
            end
          end
        end
        headers.set("content-encoding", "gzip")
        headers.set("content-length", packed.bytesize.to_s)
        Http::Response.new(packed, status: response.status, headers: headers)
      end

      private

      # The body to pass on unchanged: the text, or a streamed body still streamed.
      def body_of(response)
        return response.text unless response.streamed?

        ->(out) { response.each_chunk { |chunk| out << chunk } }
      end
    end
  end
end
