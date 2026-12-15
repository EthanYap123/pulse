# Architecture

**Last updated:** 2026-10-29 · Related: [PRD](PRD.md), [ERD](ERD.md), [API contract](API.md), [Costs](COSTS.md), [ADRs](adr/)

## 1. Overview

Pulse has four deployable parts and one shared package:

| Part              | Runs on                                          | Job                                                                                                             |
| ----------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `apps/web`        | Vercel (Hobby)                                   | Next.js dashboard for signed-in users and public status pages                                                   |
| `apps/api`        | Render free web service (Docker image from GHCR) | Fastify + Prisma REST API: auth, projects, monitors, channels, history                                          |
| `apps/checker`    | Cloudflare Workers + Durable Objects (Free)      | Cron-driven checks, incident detection, alerts, hourly flush and rollups, live status and status-page snapshots |
| Postgres          | Neon (Free)                                      | Source of truth for accounts, config, history and incidents                                                     |
| `packages/shared` | Imported by all three apps                       | Types, zod schemas, the check/incident state machine, uptime maths                                              |

The design rule that shapes everything: **Neon must sleep most of the time** (100 CU-hours/month, see [COSTS.md](COSTS.md)), and **public pages must not wait for Render to wake up**.

```mermaid
flowchart LR
  subgraph Users
    Owner([Owner browser])
    Visitor([Visitor browser])
  end

  subgraph Vercel
    Web["apps/web<br/>Next.js"]
  end

  subgraph Render
    API["apps/api<br/>Fastify + Prisma"]
  end

  subgraph Cloudflare
    Cron["Checker Worker<br/>cron */5"]
    Shards["Shard Durable Objects x5<br/>config, state, buffer"]
    Snap["Snapshot Durable Object<br/>status page JSON"]
  end

  DB[("Neon Postgres")]
  Targets[["Monitored URLs"]]
  Discord[["Discord webhook"]]

  Owner -- "/api/* rewrite (first-party cookie)" --> Web
  Web -- "REST" --> API
  API -- "Prisma" --> DB
  API -- "config sync (HMAC)" --> Cron
  Visitor -- "/status/slug" --> Web
  Web -- "public status JSON, ISR 60 s" --> Cron
  Cron --> Shards
  Cron --> Snap
  Shards -- "HTTP checks" --> Targets
  Shards -- "hourly flush, incident writes<br/>serverless driver" --> DB
  Shards -- "alerts" --> Discord
```

## 2. Request paths

### Signed-in dashboard

0. A browser that has never signed in makes no API calls at all, so anonymous visitors and bots don't wake Render. The refresh cookie is HttpOnly and invisible to scripts, so a `localStorage` marker records that a session may exist; it holds nothing secret, and the cookie still decides.
1. The browser only talks to the Vercel domain. `next.config` rewrites `/api/*` to the Render API, so the refresh-token cookie is **first-party** (no third-party cookie problems in Safari or Chrome).
2. The API reads and writes Neon through Prisma. This wakes Neon, which is fine: a person is actively using the dashboard.
3. Current status on the dashboard comes from the checker's live endpoint (proxied by the API) so it is never more than one tick old, while history (latency charts, incidents) comes from Neon.
4. If Render is asleep the first request takes about a minute. The web app shows a "waking up the API" state after 3 s instead of an error.

### Public status page

1. `GET /status/<slug>` is a Next.js server component cached on demand (ISR, `revalidate: 60`, with an empty `generateStaticParams` so Next treats it as cacheable). Most visits run no code at all: measured locally, 10 visits caused 1 request to the checker. It sits outside the `(app)` route group, so nothing on it signs in or calls the API. After 60 s the old copy is served while a new one is built, but never once it is 2 minutes old (`expireTime` in `next.config.ts`): then the visitor waits for a fresh page. So nobody sees status, or a page since made private, from more than 2 minutes ago.
2. It fetches **one JSON document** from the checker: `GET /public/v1/status/<slug>`. That document merges the hourly snapshot (90-day bars, incidents) with each monitor's live state from the shards.
3. Neither the API nor Neon is on this path, so the page stays fast and available when Render is cold or Neon is asleep or out of compute.

Snapshots aren't only rebuilt hourly: the API asks for a refresh after any change a visitor could see (project, monitor, incident note), and a shard does after writing an incident, so a new project's page exists straight away and an outage is listed within one tick. Neon is already awake in both cases. Monitor URLs and hidden monitors are never put in a snapshot, and a private project has none.

**Decision (asked in the brief): status pages read neither Neon nor the API.** Reading Neon directly from Vercel server components would avoid Render cold starts, but every cache miss would wake Neon for at least 5 minutes, and a popular page could keep it awake all month. Snapshots built during the hourly flush cost one Neon wake per hour no matter how much traffic the pages get. See [ADR-0004](adr/0004-buffer-checks-in-durable-objects.md).

