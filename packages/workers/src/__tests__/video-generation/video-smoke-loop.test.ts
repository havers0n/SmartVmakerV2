import { describe, expect, it, vi, beforeEach } from "vitest";
import { runSmokeLoop } from "../../video-generation/smoke-loop";

const A = "550e8400-e29b-41d4-a716-446655440000";
const B = {
  attemptId: A,
  maxDurationMs: 100,
  db: {},
  schema: {},
  provider: {} as any,
  probe: {} as any,
  storage: {} as any,
  sourceResolver: {} as any,
};

describe("runSmokeLoop", () => {
  let t: number;

  beforeEach(() => {
    vi.clearAllMocks();
    t = 0;
    vi.spyOn(Date, "now").mockImplementation(() => t++);
  });

  it("1. reloads persisted externalJobId after submit", async () => {
    const c = vi.fn();
    c.mockResolvedValueOnce({
      attemptId: A,
      status: "queued",
      externalJobId: null,
      provider: "m",
      modelId: "mhv",
    });
    c.mockResolvedValueOnce({
      attemptId: A,
      status: "provider_pending",
      externalJobId: "abc",
      provider: "m",
      modelId: "mhv",
    });
    c.mockResolvedValue(null);
    const p = vi.fn();
    p.mockResolvedValueOnce({ status: "requeued" });
    p.mockResolvedValueOnce({ status: "requeued" });
    await runSmokeLoop({
      ...B,
      processStep: p,
      claimFn: c,
      statusFn: vi.fn().mockResolvedValue("provider_pending"),
      sleepFn: vi.fn().mockResolvedValue(undefined),
    } as any);
    expect(p.mock.calls[0][1].externalJobId).toBeNull();
    expect(p.mock.calls[1][1].externalJobId).toBe("abc");
    expect(c.mock.calls[0][1]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(c.mock.calls[0][1]).not.toMatch(/^video-smoke-/);
  });

  it("2. reloads persisted externalOutputRef after poll", async () => {
    const c = vi.fn();
    c.mockResolvedValueOnce({
      attemptId: A,
      status: "provider_pending",
      externalJobId: "x",
      provider: "m",
      modelId: "mhv",
    });
    c.mockResolvedValueOnce({
      attemptId: A,
      status: "downloading",
      externalOutputRef: "f456",
      provider: "m",
      modelId: "mhv",
    });
    c.mockResolvedValue(null);
    const p = vi.fn();
    p.mockResolvedValueOnce({ status: "requeued" });
    p.mockResolvedValueOnce({ status: "succeeded" });
    await runSmokeLoop({
      ...B,
      processStep: p,
      claimFn: c,
      statusFn: vi.fn().mockResolvedValue("downloading"),
      sleepFn: vi.fn().mockResolvedValue(undefined),
    } as any);
    expect(p.mock.calls[1][1].externalOutputRef).toBe("f456");
  });

  it("3. never submits twice after ambiguous submission", async () => {
    const p = vi.fn().mockResolvedValueOnce({
      status: "failed",
      failureCode: "PROVIDER_SUBMISSION_AMBIGUOUS",
    });
    const c = vi.fn().mockResolvedValueOnce({
      attemptId: A,
      status: "queued",
      provider: "m",
      modelId: "mhv",
    });
    await runSmokeLoop({
      ...B,
      processStep: p,
      claimFn: c,
      statusFn: vi.fn(),
      sleepFn: vi.fn().mockResolvedValue(undefined),
    } as any);
    expect(c).toHaveBeenCalledTimes(1);
    expect(p).toHaveBeenCalledTimes(1);
  });
});
