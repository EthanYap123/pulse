import type { Env } from "./env.js";
import { LOCATION_HINT, SNAPSHOTS_NAME, legacyShardName, shardName } from "./placement.js";

// Every Durable Object stub is made here, so all callers use the same names and hint.

export function shardStub(env: Env, index: number) {
  return env.SHARD.get(env.SHARD.idFromName(shardName(index)), { locationHint: LOCATION_HINT });
}

/** The shard's object from before LOCATION_HINT. Only used to drain it once. */
export function legacyShardStub(env: Env, index: number) {
  return env.SHARD.get(env.SHARD.idFromName(legacyShardName(index)));
}

export function snapshotsStub(env: Env) {
  return env.SNAPSHOTS.get(env.SNAPSHOTS.idFromName(SNAPSHOTS_NAME), {
    locationHint: LOCATION_HINT,
  });
}
