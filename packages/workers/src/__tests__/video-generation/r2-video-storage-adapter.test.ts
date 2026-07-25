import { describe, expect, it, vi } from "vitest";
import { createR2VideoStorageAdapter } from "../../video-generation/r2-video-storage-adapter";

describe("R2VideoStorageAdapter", () => {
  it("1. accepts valid videos/runs key", async () => {
    const key = "videos/runs/run-123/attempts/attempt-456/output.mp4";
    const uploadSpy = vi.fn().mockResolvedValue({ key });
    const adapter = createR2VideoStorageAdapter({ uploadFn: uploadSpy });

    const result = await adapter.put(key, Buffer.from("test"), "video/mp4");
    expect(result.key).toBe(key);
    expect(uploadSpy).toHaveBeenCalledWith(
      key,
      expect.any(Buffer),
      "video/mp4",
    );
  });

  it("2. rejects key outside videos/runs prefix", async () => {
    const adapter = createR2VideoStorageAdapter();

    await expect(
      adapter.put("other/prefix/video.mp4", Buffer.from("test"), "video/mp4"),
    ).rejects.toThrow("must start with");
  });

  it("3. rejects key not ending with /output.mp4", async () => {
    const adapter = createR2VideoStorageAdapter();

    await expect(
      adapter.put(
        "videos/runs/run-1/attempts/a-1/out.avi",
        Buffer.from("test"),
        "video/mp4",
      ),
    ).rejects.toThrow("must end with");
  });

  it("4. rejects non-video/mp4 MIME type", async () => {
    const adapter = createR2VideoStorageAdapter();

    await expect(
      adapter.put(
        "videos/runs/run-1/attempts/a-1/output.mp4",
        Buffer.from("test"),
        "image/png",
      ),
    ).rejects.toThrow("MIME type");
  });

  it("5. rejects key with insufficient path segments", async () => {
    const adapter = createR2VideoStorageAdapter();

    await expect(
      adapter.put(
        "videos/runs/run-1/attempts/",
        Buffer.from("test"),
        "video/mp4",
      ),
    ).rejects.toThrow("end with");
  });

  it("6. rejects oversized upload", async () => {
    const adapter = createR2VideoStorageAdapter({ maxUploadBytes: 100 });

    await expect(
      adapter.put(
        "videos/runs/r-1/attempts/a-1/output.mp4",
        Buffer.from("a".repeat(200)),
        "video/mp4",
      ),
    ).rejects.toThrow("exceeds maximum size");
  });

  it("7. delete swallows errors silently", async () => {
    const deleteSpy = vi.fn().mockRejectedValue(new Error("Network error"));
    const adapter = createR2VideoStorageAdapter({ deleteFn: deleteSpy });

    await expect(
      adapter.delete("videos/runs/r-1/attempts/a-1/output.mp4"),
    ).resolves.toBeUndefined();
  });

  it("8. delete calls storage client", async () => {
    const deleteSpy = vi.fn().mockResolvedValue(undefined);
    const adapter = createR2VideoStorageAdapter({ deleteFn: deleteSpy });

    await adapter.delete("videos/runs/r-1/attempts/a-1/output.mp4");

    expect(deleteSpy).toHaveBeenCalledWith(
      "videos/runs/r-1/attempts/a-1/output.mp4",
    );
  });
});
