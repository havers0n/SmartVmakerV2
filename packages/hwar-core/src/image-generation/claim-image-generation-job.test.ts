import { describe, expect, it, vi } from "vitest";
import { claimImageGenerationJob } from "./handler";

describe("claimImageGenerationJob diagnostics", () => {
  it("reports a single SQL failure and preserves null semantics", async () => {
    const error = new Error("database unavailable");
    const onError = vi.fn();
    const result = await claimImageGenerationJob(
      {
        transaction: async () => {
          throw error;
        },
      },
      {},
      "worker",
      onError,
    );
    expect(result).toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error);
  });
  it("does not invoke diagnostics when no queue row exists", async () => {
    const onError = vi.fn();
    const result = await claimImageGenerationJob(
      {
        transaction: async (fn: any) =>
          fn({ execute: async () => ({ rows: [] }) }),
      },
      {},
      "worker",
      onError,
    );
    expect(result).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });
});
