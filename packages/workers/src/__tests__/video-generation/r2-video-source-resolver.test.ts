import { describe, expect, it, vi, beforeEach } from "vitest";
import { createR2VideoSourceImageResolver } from "../../video-generation/r2-video-source-resolver";

const FAKE_STORAGE_KEY = "images/runs/run-1/attempts/attempt-1/output.png";
const FAKE_SIGNED_URL = "https://r2.example.com/signed/url?token=abc";

function mockPgClient(overrides: Record<string, unknown> = {}) {
  const row = {
    artifact_id: "artifact-1",
    storage_key: FAKE_STORAGE_KEY,
    scene_plan_id: "plan-1",
    scene_index: 0,
    frame_role: "first",
    attempt_status: "succeeded",
    attempt_run_id: "run-1",
    ...overrides,
  };
  return () => ({
    query: vi.fn().mockResolvedValue({ rows: [row] }),
    release: vi.fn(),
  });
}

describe("R2VideoSourceImageResolver", () => {
  let resolver: ReturnType<typeof createR2VideoSourceImageResolver>;

  beforeEach(() => {
    resolver = createR2VideoSourceImageResolver({
      pgClient: mockPgClient(),
      signUrl: vi.fn().mockResolvedValue(FAKE_SIGNED_URL),
    }) as any;
  });

  it("1. resolves exact first Artifact by ID", async () => {
    const result = await (resolver as any).resolve({
      artifactId: "artifact-1",
      runId: "run-1",
      scenePlanId: "plan-1",
      sceneIndex: 0,
      frameRole: "first",
    });
    expect(result.signedUrl).toBe(FAKE_SIGNED_URL);
    expect(result.expiresAt).toBeInstanceOf(Date);
  });

  it("2. resolves exact last Artifact by ID", async () => {
    const client = mockPgClient({
      frame_role: "last",
      artifact_id: "artifact-last",
    });
    const r = createR2VideoSourceImageResolver({
      pgClient: client,
      signUrl: vi.fn().mockResolvedValue(FAKE_SIGNED_URL),
    }) as any;
    const result = await r.resolve({
      artifactId: "artifact-last",
      runId: "run-1",
      scenePlanId: "plan-1",
      sceneIndex: 0,
      frameRole: "last",
    });
    expect(result.signedUrl).toBe(FAKE_SIGNED_URL);
  });

  it("3. rejects wrong Run", async () => {
    await expect(
      (resolver as any).resolve({
        artifactId: "artifact-1",
        runId: "run-wrong",
        scenePlanId: "plan-1",
        sceneIndex: 0,
        frameRole: "first",
      }),
    ).rejects.toThrow("does not belong to run");
  });

  it("4. rejects wrong Scene Plan", async () => {
    await expect(
      (resolver as any).resolve({
        artifactId: "artifact-1",
        runId: "run-1",
        scenePlanId: "plan-wrong",
        sceneIndex: 0,
        frameRole: "first",
      }),
    ).rejects.toThrow("does not belong to scene plan");
  });

  it("5. rejects wrong sceneIndex", async () => {
    await expect(
      (resolver as any).resolve({
        artifactId: "artifact-1",
        runId: "run-1",
        scenePlanId: "plan-1",
        sceneIndex: 5,
        frameRole: "first",
      }),
    ).rejects.toThrow("does not match");
  });

  it("6. rejects wrong frameRole", async () => {
    await expect(
      (resolver as any).resolve({
        artifactId: "artifact-1",
        runId: "run-1",
        scenePlanId: "plan-1",
        sceneIndex: 0,
        frameRole: "last",
      }),
    ).rejects.toThrow("frame role");
  });

  it("7. rejects failed Image Attempt", async () => {
    const client = mockPgClient({ attempt_status: "failed" });
    const r = createR2VideoSourceImageResolver({
      pgClient: client,
      signUrl: vi.fn().mockResolvedValue(FAKE_SIGNED_URL),
    }) as any;
    await expect(
      r.resolve({
        artifactId: "artifact-1",
        runId: "run-1",
        scenePlanId: "plan-1",
        sceneIndex: 0,
        frameRole: "first",
      }),
    ).rejects.toThrow("not succeeded");
  });

  it("8. rejects storage key outside images/runs prefix", async () => {
    const client = mockPgClient({ storage_key: "other/prefix/file.png" });
    const r = createR2VideoSourceImageResolver({
      pgClient: client,
      signUrl: vi.fn().mockResolvedValue(FAKE_SIGNED_URL),
    }) as any;
    await expect(
      r.resolve({
        artifactId: "artifact-1",
        runId: "run-1",
        scenePlanId: "plan-1",
        sceneIndex: 0,
        frameRole: "first",
      }),
    ).rejects.toThrow("does not start with");
  });

  it("9. rejects non-existent artifact", async () => {
    const client = () => ({
      query: vi.fn().mockResolvedValue({ rows: [] }),
      release: vi.fn(),
    });
    const r = createR2VideoSourceImageResolver({
      pgClient: client,
      signUrl: vi.fn().mockResolvedValue(FAKE_SIGNED_URL),
    }) as any;
    await expect(
      r.resolve({
        artifactId: "nonexistent",
        runId: "run-1",
        scenePlanId: "plan-1",
        sceneIndex: 0,
        frameRole: "first",
      }),
    ).rejects.toThrow("not found");
  });

  it("10. configurable TTL produces appropriate expiresAt", async () => {
    const r = createR2VideoSourceImageResolver({
      pgClient: mockPgClient(),
      signUrl: vi.fn().mockResolvedValue(FAKE_SIGNED_URL),
      ttlSeconds: 60,
    }) as any;
    const result = await r.resolve({
      artifactId: "artifact-1",
      runId: "run-1",
      scenePlanId: "plan-1",
      sceneIndex: 0,
      frameRole: "first",
    });
    const diff = result.expiresAt.getTime() - Date.now();
    expect(diff).toBeGreaterThan(50000);
    expect(diff).toBeLessThan(65000);
  });
});
