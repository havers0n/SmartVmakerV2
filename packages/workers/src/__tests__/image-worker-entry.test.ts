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