## 3. The checker

### 3.1 Scheduling

- One Cron Trigger per environment: `*/5 * * * *`.
- The cron Worker does almost nothing itself (it has only **10 ms of CPU**). It calls the 5 shard Durable Objects in parallel and returns.
- Each monitor is assigned a shard when it is created: `shard = hash(monitorId) mod 5`, stored in `monitors.shard`.
- Each shard holds at most **40 active monitors**, so a tick uses at most 40 of the 50 subrequests a Workers Free invocation allows, leaving 10 for Neon writes and alerts. 5 x 40 = the global cap of 200.
- Durable Objects get 30 s of CPU per invocation instead of 10 ms, and strongly consistent SQLite storage, which is why the work happens inside them.
- If a shard's previous tick is still running (it stores `tick_started_at`), the new tick is skipped and logged. A tick older than 4 minutes is considered dead and overridden.

Why a cron and not a queue: [ADR-0001](adr/0001-worker-cron-instead-of-a-queue.md).

### 3.2 Running a check

For each due monitor, 6 at a time (the simultaneous-connection limit):

1. `fetch(url, { method, headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) })`. Redirects are not followed: each hop would cost another subrequest, and a 3xx is inside the default expected range (200-399). Owners who want the final page can point the monitor at it.
2. Record `latency_ms` when the response headers arrive, then cancel the body without reading it (saves CPU, memory and DO duration).
3. Classify the result with `classifyCheck()` from `packages/shared`:
   - `ok`: status within the expected range.
   - `status`: got a response outside the range.
   - `timeout`, `dns`, `tls`, `connection`: no usable response.
4. Feed the result into the monitor's state machine (below) and append it to the tick's buffer.

The whole tick's results are written as **one SQLite row** (a JSON array) in the shard, not one row per check, to stay far below the 100,000 rows/day write limit.

### 3.3 Incident detection

The state machine lives in `packages/shared` as a pure function so it is unit-tested once and used by the checker:

```
nextState(state, result, threshold) -> { state, event? }
```

```mermaid
stateDiagram-v2
  [*] --> Pending
  Pending --> Up: success
  Pending --> Failing: failure
  Up --> Failing: failure (1 of N)
  Failing --> Failing: failure (count < N)
  Failing --> Up: success (blip, no incident)
  Failing --> Down: failure count reaches N (opens incident)
  Down --> Down: failure
  Down --> Recovering: success (1 of 2)
  Recovering --> Down: failure
  Recovering --> Up: 2nd success (resolves incident)
  Up --> Paused: paused
  Down --> Paused: paused (resolves incident)
  Paused --> Pending: resumed
```

