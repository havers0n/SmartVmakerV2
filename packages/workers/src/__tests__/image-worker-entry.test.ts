import { afterEach, describe, expect, it, vi } from "vitest";

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("image worker environment bootstrap", () => {
  it("loads R2 configuration before the storage client module initializes", async () => {
    process.env.NODE_ENV = "test";
    process.env.R2_ACCOUNT_ID = "test-account";
    process.env.R2_ACCESS_KEY_ID = "test-access-key";
    process.env.R2_SECRET_ACCESS_KEY = "test-secret-key";
    process.env.R2_BUCKET_NAME = "test-bucket";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const workerEntry = await import("../image-generation/image-worker-entry");
    await workerEntry.loadImageWorkerModules();
    const storage = await import("@aec/storage-client");

    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining("R2 credentials not configured"),
    );
    expect(storage.R2_BUCKET).toBe("test-bucket");
    await expect(storage.r2.config.endpoint?.()).resolves.toMatchObject({
      protocol: "https:",
      hostname: "test-account.r2.cloudflarestorage.com",
    });
    await expect(storage.r2.config.credentials?.()).resolves.toMatchObject({
      accessKeyId: "test-access-key",
      secretAccessKey: "test-secret-key",
    });
  });
});

describe("image worker shutdown watchdog", () => {
  it("arms only once after shutdown is requested", async () => {
    process.env.NODE_ENV = "test";
    const { setupShutdownHandlers } = await import(
      "../image-generation/image-worker-entry"
    );
    const runtime = { requestShutdown: vi.fn() };
    const logger = { fatal: vi.fn() };
    const signalHandlers = new Map<string, () => void>();
    const watchdog = {
      unref: vi.fn().mockReturnThis(),
    } as unknown as ReturnType<typeof setTimeout>;
    const setTimeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockReturnValue(watchdog);

    vi.spyOn(process, "once").mockImplementation((event, listener) => {
      signalHandlers.set(String(event), listener as () => void);
      return process;
    });

    const clearShutdownWatchdog = setupShutdownHandlers(
      runtime,
      logger,
      180_000,
    );

    expect(setTimeoutSpy).not.toHaveBeenCalled();

    signalHandlers.get("SIGINT")?.();
    expect(runtime.requestShutdown).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 190_000);

    signalHandlers.get("SIGTERM")?.();
    expect(runtime.requestShutdown).toHaveBeenCalledTimes(2);
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

    clearShutdownWatchdog();
  });
});
