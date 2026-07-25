import { describe, expect, it } from "vitest";
import { recoverStaleImageJobs } from "../image-generation/recovery";

describe("stale image job recovery", () => {
  it("does not update the nonexistent queue completed_at column in Case B", async () => {
    const queries: unknown[] = [];
    const db = {
      execute: async (query: unknown) => {
        queries.push(query);
        return { rowCount: 1 };
      },
    };

    const result = await recoverStaleImageJobs({
      db,
      staleThresholdMs: 1,
      logger: { info() {}, error() {} },
    });

    expect(result).toEqual({ caseARecovered: 1, caseBRecovered: 1 });
    expect(queries).toHaveLength(2);
    const caseBQuery = JSON.stringify(
      (queries[1] as { queryChunks: unknown[] }).queryChunks,
    );
    expect(caseBQuery).toContain("last_error");
    expect(caseBQuery).toContain("WORKER_INTERRUPTED_AMBIGUOUS");
    expect(caseBQuery.match(/completed_at/g)).toHaveLength(1);
  });
});
