import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { RATE_LIMITS } from "../src/rate-limits.js";
import { testConfig } from "./helpers/config.js";
import { fakeLookup } from "./helpers/dns.js";
import { createTestPrisma, resetDb } from "./helpers/db.js";

const prisma = createTestPrisma();
let app = buildApp({ prisma, config: { ...testConfig, rateLimits: true }, lookupHost: fakeLookup });
const PASSWORD = "correct horse battery";

beforeAll(async () => {
  await app.ready();
});

beforeEach(async () => {
  await resetDb(prisma);
  // A fresh app is a fresh set of counters.
  await app.close();
  app = buildApp({ prisma, config: { ...testConfig, rateLimits: true }, lookupHost: fakeLookup });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

/** A request through the web app: Cloudflare sees Vercel, Vercel names the visitor. */
const viaWebApp = (visitor: string, vercel = "13.212.0.1") => ({
  "cf-connecting-ip": vercel,
  forwarded: `for=${visitor};proto=https`,
});

function post(
  url: string,
  payload?: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url, ...(payload ? { payload } : {}), headers });
}

const login = (email: string, headers?: Record<string, string>) =>
  post("/v1/auth/login", { email, password: "wrong password" }, headers);

function expectLimited(res: LightMyRequestResponse) {
  expect(res.statusCode).toBe(429);
  expect(res.json()).toMatchObject({ code: "rate_limited", status: 429 });
  expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
}

describe("auth rate limits", () => {
  it("allows 5 sign-ins a minute per visitor, then answers 429 with Retry-After", async () => {
    const { max } = RATE_LIMITS.authPerVisitor;
    for (let i = 0; i < max; i++) {
      expect((await login(`user${i}@example.com`, viaWebApp("198.51.100.1"))).statusCode).toBe(401);
    }
    expectLimited(await login("another@example.com", viaWebApp("198.51.100.1")));
    // Another visitor behind the same Vercel server is unaffected.
    expect((await login("another@example.com", viaWebApp("198.51.100.2"))).statusCode).toBe(401);
  });

  it("counts sign-ups too", async () => {
    for (let i = 0; i < RATE_LIMITS.authPerVisitor.max; i++) {
      const res = await post("/v1/auth/signup", {
        email: `new${i}@example.com`,
        password: PASSWORD,
      });
      expect(res.statusCode).toBe(201);
    }
    expectLimited(await post("/v1/auth/signup", { email: "new9@example.com", password: PASSWORD }));
  });

  it("limits guesses at one account from any number of visitors", async () => {
    const { max } = RATE_LIMITS.loginPerEmail;
    for (let i = 0; i < max; i++) {
      expect((await login("target@example.com", viaWebApp(`198.51.100.${i + 1}`))).statusCode).toBe(
        401,
      );
    }
    expectLimited(await login("Target@Example.com", viaWebApp("198.51.100.200")));
  });

  it("caps a caller that forges Forwarded to look like many visitors", async () => {
    const { max } = RATE_LIMITS.authPerConnection;
    for (let i = 0; i < max; i++) {
      const res = await login(`spoof${i}@example.com`, viaWebApp(`203.0.113.${i}`, "192.0.2.50"));
      expect(res.statusCode).toBe(401);
    }
    expectLimited(await login("spoof-last@example.com", viaWebApp("203.0.113.250", "192.0.2.50")));
  });

  it("gives refresh its own, larger allowance", async () => {
    for (let i = 0; i < RATE_LIMITS.authPerVisitor.max + 1; i++) {
      expect((await post("/v1/auth/refresh", undefined)).statusCode).toBe(401);
    }
  });
});

describe("write rate limits", () => {
  it("allows 60 changes a minute per user, and reads are never limited", async () => {
    const signup = await post("/v1/auth/signup", { email: "busy@example.com", password: PASSWORD });
    const { accessToken } = signup.json<{ accessToken: string }>();
    const auth = { authorization: `Bearer ${accessToken}` };
    const created = await app.inject({
      method: "POST",
      url: "/v1/projects",
      headers: auth,
      payload: { name: "Busy", slug: "busy" },
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();

    // The create above was the first change.
    for (let i = 1; i < RATE_LIMITS.writesPerUser.max; i++) {
      const res = await app.inject({
        method: "PATCH",
        url: `/v1/projects/${id}`,
        headers: auth,
        payload: { name: `Busy ${i}` },
      });
      expect(res.statusCode).toBe(200);
    }
    const limited = await app.inject({
      method: "PATCH",
      url: `/v1/projects/${id}`,
      headers: auth,
      payload: { name: "Too busy" },
    });
    expectLimited(limited);
    expect(
      (await app.inject({ method: "GET", url: "/v1/projects", headers: auth })).statusCode,
    ).toBe(200);
  });
});
