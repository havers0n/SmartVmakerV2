import { describe, expect, it, vi, beforeEach } from "vitest";
import type {
  VideoProviderAdapter,
  VideoProbeAdapter,
  VideoStorageAdapter,
} from "@scrimspec/hwar-core";
import { VideoWorkerRuntime } from "../../video-generation/video-worker-runtime";

vi.mock("../../video-generation/recovery", () => ({
  recoverStaleVideoJobs: vi.fn().mockResolvedValue({
    caseARecovered: 0,
    caseBRecovered: 0,
    caseCRecovered: 0,
    caseDRecovered: 0,
    caseERecovered: 0,
    caseFRecovered: 0,
  }),
}));

vi.mock("@scrimspec/hwar-core", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    claimVideoGenerationJob: vi.fn().mockResolvedValue(null),
    processVideoGenerationStep: vi.fn().mockResolvedValue({
      status: "requeued",
      attemptId: "attempt-1",
    }),
  };
});

const fakeProvider: VideoProviderAdapter = {
  submit: vi.fn().mockResolvedValue({ externalJobId: "job-1" }),
  poll: vi.fn().mockResolvedValue({ status: "pending" as const }),
  download: vi.fn().mockResolvedValue({
    buffer: Buffer.from("x"),
    sourceMimeType: "video/mp4",
  }),
};
const fakeProbe: VideoProbeAdapter = {
  probe: vi.fn().mockResolvedValue({
    mimeType: "video/mp4" as const,
    durationMs: 6000,
    width: 1920,
    height: 1080,
    byteSize: 1000,
    checksum: "abc123",
  }),
};
const fakeStorage: VideoStorageAdapter = {
  put: vi.fn().mockResolvedValue({ key: "test" }),
  delete: vi.fn().mockResolvedValue(undefined),
};

function mockDb() {
  return {
    $client: { end: vi.fn().mockResolvedValue(undefined) },
  };
}

describe("VideoWorkerRuntime", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it(
    "1. graceful shutdown stops claiming new jobs",
    { timeout: 10_000 },
    async () => {
      const db = mockDb();
      const runtime = new VideoWorkerRuntime({
        db,
        provider: fakeProvider,
        probe: fakeProbe,
        storage: fakeStorage,
        pollIntervalMs: 5,
        recoveryIntervalMs: 999999,
      });

      setTimeout(() => runtime.requestShutdown(), 100);
      await runtime.run();

      expect(runtime.isShutdownRequested()).toBe(true);
    },
  );

  it("2. shutdown is idempotent", () => {
    const runtime = new VideoWorkerRuntime({
      db: mockDb(),
      provider: fakeProvider,
      probe: fakeProbe,
      storage: fakeStorage,
    });

    runtime.requestShutdown();
    runtime.requestShutdown();

    expect(runtime.isShutdownRequested()).toBe(true);
  });

  it("3. workerId is generated if not provided", () => {
    const runtime = new VideoWorkerRuntime({
      db: mockDb(),
      provider: fakeProvider,
      probe: fakeProbe,
      storage: fakeStorage,
    });

    expect(runtime.getWorkerId()).toBeTruthy();
    expect(runtime.getWorkerId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(runtime.getWorkerId()).not.toMatch(/^video-/);
  });

  it("4. uses provided workerId", () => {
    const runtime = new VideoWorkerRuntime({
      db: mockDb(),
      provider: fakeProvider,
      probe: fakeProbe,
      storage: fakeStorage,
      workerId: "my-custom-video-id",
    });

    expect(runtime.getWorkerId()).toBe("my-custom-video-id");
  });

  it("5. runs recovery at startup", { timeout: 10_000 }, async () => {
    const { recoverStaleVideoJobs } = await import(
      "../../video-generation/recovery"
    );
    const db = mockDb();
    const runtime = new VideoWorkerRuntime({
      db,
      provider: fakeProvider,
      probe: fakeProbe,
      storage: fakeStorage,
      pollIntervalMs: 5,
      recoveryIntervalMs: 1,
    });

    setTimeout(() => runtime.requestShutdown(), 100);
    await runtime.run();

    expect(recoverStaleVideoJobs).toHaveBeenCalled();
  });

  it(
    "6. processes one durable step when job is claimed",
    { timeout: 10_000 },
    async () => {
      const hwarCore = await import("@scrimspec/hwar-core");
      let callCount = 0;
      (hwarCore.claimVideoGenerationJob as any).mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          return {
            attemptId: "attempt-1",
            runId: "run-1",
            scenePlanId: "plan-1",
            sceneIndex: 0,
            attemptNumber: 1,
            status: "queued",
            prompt: "test prompt",
            provider: "minimax",
            modelId: "minimax-halu-video",
            settings: { durationSecondsPerScene: 6 },
            firstImageArtifactId: "first-artifact",
            lastImageArtifactId: "last-artifact",
            externalJobId: null,
            externalOutputRef: null,
            failureCode: null,
            failureSummary: null,
            queueJobId: "job-1",
            queueStatus: "processing",
          };
        }
        return null;
      });
      (hwarCore.processVideoGenerationStep as any).mockResolvedValue({
        status: "requeued",
        attemptId: "attempt-1",
      });
      (hwarCore.processVideoGenerationStep as any).mockClear();

      const db = mockDb();
      const runtime = new VideoWorkerRuntime({
        db,
        provider: fakeProvider,
        probe: fakeProbe,
        storage: fakeStorage,
        pollIntervalMs: 5,
        recoveryIntervalMs: 999999,
      });

      setTimeout(() => runtime.requestShutdown(), 200);
      await runtime.run();

      expect(hwarCore.processVideoGenerationStep).toHaveBeenCalledTimes(1);
    },
  );

  it("7. sleeps when no job available", { timeout: 10_000 }, async () => {
    const sleepSpy = vi.spyOn(VideoWorkerRuntime.prototype as any, "sleep");

    const db = mockDb();
    const runtime = new VideoWorkerRuntime({
      db,
      provider: fakeProvider,
      probe: fakeProbe,
      storage: fakeStorage,
      pollIntervalMs: 5,
      recoveryIntervalMs: 999999,
    });

    setTimeout(() => runtime.requestShutdown(), 150);
    await runtime.run();

    expect(sleepSpy).toHaveBeenCalled();
  });

  it(
    "8. handles unexpected errors with backoff",
    { timeout: 10_000 },
    async () => {
      const hwarCore = await import("@scrimspec/hwar-core");
      (hwarCore.claimVideoGenerationJob as any).mockRejectedValue(
        new Error("Unexpected DB error"),
      );

      const sleepSpy = vi.spyOn(VideoWorkerRuntime.prototype as any, "sleep");

      const db = mockDb();
      const runtime = new VideoWorkerRuntime({
        db,
        provider: fakeProvider,
        probe: fakeProbe,
        storage: fakeStorage,
        pollIntervalMs: 5,
        errorBackoffMs: 5,
        recoveryIntervalMs: 999999,
      });

      setTimeout(() => runtime.requestShutdown(), 150);
      await runtime.run();

      const backoffCall = sleepSpy.mock.calls.find(
        (call: unknown[]) => call[0] === 5,
      );
      expect(backoffCall).toBeDefined();
    },
  );
});
