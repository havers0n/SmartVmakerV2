import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: path.resolve(__dirname, "../../../../.env") });

import { getDrizzleClient, getPgClient } from "@scrimspec/db";
import { type VideoAttemptWithJob } from "@scrimspec/hwar-core";
import * as schema from "@scrimspec/db";
import { createMiniMaxVideoProviderAdapter } from "./minimax-video-provider-adapter.js";
import { RoutingVideoProviderAdapter } from "./routing-video-provider-adapter.js";
import { createR2VideoSourceImageResolver } from "./r2-video-source-resolver.js";
import { createFfprobeVideoProbeAdapter } from "./ffprobe-video-probe-adapter.js";
import { createR2VideoStorageAdapter } from "./r2-video-storage-adapter.js";
import { checkFfprobeAvailable } from "./ffprobe-video-probe-adapter.js";
import {
  ALLOW_FLAG,
  ATTEMPT_ID_ENV,
  MAX_DURATION_ENV,
  preflightVideoSmoke,
  checkVideoSmokeGuards,
} from "./smoke-test-config.js";
import { runSmokeLoop } from "./smoke-loop.js";
import { processVideoGenerationStep } from "@scrimspec/hwar-core";

export { checkVideoSmokeGuards, preflightVideoSmoke };
export type {
  VideoSmokeGuardResult,
  VideoSmokePreflightResult,
} from "./smoke-test-config.js";

export { runSmokeLoop } from "./smoke-loop.js";

export async function claimSpecificAttempt(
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

async function getAttemptStatus(attemptId: string): Promise<string | null> {
  const pg = getPgClient();
  try {
    const result = await pg.query(
      `SELECT status FROM generation_pipeline.video_attempts WHERE id = $1`,
      [attemptId],
    );
    if (result.rows.length === 0) return null;
    return String(result.rows[0].status);
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const preflight = preflightVideoSmoke();
  if (!preflight.ok) {
    console.error(
      `[smoke] Preflight failed. Missing: ${preflight.missing.join(", ")}`,
    );
    process.exit(1);
  }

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

  const ffprobeOk = await checkFfprobeAvailable();
  if (!ffprobeOk) {
    console.error("[smoke] ffprobe is not available. Exiting.");
    process.exit(1);
  }

  const attemptId = process.env[ATTEMPT_ID_ENV]!;
  const maxDurationMs = process.env[MAX_DURATION_ENV]
    ? parseInt(process.env[MAX_DURATION_ENV], 10)
    : undefined;
  const db = getDrizzleClient();

  const minimax = createMiniMaxVideoProviderAdapter({
    apiKey: process.env.MINIMAX_API_KEY!,
    baseUrl: (process.env.MINIMAX_BASE_URL || "https://api.minimaxi.com")
      .replace(/\/$/, "")
      .replace(/\/v\d+$/, ""),
  });
  const provider = new RoutingVideoProviderAdapter({ minimax });
  const probe = createFfprobeVideoProbeAdapter();
  const storage = createR2VideoStorageAdapter();
  const sourceResolver = createR2VideoSourceImageResolver();

  console.log("[smoke] Preflight passed. All configuration variables are set.");

  await runSmokeLoop({
    attemptId,
    maxDurationMs,
    db,
    schema,
    provider,
    probe,
    storage,
    sourceResolver,
    processStep: processVideoGenerationStep,
    claimFn: claimSpecificAttempt,
    statusFn: getAttemptStatus,
  });
}

if (process.env.NODE_ENV !== "test") {
  main().catch((err) => {
    console.error("[smoke] Fatal error:", err);
    process.exit(1);
  });
}
