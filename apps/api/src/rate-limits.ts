import rateLimit from "@fastify/rate-limit";
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from "fastify";
import { AppError } from "./errors.js";

/**
 * Rate limits (PRD NFR-08, docs/API.md "Rate limits"). Counters live in memory, which is
 * enough for the single Render instance; a restart resets them.
 */
export const RATE_LIMITS = {
  /** Sign-up and sign-in attempts per visitor. */
  authPerVisitor: { max: 5, windowMs: 60_000 },
  /** Session refreshes per visitor: every page load in a signed-in tab makes one. */
  refreshPerVisitor: { max: 30, windowMs: 60_000 },
  /**
   * All auth requests per connecting address. Through the web app that's one of Vercel's
   * servers, shared by every visitor, hence the higher number. It caps a caller that skips
   * the web app and forges the Forwarded header to look like many visitors.
   */
  authPerConnection: { max: 60, windowMs: 60_000 },
  /** Sign-in attempts per account, whoever makes them: guessing one password stays slow. */
  loginPerEmail: { max: 10, windowMs: 15 * 60_000 },
  /** Changes per signed-in user, across every POST, PATCH and DELETE. */
  writesPerUser: { max: 60, windowMs: 60_000 },
} as const;

type Limit = { max: number; windowMs: number };
type KeyFn = (request: FastifyRequest) => string | null;
type Check = { name: string; limit: Limit; key: KeyFn };

/**
 * The address that connected to Render. Render sits behind Cloudflare, which sets
 * CF-Connecting-IP and refuses requests that send their own, so it can't be forged.
 * Locally and in tests there is no Cloudflare, so the socket address is used.
 */
export function connectingIp(request: FastifyRequest): string {
  const header = request.headers["cf-connecting-ip"];
  return (typeof header === "string" && header.trim()) || request.socket.remoteAddress || "unknown";
}

/**
 * The person's address. The web app's rewrite on Vercel adds `Forwarded: for=<visitor>` and
 * ignores one sent by the browser. X-Forwarded-For isn't used: Vercel passes a forged one on.
 * A caller that skips the web app can forge Forwarded, which `authPerConnection` caps.
 */
export function visitorIp(request: FastifyRequest): string {
  const header = request.headers.forwarded;
  const match =
    typeof header === "string" ? /(?:^|[;,\s])for="?\[?([^\]";,\s]+)/i.exec(header) : null;
  return match?.[1] ?? connectingIp(request);
}

function emailFrom(request: FastifyRequest): string | null {
  const body = request.body as { email?: unknown } | undefined;
  return typeof body?.email === "string" && body.email.trim()
    ? body.email.trim().toLowerCase()
    : null;
}

export type RateLimiter = {
  signup: preHandlerAsyncHookHandler;
  login: preHandlerAsyncHookHandler;
  refresh: preHandlerAsyncHookHandler;
  /** For the signed-in scope: limits every request that isn't a GET. Needs request.userId. */
  writes: preHandlerAsyncHookHandler;
};

const noop: preHandlerAsyncHookHandler = async () => {};

/** Registers the plugin and returns the hooks the routes use. Disabled, every hook is a no-op. */
export function createRateLimiter(app: FastifyInstance, enabled: boolean): RateLimiter {
  if (!enabled) return { signup: noop, login: noop, refresh: noop, writes: noop };

  void app.register(rateLimit, { global: false });
  const counters = new Map<string, ReturnType<FastifyInstance["createRateLimit"]>>();

  function counterFor({ name, limit, key }: Check) {
    // Created on first use: the plugin's decorator exists once the app is ready.
    let counter = counters.get(name);
    if (!counter) {
      counter = app.createRateLimit({
        max: limit.max,
        timeWindow: limit.windowMs,
        keyGenerator: (req: FastifyRequest) => `${name}:${key(req) ?? ""}`,
      });
      counters.set(name, counter);
    }
    return counter;
  }

  function hook(checks: Check[]): preHandlerAsyncHookHandler {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      for (const check of checks) {
        if (check.key(request) === null) continue;
        const result = await counterFor(check)(request);
        if (!result.isAllowed && result.isExceeded) {
          void reply.header("retry-after", String(result.ttlInSeconds));
          throw new AppError(
            429,
            "rate_limited",
            `Too many requests. Try again in ${result.ttlInSeconds} seconds.`,
            { retryAfter: result.ttlInSeconds },
          );
        }
      }
    };
  }
  const perConnection: Check = {
    name: "auth-connection",
    limit: RATE_LIMITS.authPerConnection,
    key: connectingIp,
  };
  const perVisitor: Check = {
    name: "auth-visitor",
    limit: RATE_LIMITS.authPerVisitor,
    key: visitorIp,
  };

  return {
    signup: hook([perConnection, perVisitor]),
    login: hook([
      perConnection,
      perVisitor,
      { name: "login-email", limit: RATE_LIMITS.loginPerEmail, key: emailFrom },
    ]),
    refresh: hook([
      perConnection,
      { name: "refresh-visitor", limit: RATE_LIMITS.refreshPerVisitor, key: visitorIp },
    ]),
    writes: hook([
      {
        name: "writes-user",
        limit: RATE_LIMITS.writesPerUser,
        key: (request) => (request.method === "GET" || !request.userId ? null : request.userId),
      },
    ]),
  };
}
