import { describe, expect, it } from "vitest";
import { LOCATION_HINT, SNAPSHOTS_NAME, legacyShardName, shardName } from "../src/placement.js";

describe("Durable Object placement", () => {
  it("gives moved objects new names, so the location hint applies", () => {
    expect(LOCATION_HINT).toBe("apac");
    for (let i = 0; i < 5; i++) expect(shardName(i)).not.toBe(legacyShardName(i));
    expect(legacyShardName(3)).toBe("shard-3");
    expect(SNAPSHOTS_NAME).not.toBe("all");
  });
});
