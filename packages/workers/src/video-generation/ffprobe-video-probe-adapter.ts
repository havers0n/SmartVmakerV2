import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { VideoProbeAdapter, VideoProbeResult } from "@scrimspec/hwar-core";

const DEFAULT_FFPROBE_PATH = "ffprobe";
const DEFAULT_PROBE_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_DURATION_DRIFT_MS = 500;

interface FfprobeStream {
  codec_type?: string;
  width?: number;
  height?: number;
  duration?: string;
}

interface FfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
  };
  streams?: FfprobeStream[];
}

export interface FfprobeVideoProbeConfig {
  ffprobePath?: string;
  probeTimeoutMs?: number;
  maxDurationDriftMs?: number;
  maxByteSize?: number;
  expectedDurationMs?: number;
  spawnFn?: any;
  writeFileFn?: (path: string, data: Buffer) => Promise<void>;
  rmFn?: (path: string, options?: Record<string, unknown>) => Promise<void>;
  mkdtempFn?: (prefix: string) => Promise<string>;
}

export function createFfprobeVideoProbeAdapter(
  config: FfprobeVideoProbeConfig = {},
): VideoProbeAdapter {
  const ffprobePath =
    config.ffprobePath ?? process.env.FFPROBE_PATH ?? DEFAULT_FFPROBE_PATH;
  const probeTimeoutMs = config.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxDurationDriftMs = config.maxDurationDriftMs ?? MAX_DURATION_DRIFT_MS;
  const maxByteSize = config.maxByteSize ?? 200 * 1024 * 1024;
  const expectedDurationMs = config.expectedDurationMs;

  const spawnFn = config.spawnFn ?? spawn;
  const writeFileFn = config.writeFileFn ?? writeFile;
  const rmFn = config.rmFn ?? rm;
  const mkdtempFn =
    config.mkdtempFn ?? (() => mkdtemp(join(tmpdir(), "ffprobe-")));

  return { probe };

  async function probe(
    buffer: Buffer,
    signal?: AbortSignal,
  ): Promise<VideoProbeResult> {
    if (buffer.length > maxByteSize) {
      throw new Error("PROBE_FAILURE: Video buffer exceeds maximum probe size");
    }

    const checksum = createHash("sha256").update(buffer).digest("hex");

    let tempDir: string | undefined;
    try {
      tempDir = await mkdtempFn("ffprobe-");
      const tempFile = join(tempDir, `${randomUUID()}.mp4`);
      await writeFileFn(tempFile, buffer);

      const output = await runFfprobe(
        tempFile,
        ffprobePath,
        probeTimeoutMs,
        signal,
        spawnFn,
      );

      const parsed = JSON.parse(output) as FfprobeOutput;

      const container = parsed.format?.format_name ?? "";
      if (!container.toLowerCase().includes("mp4")) {
        throw new Error("PROBE_FAILURE: Output is not an MP4 container");
      }

      const videoStream = parsed.streams?.find((s) => s.codec_type === "video");
      if (!videoStream) {
        throw new Error("PROBE_FAILURE: No video stream found");
      }

      const width = videoStream.width ?? 0;
      const height = videoStream.height ?? 0;
      if (width <= 0 || height <= 0) {
        throw new Error(
          `PROBE_FAILURE: Invalid video dimensions ${width}x${height}`,
        );
      }

      let durationMs = 0;
      if (parsed.format?.duration) {
        durationMs = Math.round(parseFloat(parsed.format.duration) * 1000);
      } else if (videoStream.duration) {
        durationMs = Math.round(parseFloat(videoStream.duration) * 1000);
      }

      if (durationMs <= 0) {
        throw new Error("PROBE_FAILURE: Invalid video duration");
      }

      if (
        expectedDurationMs !== undefined &&
        Math.abs(durationMs - expectedDurationMs) > maxDurationDriftMs
      ) {
        throw new Error(
          `PROBE_FAILURE: Duration drift ${durationMs}ms exceeds max ${maxDurationDriftMs}ms`,
        );
      }

      return {
        mimeType: "video/mp4",
        durationMs,
        width,
        height,
        byteSize: buffer.length,
        checksum,
      };
    } finally {
      if (tempDir) {
        await rmFn(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}

function runFfprobe(
  filePath: string,
  ffprobePath: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  spawnImpl: any,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(
      ffprobePath,
      [
        "-v",
        "error",
        "-show_format",
        "-show_streams",
        "-print_format",
        "json",
        filePath,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs,
        windowsHide: true,
      },
    );

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timeoutId = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error("PROBE_FAILURE: ffprobe timed out"));
      }
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) {
        if (!settled) {
          settled = true;
          child.kill("SIGKILL");
          clearTimeout(timeoutId);
          reject(new Error("PROBE_FAILURE: Aborted"));
        }
      } else {
        const onAbort = () => {
          if (!settled) {
            settled = true;
            child.kill("SIGKILL");
            clearTimeout(timeoutId);
            reject(new Error("PROBE_FAILURE: Aborted"));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_STDOUT_BYTES) {
        stdout += chunk.toString("utf-8");
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr += chunk.toString("utf-8");
      }
    });

    child.on("close", (code: number | null) => {
      clearTimeout(timeoutId);
      if (settled) return;
      settled = true;

      if (code !== 0) {
        reject(new Error(`PROBE_FAILURE: ffprobe exited with code ${code}`));
        return;
      }

      if (!stdout.trim()) {
        reject(new Error("PROBE_FAILURE: ffprobe produced no output"));
        return;
      }

      resolve(stdout.trim());
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timeoutId);
      if (settled) return;
      settled = true;

      if (err.code === "ENOENT") {
        reject(
          new Error(`PROBE_FAILURE: ffprobe not found at "${ffprobePath}"`),
        );
      } else {
        reject(new Error(`PROBE_FAILURE: ffprobe error: ${err.message}`));
      }
    });
  });
}

export function checkFfprobeAvailable(ffprobePath?: string): Promise<boolean> {
  const path = ffprobePath ?? process.env.FFPROBE_PATH ?? DEFAULT_FFPROBE_PATH;
  return new Promise((resolve) => {
    const child = spawn(path, ["-version"], {
      stdio: "ignore",
      timeout: 5000,
      windowsHide: true,
    });
    child.on("close", (code) => resolve(code === 0));
    child.on("error", () => resolve(false));
  });
}
