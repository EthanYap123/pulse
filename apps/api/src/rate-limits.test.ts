import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { connectingIp, visitorIp } from "./rate-limits.js";

function request(headers: Record<string, string>, socket = "127.0.0.1") {
  return { headers, socket: { remoteAddress: socket } } as unknown as FastifyRequest;
}

// Header shapes measured on staging (docs/API.md, "Rate limits").
describe("client addresses", () => {
  it("uses Cloudflare's connecting address, and the socket without Cloudflare", () => {
    expect(connectingIp(request({ "cf-connecting-ip": "198.51.100.4" }))).toBe("198.51.100.4");
    expect(connectingIp(request({}))).toBe("127.0.0.1");
  });

  it("takes the visitor from Forwarded, which Vercel's rewrite sets", () => {
    const req = request({
      "cf-connecting-ip": "13.212.0.1",
      forwarded: "for=198.51.100.7;host=api.example;proto=https",
      // Vercel passes a forged X-Forwarded-For through, so it's ignored.
      "x-forwarded-for": "203.0.113.9, 13.212.0.1",
    });
    expect(visitorIp(req)).toBe("198.51.100.7");
  });

  it("reads quoted IPv6 visitors", () => {
    expect(visitorIp(request({ forwarded: 'for="[2001:db8::1]:4711";proto=https' }))).toBe(
      "2001:db8::1",
    );
  });

  it("falls back to the connecting address without Forwarded", () => {
    expect(visitorIp(request({ "cf-connecting-ip": "198.51.100.4" }))).toBe("198.51.100.4");
  });
});
