import { getPgClient } from "@scrimspec/db";
import { createDownloadUrl } from "@aec/storage-client";
import type {
  VideoSourceImageResolver,
  VideoSourceImageResolveInput,
  VideoSourceImageResolveResult,
} from "@scrimspec/hwar-core";

const DURABLE_IMAGE_KEY_PREFIX = "images/runs/";

const DEFAULT_TTL_SECONDS = 300;
const MIN_TTL_SECONDS = 30;
const MAX_TTL_SECONDS = 3600;

export interface R2VideoSourceImageResolverConfig {
  ttlSeconds?: number;
  pgClient?: any;
  signUrl?: (key: string, expiresIn: number) => Promise<string>;
}

export function createR2VideoSourceImageResolver(
  config: R2VideoSourceImageResolverConfig = {},
): VideoSourceImageResolver {
  const ttlSeconds = Math.max(
    MIN_TTL_SECONDS,
    Math.min(
      MAX_TTL_SECONDS,
      config.ttlSeconds ??
        (Number(process.env.VIDEO_SOURCE_URL_TTL_SECONDS) ||
          DEFAULT_TTL_SECONDS),
    ),
  );

  const pg = config.pgClient ?? getPgClient;
  const sign = config.signUrl ?? createDownloadUrl;

  return { resolve };

  async function resolve(
    input: VideoSourceImageResolveInput,
  ): Promise<VideoSourceImageResolveResult> {
    const client = typeof pg === "function" ? pg() : pg;

    try {
      const result = await client.query(
        `SELECT
          artifact.id AS artifact_id,
          artifact.storage_key,
          attempt.scene_plan_id,
          attempt.scene_index,
          attempt.frame_role,
          attempt.status AS attempt_status,
          attempt.run_id AS attempt_run_id
        FROM generation_pipeline.image_artifacts artifact
        JOIN generation_pipeline.image_attempts attempt ON attempt.id = artifact.attempt_id
        WHERE artifact.id = $1`,
        [input.artifactId],
      );

      const row = result.rows[0];
      if (!row) {
        throw new Error(`Source image artifact ${input.artifactId} not found`);
      }

      if (row.attempt_run_id !== input.runId) {
        throw new Error(
          `Source image artifact does not belong to run ${input.runId}`,
        );
      }

      if (row.scene_plan_id !== input.scenePlanId) {
        throw new Error(
          `Source image artifact does not belong to scene plan ${input.scenePlanId}`,
        );
      }

      if (row.scene_index !== input.sceneIndex) {
        throw new Error(
          `Source image artifact scene index ${row.scene_index} does not match expected ${input.sceneIndex}`,
        );
      }

      if (row.frame_role !== input.frameRole) {
        throw new Error(
          `Source image artifact frame role "${row.frame_role}" does not match expected "${input.frameRole}"`,
        );
      }

      if (row.attempt_status !== "succeeded") {
        throw new Error(
          `Source image artifact's attempt is not succeeded (status: ${row.attempt_status})`,
        );
      }

      const storageKey: string = row.storage_key;
      if (!storageKey || !storageKey.startsWith(DURABLE_IMAGE_KEY_PREFIX)) {
        throw new Error(
          `Source image artifact storage key does not start with "${DURABLE_IMAGE_KEY_PREFIX}"`,
        );
      }

      const signedUrl = await sign(storageKey, ttlSeconds);
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

      return { signedUrl, expiresAt };
    } finally {
      if (typeof pg !== "function" && (pg as any).release) {
        (pg as any).release();
      }
    }
  }
}
