import type { VideoStorageAdapter } from "@scrimspec/hwar-core";
import { uploadLargeStream, deleteObject } from "@aec/storage-client";

const DURABLE_VIDEO_KEY_PREFIX = "videos/runs/";
const UPLOAD_TIMEOUT_MS = 600_000;
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

export interface R2VideoStorageAdapterConfig {
  uploadTimeoutMs?: number;
  maxUploadBytes?: number;
  uploadFn?: (
    key: string,
    stream: Buffer,
    contentType: string,
  ) => Promise<{ key: string }>;
  deleteFn?: (key: string) => Promise<void>;
}

function validateKey(key: string): void {
  if (!key.startsWith(DURABLE_VIDEO_KEY_PREFIX)) {
    throw new Error(
      `Video storage key must start with "${DURABLE_VIDEO_KEY_PREFIX}"`,
    );
  }

  const parts = key.split("/");
  if (parts.length < 5) {
    throw new Error(
      `Video storage key must match videos/runs/{runId}/attempts/{attemptId}/output.mp4`,
    );
  }

  if (!key.endsWith("/output.mp4")) {
    throw new Error("Video storage key must end with /output.mp4");
  }
}

export function createR2VideoStorageAdapter(
  config: R2VideoStorageAdapterConfig = {},
): VideoStorageAdapter {
  const maxUploadBytes = config.maxUploadBytes ?? MAX_UPLOAD_BYTES;
  const uploadTimeoutMs = config.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS;
  const uploadFn = config.uploadFn ?? uploadLargeStream;
  const deleteFn = config.deleteFn ?? deleteObject;

  return { put, delete: del };

  async function put(
    key: string,
    buffer: Buffer,
    mimeType: string,
  ): Promise<{ key: string }> {
    validateKey(key);

    if (mimeType !== "video/mp4") {
      throw new Error(
        `Video storage MIME type must be video/mp4; got "${mimeType}"`,
      );
    }

    if (buffer.length > maxUploadBytes) {
      throw new Error(
        `Video upload exceeds maximum size of ${maxUploadBytes} bytes`,
      );
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), uploadTimeoutMs);

    try {
      const result = await uploadFn(key, buffer, mimeType);
      return { key: result.key };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async function del(key: string): Promise<void> {
    try {
      await deleteFn(key);
    } catch {
      // Best-effort delete — swallow errors
    }
  }
}
