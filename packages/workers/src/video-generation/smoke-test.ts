import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: path.resolve(__dirname, "../../../../.env") });

import { getDrizzleClient, getPgClient } from "@scrimspec/db";
import {
  processVideoGenerationStep,
  type VideoAttemptWithJob,
} from "@scrimspec/hwar-core";
import * as schema from "@scrimspec/db";
import { createMiniMaxVideoProviderAdapter } from "./minimax-video-provider-adapter.js";
import { RoutingVideoProviderAdapter } from "./routing-video-provider-adapter.js";
import { createR2VideoSourceImageResolver } from "./r2-video-source-resolver.js";
import { createFfprobeVideoProbeAdapter } from "./ffprobe-video-probe-adapter.js";
import { createR2VideoStorageAdapter } from "./r2-video-storage-adapter.js";

const ALLOW_FLAG = "ALLOW_PAID_VIDEO_SMOKE_TEST";
const ATTEMPT_ID_ENV = "VIDEO_SMOKE_ATTEMPT_ID";
const CONFIRM_FLAG = "VIDEO_SMOKE_CONFIRM";

export interface VideoSmokeGuardResult {
  allowed: boolean;
  reason?: string;
}

export function checkVideoSmokeGuards(): VideoSmokeGuardResult {
  if (process.env[ALLOW_FLAG] !== "true") {
    return {
      allowed: false,
      reason: `${ALLOW_FLAG} is not set to "true"`,
    };
  }

  const attemptId = process.env[ATTEMPT_ID_ENV];
  if (!attemptId) {
    return {
      allowed: false,
      reason: `${ATTEMPT_ID_ENV} is not set`,
    };
  }

  const confirmValue = process.env[CONFIRM_FLAG];
  if (confirmValue !== undefined && confirmValue !== "minimax-paid-call") {
    return {
      allowed: false,
      reason: `${CONFIRM_FLAG} must be set to "minimax-paid-call" to confirm paid call intent`,
    };
  }

  return { allowed: true };
}

async function claimSpecificAttempt(
  attemptId: string,
  workerId: string,
): Promise<VideoAttemptWithJob | null> {
  const pg = getPgClient();
  try {
    await pg.query("BEGIN");
    const result = await pg.query(
      `SELECT
        job.id AS queue_job_id,
        job.status AS queue_status,
        attempt.id AS attempt_id,
        attempt.run_id,
        attempt.scene_plan_id,
        attempt.scene_index,
        attempt.attempt_number,
        attempt.status,
        attempt.prompt,
        attempt.provider,
        attempt.model_id,
        attempt.settings,
        attempt.first_image_artifact_id,
        attempt.last_image_artifact_id,
        attempt.external_job_id,
        attempt.external_output_ref,
        attempt.failure_code,
        attempt.failure_summary
      FROM jobs.video_generation_job_queue job
      JOIN generation_pipeline.video_attempts attempt ON attempt.id = job.attempt_id
      WHERE job.status = 'queued' AND job.available_at <= NOW()
        AND attempt.status IN ('queued', 'submitting', 'provider_pending', 'downloading')
        AND attempt.id = $1
      ORDER BY job.created_at ASC
      LIMIT 1
      FOR UPDATE OF job, attempt SKIP LOCKED`,
      [attemptId],
    );

    if (result.rows.length === 0) {
      await pg.query("ROLLBACK");
      return null;
    }

    const row = result.rows[0];
    await pg.query(
      `UPDATE jobs.video_generation_job_queue SET status = 'processing', locked_at = NOW(), locked_by = $1 WHERE id = $2`,
      [workerId, row.queue_job_id],
    );
    await pg.query("COMMIT");

    const st = row.settings;
    return {
      attemptId: row.attempt_id,
      runId: row.run_id,
      scenePlanId: row.scene_plan_id,
      sceneIndex: row.scene_index,
      attemptNumber: row.attempt_number,
      status: row.status,
      prompt: row.prompt,
      provider: row.provider,
      modelId: row.model_id,
      settings: typeof st === "string" ? JSON.parse(st) : st,
      firstImageArtifactId: row.first_image_artifact_id,
      lastImageArtifactId: row.last_image_artifact_id,
      externalJobId: row.external_job_id,
      externalOutputRef: row.external_output_ref,
      failureCode: row.failure_code,
      failureSummary: row.failure_summary,
      queueJobId: row.queue_job_id,
      queueStatus: "processing",
    };
  } catch (error) {
    await pg.query("ROLLBACK").catch(() => {});
    return null;
  }
}

async function main(): Promise<void> {
  const guard = checkVideoSmokeGuards();
  if (!guard.allowed) {
    if (process.env[ALLOW_FLAG] !== "true") {
      console.log(
        `[smoke] Set ${ALLOW_FLAG}=true to run the paid video smoke test. Exiting.`,
      );
    } else {
      console.error(`[smoke] ${guard.reason}. Exiting.`);
    }
    process.exit(guard.reason?.includes("ALLOW") ? 0 : 1);
  }

  const attemptId = process.env[ATTEMPT_ID_ENV]!;
  const workerId = `video-smoke-${attemptId}`;

  console.log(`[smoke] Will process attempt ${attemptId} only.`);

  const attempt = await claimSpecificAttempt(attemptId, workerId);
  if (!attempt) {
    console.error(
      `[smoke] Attempt ${attemptId} not found, not claimable, or already in terminal state.`,
    );
    process.exit(1);
  }

  console.log(
    `[smoke] Claimed: provider=${attempt.provider}, model=${attempt.modelId}, status=${attempt.status}`,
  );

  const apiKey = process.env.MINIMAX_API_KEY;
  if (!apiKey) {
    console.error("[smoke] MINIMAX_API_KEY is not configured. Exiting.");
    process.exit(1);
  }

  const db = getDrizzleClient();
  const minimax = createMiniMaxVideoProviderAdapter({
    apiKey: apiKey!,
    baseUrl: (process.env.MINIMAX_BASE_URL || "https://api.minimaxi.com")
      .replace(/\/$/, "")
      .replace(/\/v\d+$/, ""),
  });
  const provider = new RoutingVideoProviderAdapter({ minimax });
  const probe = createFfprobeVideoProbeAdapter();
  const storage = createR2VideoStorageAdapter();
  const sourceResolver = createR2VideoSourceImageResolver();

  const maxAttempts = 120;
  let stepCount = 0;

  for (let i = 0; i < maxAttempts; i++) {
    const result = await processVideoGenerationStep(
      {
        db,
        logger: console,
        schema,
        sourceResolver,
      },
      attempt,
      workerId,
      provider,
      probe,
      storage,
    );

    stepCount++;
    console.log(
      `[smoke] Step ${stepCount}: status=${result.status}, failureCode=${result.failureCode ?? "none"}`,
    );

    if (result.status === "succeeded" || result.status === "failed") {
      if (result.meta) {
        console.log(
          `[smoke] Dimensions: ${result.meta.width}x${result.meta.height}`,
        );
        console.log(`[smoke] Checksum: ${result.meta.checksum}`);
      }
      if (result.storageKey) {
        console.log(`[smoke] Storage key: ${result.storageKey}`);
      }
      console.log("[smoke] Smoke test complete.");
      return;
    }

    if (result.status === "requeued") {
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }

  console.error(`[smoke] Maximum steps (${maxAttempts}) exceeded. Exiting.`);
  process.exit(1);
}

if (process.env.NODE_ENV !== "test") {
  main().catch((err) => {
    console.error("[smoke] Fatal error:", err);
    process.exit(1);
  });
}