- **Open:** `N` consecutive failures (the monitor's threshold, default 3). The incident's `started_at` is the time of the **first** failure in the run, not the Nth, so durations are honest.
- **Resolve:** 2 consecutive successes. `resolved_at` is the time of the first success.
- **Pausing** a monitor that is down resolves its incident with reason `paused`.
- Per-monitor state (`status`, `consecutive_failures`, `consecutive_successes`, `first_failure_at`, `open_incident_id`) is stored in the shard's SQLite, so it survives restarts and needs no Neon read per tick.

With a 5-minute interval and threshold 3, an outage is detected 10 to 15 minutes after it starts (NFR-02).

### 3.4 Writing incidents and avoiding duplicate alerts

Incidents are rare, so they are written to Neon immediately instead of waiting for the hourly flush. When a monitor's state machine opens or resolves an incident, the shard appends the event to an `events` table in its SQLite, then writes pending events to Postgres at the end of the same tick, oldest first, within the subrequests the tick has left (50 minus checks minus flush queries, at most 8). If Postgres is unavailable they stay queued and are retried next tick, so an outage that starts while Neon is suspended is still recorded with its true start time. Pausing a monitor resolves its open incident with reason `paused` (both the API and the shard do this; both writes are idempotent) and resets its state to `pending`. Duplicate alerts are prevented at four layers:

1. **Single writer.** A Durable Object processes one tick at a time for its monitors, so two concurrent ticks can never both see "3rd failure" and open two incidents.
2. **Database constraint.** `incidents` has a partial unique index on `(monitor_id) WHERE resolved_at IS NULL`. Opening an incident is `INSERT ... ON CONFLICT DO NOTHING RETURNING id`; if nothing is returned, the incident already exists and no alert is queued.
3. **Outbox with an idempotency key.** For every incident event and every enabled channel, one row is inserted into `alert_deliveries` with a unique key `(incident_id, channel_id, event)` **before** anything is sent. The shard keeps an outbox; each tick it sends pending deliveries (within its spare subrequest budget), then marks them `sent`. A retry after a crash re-reads the same row, so the same event can't produce a second row. (A crash between Discord accepting the message and the `sent` update can still cause one repeat; this at-least-once window is accepted and documented.)
4. **Cooldown for flapping.** If a monitor's previous `opened` alert to the same channel was less than 10 minutes ago (configurable per channel), the new `opened` delivery is stored as `suppressed` instead of sent. `resolved` messages are sent only if the matching `opened` message was sent.

Delivery rules:

- Discord: respect `Retry-After` on 429; on 404 mark the channel `disabled` with reason `webhook_deleted`.
- Max 5 attempts with backoff (next tick, +5, +15, +30, +60 min), then `failed`. Failed deliveries are visible on the dashboard.

How it runs (Phase 3):

- The statement that opens or resolves an incident also inserts its `alert_deliveries` rows (one writable CTE), so an incident and its alerts can't drift apart. It returns the pending rows with what the message needs (channel, encrypted webhook, monitor and project names), and the shard keeps them in an `alerts` table in its SQLite. No extra Postgres read is needed to send.
- Each tick, after writing incident events, the shard sends due alerts (max 10, within the remaining subrequest budget), oldest first. A `resolved` alert waits until the `opened` alert for the same incident and channel has been sent; if the `opened` alert fails for good, the `resolved` one is dropped too. Outcomes go back to Postgres in one `UPDATE ... FROM unnest(...)`.
- Messages go out with `allowed_mentions: { parse: [] }`, so a monitor named `@everyone` can't ping a server.
- A monitor paused through the API has its incident resolved by the API, so no recovery alert is sent for it.

### 3.5 Hourly flush (minute 0 of every hour)

Each shard, on the tick at minute 0, after its checks:

1. Inserts all buffered results into `check_results` in one statement (`INSERT ... SELECT * FROM unnest(...)`), using `ON CONFLICT (monitor_id, checked_at) DO NOTHING` so a retried flush is safe.
2. Deletes the flushed buffer rows only after Neon confirms the insert.
3. Pulls its monitor config from Neon (`WHERE shard = $1`) to reconcile anything a missed sync dropped.

Once the shards have settled, the cron Worker asks the `Snapshots` Durable Object to run the hourly job. It has its own subrequest budget and needs about 9 queries however many monitors there are:

1. Upsert `check_rollups_hourly` for every complete hour whose raw count differs from its rollup. That covers new hours and hours that received late results after a failed flush, with no fixed window. The current hour waits until it is complete.
2. Upsert `check_rollups_daily` from the hourly rollups, from yesterday (UTC) or from the oldest hour that changed, but never past 29 days, where hourly data is starting to be deleted.
3. Delete raw checks older than 7 days, a whole hour at a time, only where that hour has a rollup, and at most 24 hours per run. Delete hourly rollups older than 30 days, and daily rollups and resolved incidents older than 400 days. This step is skipped if a rollup step failed.
4. Rebuild one snapshot per public project (90 daily bars from the daily rollups, 90-day uptime %, last 14 days of incidents). This runs even if the steps above failed. If Postgres is unavailable, the old snapshots keep being served.

Every step is an idempotent upsert or a delete of expired rows, so a missed or repeated hour is harmless. Details: [ADR-0002](adr/0002-data-retention-and-rollups.md).

### 3.6 Keeping config in sync

Neon is the source of truth for monitor config; shards hold a copy.

- When the API creates, updates, pauses or deletes a monitor, it calls `POST /internal/v1/monitors/sync` on the checker with the monitor's config, signed with an HMAC-SHA256 shared secret and a timestamp (rejected if older than 5 minutes). The checker routes it to the right shard.
- If that call fails, the API still succeeds; the hourly reconcile (3.5 step 3) fixes it within the hour, and the dashboard shows "pending sync".

### 3.7 Which URLs can be checked (SSRF)

A monitor makes Pulse send requests to a URL its owner chose, so the URL must not point inside a private network. Three layers stop that:

1. **URL text** (`checkMonitorUrl` in `packages/shared`, run by the API's zod schema): only `http`/`https`, no credentials, no `localhost` or `.local`/`.internal`-style names, no single-label hosts, and no IP literals in private, loopback, link-local (including the `169.254.169.254` metadata address), carrier-grade NAT, multicast, reserved or documentation ranges. The URL parser normalises tricks like `http://2130706433` and `http://[::ffff:127.0.0.1]` first.
2. **DNS** (`assertPublicHost` in `apps/api/src/resolve.ts`): when a monitor is created or its URL changes, the API resolves the hostname and rejects it if **any** address fails `isBlockedAddress`. A hostname that doesn't resolve is rejected too, with a different message. The lookup times out after 5 s.
3. **Where checks run:** checks run on Cloudflare Workers, whose `fetch` only reaches the public internet. A hostname that passes step 2 and is later pointed at a private address (DNS rebinding) still can't reach anything private.

The checker doesn't resolve hostnames again before each check: a DNS-over-HTTPS lookup would cost a subrequest per check, halving the checks a shard can run per tick (see COSTS.md), for no gain over step 3. Redirects aren't followed (3.2), so a public URL can't bounce a check to a private one either.

### 3.8 Where the Durable Objects live

Cloudflare creates a Durable Object close to the request that first uses it and never moves it. Pulse's first objects were mostly created by cron ticks, which can run anywhere, so each live-status call paid ~200 ms per object ([#73](https://github.com/EthanYap123/pulse/issues/73)). Objects are now created with an `apac` location hint, close to the API and most users (`apps/checker/src/placement.ts`). A hint only applies when an object is created, so moving meant new names:

- Each new shard flushes its old object once, at its own first hourly flush, so no buffered results are lost. A status written by the old object never overwrites a newer one.
- The new snapshots object builds itself from Postgres on its first read, so status pages don't disappear until the next hourly job.
- The old objects are never called again after that. They hold a few kilobytes each.

The hint picks a region, not a city: measured from Singapore, a call to the objects takes ~95 ms ([PERFORMANCE.md](PERFORMANCE.md)).

## 4. Multi-tenancy and data access

- Shared database, shared schema; every tenant-owned row is reachable from `projects.owner_id`. The API scopes every query by the authenticated user. See [ADR-0003](adr/0003-multi-tenancy.md).
- Two Postgres roles: `pulse_api` (full access to app tables, used by Prisma) and `pulse_checker` (insert into `check_results`, `incidents`, `alert_deliveries`; select on `monitors`, `alert_channels`, `projects`; rollup and delete on history tables). The checker never touches `users` or `refresh_tokens`.
- Alert secrets (Discord webhook URLs) are encrypted with AES-256-GCM using a key that only the API and checker hold.

## 5. Environments

Where each one is deployed: [DEPLOYMENT.md](DEPLOYMENT.md).

|          | Local                                       | Staging                            | Production                 |
| -------- | ------------------------------------------- | ---------------------------------- | -------------------------- |
| Web      | `next dev`                                  | Vercel preview deployments         | Vercel production          |
| API      | `tsx watch` against Docker Compose Postgres | Render service `pulse-api-staging` | Render service `pulse-api` |
| Checker  | `wrangler dev --test-scheduled`             | Worker env `staging`               | Worker env `production`    |
| Database | Docker Compose Postgres 17                  | Neon branch `staging`              | Neon branch `production`   |

Neon's serverless driver talks HTTP/WebSocket, not the Postgres wire protocol, so it can't reach a plain Postgres container. **Decision (Phase 1):** the checker's queries go through a small `CheckerDb` interface with two implementations, picked by the `DB_DRIVER` variable: `neon-http` (Neon's serverless driver, used in Cloudflare) and `pg` (node-postgres over TCP, which runs in workerd with `nodejs_compat`, used with `wrangler dev` and in integration tests against Docker Compose Postgres). Both share the same SQL, so tests cover the queries that run in production.

## 6. Failure modes

| Failure                  | Effect                                                   | Handling                                                                                                                                                                                                                           |
| ------------------------ | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Render API asleep        | Dashboard first load ~1 min                              | "Waking up" UI; status pages unaffected                                                                                                                                                                                            |
| Neon out of CU-hours     | No new history, no dashboard, incidents can't be written | Shards keep checking and keep buffering (up to 7 days of buffer fits easily in 1 GB); status pages show live state from shards plus the last snapshot; alerts still send from the shard state with an `incident_pending_db` marker |
| Neon cold start (~1 s)   | Slower flush                                             | Driver retry with backoff                                                                                                                                                                                                          |
| Checker tick overruns    | Skipped tick                                             | `tick_started_at` guard, logged to Sentry                                                                                                                                                                                          |
| Discord down             | Alerts delayed                                           | Outbox retries for up to ~2 hours                                                                                                                                                                                                  |
| Missed config sync       | Up to 1 hour stale config                                | Hourly reconcile                                                                                                                                                                                                                   |
| Cloudflare cron incident | No checks                                                | Out of our control; documented. A future "watchdog" could check the last flush time from the API.                                                                                                                                  |

## 7. Why each part lives where it does

- **Checker on Cloudflare, not Render:** Render free has no background workers or cron, and a sleeping web service can't run checks.
- **API on Render, not Vercel functions:** the brief asks for a Dockerised API deployed through GHCR, which shows container CD. Vercel functions remain the fallback if Render needs a card.
- **Snapshots in a Durable Object, not KV:** Workers KV allows only 1,000 writes per day on the free plan and is eventually consistent; Durable Objects give 100,000 row writes per day and strong consistency.
