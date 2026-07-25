import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { createFfprobeVideoProbeAdapter } from "../../video-generation/ffprobe-video-probe-adapter";

function makeValidFfprobeOutput(): string {
  return JSON.stringify({
    format: {
      format_name: "mov,mp4,m4a,3gp,3g2,mj2",
      duration: "6.000000",
    },
    streams: [
      {
        codec_type: "video",
        width: 1920,
        height: 1080,
        duration: "6.000000",
      },
    ],
  });
}

function makeSpawnMock(output: string, exitCode = 0) {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();

  setTimeout(() => {
    if (output) {
      child.stdout.emit("data", Buffer.from(output));
    }
    child.emit("close", exitCode);
  }, 5);

  return vi.fn().mockReturnValue(child);
}

describe("FfprobeVideoProbeAdapter", () => {
  it("1. probes valid MP4 metadata", async () => {
    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: makeSpawnMock(makeValidFfprobeOutput()),
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: vi.fn().mockResolvedValue(undefined),
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
    });

    const result = await adapter.probe(
      Buffer.from("fake-mp4-data".repeat(100)),
    );

    expect(result.mimeType).toBe("video/mp4");
    expect(result.durationMs).toBe(6000);
    expect(result.width).toBe(1920);
    expect(result.height).toBe(1080);
    expect(result.byteSize).toBe(1300);
    expect(result.checksum).toMatch(/^[a-f0-9]{64}$/);
  });

  it("2. rejects non-MP4 container", async () => {
    const nonMp4Output = JSON.stringify({
      format: { format_name: "matroska,webm", duration: "5.0" },
      streams: [{ codec_type: "video", width: 640, height: 480 }],
    });

    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: makeSpawnMock(nonMp4Output),
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: vi.fn().mockResolvedValue(undefined),
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
    });

    await expect(adapter.probe(Buffer.from("data"))).rejects.toThrow(
      "PROBE_FAILURE",
    );
  });

  it("3. rejects output with no video stream", async () => {
    const noVideoOutput = JSON.stringify({
      format: { format_name: "mp4", duration: "5.0" },
      streams: [{ codec_type: "audio" }],
    });

    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: makeSpawnMock(noVideoOutput),
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: vi.fn().mockResolvedValue(undefined),
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
    });

    await expect(adapter.probe(Buffer.from("data"))).rejects.toThrow(
      "No video stream",
    );
  });

  it("4. rejects invalid JSON output", async () => {
    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: makeSpawnMock("not-valid-json"),
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: vi.fn().mockResolvedValue(undefined),
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
    });

    await expect(adapter.probe(Buffer.from("data"))).rejects.toThrow();
  });

  it("5. rejects non-zero exit code", async () => {
    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: makeSpawnMock("", 1),
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: vi.fn().mockResolvedValue(undefined),
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
    });

    await expect(adapter.probe(Buffer.from("data"))).rejects.toThrow(
      "PROBE_FAILURE",
    );
  });

  it("6. handles spawn error (ffprobe not found)", async () => {
    const spawnMock = vi.fn(() => {
      const child = new EventEmitter() as any;
      setTimeout(() => {
        const err = new Error("spawn ffprobe ENOENT") as any;
        err.code = "ENOENT";
        child.emit("error", err);
      }, 5);
      return child;
    });

    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: spawnMock,
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: vi.fn().mockResolvedValue(undefined),
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
    });

    await expect(adapter.probe(Buffer.from("data"))).rejects.toThrow(
      "PROBE_FAILURE",
    );
  });

  it("7. rejects invalid dimensions (zero width)", async () => {
    const zeroWidthOutput = JSON.stringify({
      format: { format_name: "mp4", duration: "5.0" },
      streams: [{ codec_type: "video", width: 0, height: 480 }],
    });

    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: makeSpawnMock(zeroWidthOutput),
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: vi.fn().mockResolvedValue(undefined),
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
    });

    await expect(adapter.probe(Buffer.from("data"))).rejects.toThrow(
      "PROBE_FAILURE",
    );
  });

  it("8. rejects invalid duration (zero duration)", async () => {
    const zeroDurationOutput = JSON.stringify({
      format: { format_name: "mp4", duration: "0.0" },
      streams: [{ codec_type: "video", width: 640, height: 480 }],
    });

    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: makeSpawnMock(zeroDurationOutput),
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: vi.fn().mockResolvedValue(undefined),
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
    });

    await expect(adapter.probe(Buffer.from("data"))).rejects.toThrow(
      "PROBE_FAILURE",
    );
  });

  it("9. cleans up temp directory on success", async () => {
    const rmSpy = vi.fn().mockResolvedValue(undefined);

    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: makeSpawnMock(makeValidFfprobeOutput()),
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: rmSpy,
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
    });

    await adapter.probe(Buffer.from("fake-mp4-data".repeat(100)));
    expect(rmSpy).toHaveBeenCalledWith(
      "/tmp/ffprobe-test",
      expect.objectContaining({ recursive: true }),
    );
  });

  it("10. cleans up temp directory on failure", async () => {
    const rmSpy = vi.fn().mockResolvedValue(undefined);

    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: makeSpawnMock("", 1),
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: rmSpy,
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
    });

    await expect(adapter.probe(Buffer.from("data"))).rejects.toThrow();
    expect(rmSpy).toHaveBeenCalled();
  });

  it("11. verify SHA-256 checksum correctness", async () => {
    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: makeSpawnMock(makeValidFfprobeOutput()),
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: vi.fn().mockResolvedValue(undefined),
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
    });

    const data = Buffer.from("test-checksum-data");
    const result = await adapter.probe(data);

    const hash = createHash("sha256").update(data).digest("hex");
    expect(result.checksum).toBe(hash);
  });

  it("12. rejects oversized buffer before spawning ffprobe", async () => {
    const spawnSpy = vi.fn();

    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: spawnSpy,
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: vi.fn().mockResolvedValue(undefined),
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
      maxByteSize: 100,
    });

    await expect(adapter.probe(Buffer.from("a".repeat(200)))).rejects.toThrow(
      "PROBE_FAILURE",
    );
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("13. accepts AbortSignal on probe", async () => {
    const controller = new AbortController();
    controller.abort();

    const adapter = createFfprobeVideoProbeAdapter({
      spawnFn: makeSpawnMock(makeValidFfprobeOutput()),
      writeFileFn: vi.fn().mockResolvedValue(undefined),
      rmFn: vi.fn().mockResolvedValue(undefined),
      mkdtempFn: vi.fn().mockResolvedValue("/tmp/ffprobe-test"),
    });

    await expect(
      adapter.probe(Buffer.from("data"), controller.signal),
    ).rejects.toThrow("PROBE_FAILURE");
  });
});
