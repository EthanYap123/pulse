/**
 * Where the Durable Objects live. Cloudflare creates an object near the request that first
 * uses it and never moves it. The first objects were mostly created by cron ticks, which can
 * run in any data centre, so they ended up far from the API and its users in Singapore and
 * every live-status call paid ~200 ms per object (docs/PERFORMANCE.md, #73).
 *
 * New objects are created with a location hint. A hint only applies when an object is created,
 * so moving means new names; the objects under the old names are drained once and then unused.
 */
export const LOCATION_HINT = "apac";

/** The name of shard `index`, for objects placed with LOCATION_HINT. */
export const shardName = (index: number): string => `shard-${index}-${LOCATION_HINT}`;

/** The shard's name before LOCATION_HINT; its unflushed results are drained once. */
export const legacyShardName = (index: number): string => `shard-${index}`;

/** The single snapshots object. The old one ("all") is rebuilt from Postgres, not drained. */
export const SNAPSHOTS_NAME = `all-${LOCATION_HINT}`;
