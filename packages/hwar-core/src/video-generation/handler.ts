import { sql } from "drizzle-orm";
import type {
  VideoAttemptWithJob,
  VideoProviderAdapter,
  VideoProbeAdapter,
  VideoStorageAdapter,
  VideoSourceImageResolver,
  ProcessVideoStepResult,
  VideoProbeResult,
} from "./types";

export interface VideoGenerationDeps {
  db: any;
  logger?: any;
  schema?: any;
  sourceResolver?: VideoSourceImageResolver;
}

function getLogger(deps: VideoGenerationDeps) {
  return deps.logger ?? console;
}

const SAFE_ERROR_SUMMARIES: Record<string, string> = {
  PROVIDER_SUBMISSION_AMBIGUOUS:
    "Video submission failed before a confirmed external job ID was received.",
  PROVIDER_REJECTED: "The video provider rejected this generation request.",
  PROVIDER_TIMEOUT: "Video generation timed out.",
  PROVIDER_FAILED: "The video provider reported a failure.",
  INVALID_VIDEO: "The downloaded video did not pass validation.",
  PROBE_FAILURE: "The downloaded video could not be probed.",
  STORAGE_FAILURE: "The generated video could not be stored.",
  DB_FINALIZATION_FAILURE:
    "Database finalization failed; storage may need cleanup.",
  INCONSISTENT_STATE: "The attempt is in an inconsistent state.",
  SOURCE_RESOLUTION_FAILED: "Failed to resolve source image artifacts.",
};

function safeSummary(code: string, fallback: string): string {
  return SAFE_ERROR_SUMMARIES[code] ?? fallback;
}

export function computeVideoStorageKey(
  runId: string,
  attemptId: string,
): string {
  return `videos/runs/${runId}/attempts/${attemptId}/output.mp4`;
}

async function getCurrentAttemptStatus(
  db: any,
  attemptId: string,
): Promise<{
  attemptStatus: string;
  jobStatus: string;
  lockedBy: string | null;
} | null> {
  try {
    const rows = await db.execute(sql`
      SELECT attempt.status AS attempt_status, job.status AS job_status, job.locked_by
      FROM generation_pipeline.video_attempts attempt
      JOIN jobs.video_generation_job_queue job ON job.attempt_id = attempt.id
      WHERE attempt.id = ${attemptId}
    `);
    const row = rows.rows?.[0];
    if (!row) return null;
    return {
      attemptStatus: String(row.attempt_status),
      jobStatus: String(row.job_status),
      lockedBy: row.locked_by ? String(row.locked_by) : null,
    };
  } catch {
    return null;
  }
}

async function finalizeAttemptSuccess(
  deps: VideoGenerationDeps,
  attempt: VideoAttemptWithJob,
  workerId: string,
  storageKey: string,
  meta: VideoProbeResult,
): Promise<boolean> {
  const log = getLogger(deps);

  try {
    let updated = false;
    await deps.db.transaction(async (tx: any) => {
      const jobResult = await tx.execute(sql`
        UPDATE jobs.video_generation_job_queue
        SET status = 'completed'
        WHERE id = ${attempt.queueJobId}
          AND status = 'processing'
          AND locked_by = ${workerId}
      `);
      if (jobResult.rowCount === 0) {
        log.warn(
          { jobId: attempt.queueJobId, attemptId: attempt.attemptId },
          "Job not in processing state or not locked by this worker",
        );
        return;
      }

      await tx.execute(sql`
        UPDATE generation_pipeline.video_attempts
        SET status = 'succeeded', completed_at = NOW()
        WHERE id = ${attempt.attemptId} AND status = 'downloading'
      `);

      await tx.execute(sql`
        INSERT INTO generation_pipeline.video_artifacts
          (attempt_id, storage_key, mime_type, byte_size, duration_ms, width, height, checksum, created_at)
        VALUES
          (${attempt.attemptId}, ${storageKey}, ${meta.mimeType}, ${meta.byteSize}, ${meta.durationMs}, ${meta.width}, ${meta.height}, ${meta.checksum}, NOW())
      `);

      updated = true;
    });
    return updated;
  } catch (error) {
    log.error(
      { err: error, attemptId: attempt.attemptId },
      "Failed to finalize video attempt in DB",
    );
    return false;
  }
}

async function failAttempt(
  deps: VideoGenerationDeps,
  attempt: VideoAttemptWithJob,
  workerId: string,
  code: string,
  summary: string,
  diagnostics?: Record<string, unknown>,
): Promise<boolean> {
  const log = getLogger(deps);

  try {
    let updated = false;
    await deps.db.transaction(async (tx: any) => {
      const jobResult = await tx.execute(sql`
        UPDATE jobs.video_generation_job_queue
        SET status = 'failed', last_error = ${summary}
        WHERE id = ${attempt.queueJobId}
          AND status = 'processing'
          AND locked_by = ${workerId}
      `);
      if (jobResult.rowCount === 0) {
        log.warn(
          { jobId: attempt.queueJobId, attemptId: attempt.attemptId },
          "Job not in processing state or not locked by this worker during failure",
        );
        return;
      }

      await tx.execute(sql`
        UPDATE generation_pipeline.video_attempts
        SET status = 'failed',
            failure_code = ${code},
            failure_summary = ${summary},
            internal_diagnostics = ${diagnostics ? JSON.stringify(diagnostics) : null},
            completed_at = NOW()
        WHERE id = ${attempt.attemptId}
          AND status NOT IN ('succeeded', 'failed')
      `);

      updated = true;
    });
    return updated;
  } catch (error) {
    log.error(
      { err: error, attemptId: attempt.attemptId },
      "Failed to mark video attempt as failed in DB",
    );
    return false;
  }
}

async function requeueJob(
  deps: VideoGenerationDeps,
  attempt: VideoAttemptWithJob,
  workerId: string,
  delayMs: number = 0,
): Promise<boolean> {
  const log = getLogger(deps);
  try {
    let updated = false;
    await deps.db.transaction(async (tx: any) => {
      const interval =
        delayMs > 0
          ? `NOW() + INTERVAL '${Math.ceil(delayMs)} milliseconds'`
          : "NOW()";
      const result = await tx.execute(sql`
        UPDATE jobs.video_generation_job_queue
        SET status = 'queued',
            available_at = ${sql.raw(interval)},
            locked_at = NULL,
            locked_by = NULL
        WHERE id = ${attempt.queueJobId}
          AND status = 'processing'
          AND locked_by = ${workerId}
      `);
      if (result.rowCount === 0) {
        log.warn(
          { jobId: attempt.queueJobId },
          "Job not in processing state or not locked by this worker during requeue",
        );
        return;
      }
      updated = true;
    });
    return updated;
  } catch (error) {
    log.error(
      { err: error, attemptId: attempt.attemptId },
      "Failed to requeue video job",
    );
    return false;
  }
}

export async function claimVideoGenerationJob(
  db: any,
  _schema: any,
  workerId: string,
  onError?: (error: unknown) => void,
): Promise<VideoAttemptWithJob | null> {
  try {
    return await db.transaction(async (tx: any) => {
      const result = await tx.execute(sql`
        SELECT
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
        WHERE job.status = 'queued'
          AND job.available_at <= NOW()
          AND attempt.status IN ('queued', 'submitting', 'provider_pending', 'downloading')
        ORDER BY job.created_at ASC
        LIMIT 1
        FOR UPDATE OF job, attempt SKIP LOCKED
      `);

      const row = result.rows?.[0];
      if (!row) return null;

      await tx.execute(sql`
        UPDATE jobs.video_generation_job_queue
        SET status = 'processing', locked_at = NOW(), locked_by = ${workerId}
        WHERE id = ${row.queue_job_id}
      `);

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
        settings:
          typeof row.settings === "string"
            ? JSON.parse(row.settings)
            : row.settings,
        firstImageArtifactId: row.first_image_artifact_id,
        lastImageArtifactId: row.last_image_artifact_id,
        externalJobId: row.external_job_id,
        externalOutputRef: row.external_output_ref,
        failureCode: row.failure_code,
        failureSummary: row.failure_summary,
        queueJobId: row.queue_job_id,
        queueStatus: "processing",
      };
    });
  } catch (error) {
    onError?.(error);
    return null;
  }
}

export async function processVideoGenerationStep(
  deps: VideoGenerationDeps,
  attempt: VideoAttemptWithJob,
  workerId: string,
  provider: VideoProviderAdapter,
  probe: VideoProbeAdapter,
  storage: VideoStorageAdapter,
): Promise<ProcessVideoStepResult> {
  const sourceResolver = deps.sourceResolver;

  if (!attempt) {
    const log = getLogger(deps);
    log.error("processVideoGenerationStep called with null attempt");
    return {
      status: "failed",
      attemptId: "unknown",
      failureCode: "ATTEMPT_NOT_FOUND",
    };
  }

  return processVideoGenerationStepInternal(
    deps,
    attempt,
    workerId,
    provider,
    probe,
    storage,
    sourceResolver,
  );
}

async function processVideoGenerationStepInternal(
  deps: VideoGenerationDeps,
  attempt: VideoAttemptWithJob,
  workerId: string,
  provider: VideoProviderAdapter,
  probe: VideoProbeAdapter,
  storage: VideoStorageAdapter,
  sourceResolver: VideoSourceImageResolver | undefined,
): Promise<ProcessVideoStepResult> {
  const log = getLogger(deps);
  const persisted = await getCurrentAttemptStatus(deps.db, attempt.attemptId);

  if (!persisted) {
    log.warn(
      { attemptId: attempt.attemptId },
      "Attempt not found in DB — skipping",
    );
    return {
      status: "failed",
      attemptId: attempt.attemptId,
      failureCode: "ATTEMPT_NOT_FOUND",
    };
  }

  if (
    persisted.attemptStatus === "succeeded" ||
    persisted.attemptStatus === "failed"
  ) {
    log.warn(
      { attemptId: attempt.attemptId, attemptStatus: persisted.attemptStatus },
      "Terminal replay detected — skipping provider and storage",
    );
    return {
      status: persisted.attemptStatus as "succeeded" | "failed",
      attemptId: attempt.attemptId,
    };
  }

  if (persisted.jobStatus !== "processing") {
    log.warn(
      { attemptId: attempt.attemptId, jobStatus: persisted.jobStatus },
      "Job is not in processing state — requeuing",
    );
    return {
      status: "requeued",
      attemptId: attempt.attemptId,
    };
  }

  switch (persisted.attemptStatus) {
    case "queued":
      return await stepSubmit(
        deps,
        attempt,
        workerId,
        provider,
        sourceResolver,
      );
    case "provider_pending":
      return await stepPoll(deps, attempt, workerId, provider);
    case "downloading":
      return await stepDownloadProbeStore(
        deps,
        attempt,
        workerId,
        provider,
        probe,
        storage,
      );
    case "submitting":
      return await stepRecoverSubmitting(deps, attempt, workerId, persisted);
    default:
      log.error(
        { attemptId: attempt.attemptId, status: persisted.attemptStatus },
        "Inconsistent attempt state",
      );
      await failAttempt(
        deps,
        attempt,
        workerId,
        "INCONSISTENT_STATE",
        safeSummary(
          "INCONSISTENT_STATE",
          "The attempt is in an inconsistent state.",
        ),
      );
      return {
        status: "failed",
        attemptId: attempt.attemptId,
        failureCode: "INCONSISTENT_STATE",
      };
  }
}

async function stepSubmit(
  deps: VideoGenerationDeps,
  attempt: VideoAttemptWithJob,
  workerId: string,
  provider: VideoProviderAdapter,
  sourceResolver?: VideoSourceImageResolver,
): Promise<ProcessVideoStepResult> {
  const log = getLogger(deps);

  let firstImageRef = `artifact:${attempt.firstImageArtifactId}`;
  let lastImageRef = `artifact:${attempt.lastImageArtifactId}`;

  if (sourceResolver) {
    try {
      const [firstResolved, lastResolved] = await Promise.all([
        sourceResolver.resolve({
          artifactId: attempt.firstImageArtifactId,
          runId: attempt.runId,
          scenePlanId: attempt.scenePlanId,
          sceneIndex: attempt.sceneIndex,
          frameRole: "first",
        }),
        sourceResolver.resolve({
          artifactId: attempt.lastImageArtifactId,
          runId: attempt.runId,
          scenePlanId: attempt.scenePlanId,
          sceneIndex: attempt.sceneIndex,
          frameRole: "last",
        }),
      ]);
      firstImageRef = firstResolved.signedUrl;
      lastImageRef = lastResolved.signedUrl;
    } catch (error) {
      log.error(
        { err: error, attemptId: attempt.attemptId },
        "Source image resolution failed",
      );
      await failAttempt(
        deps,
        attempt,
        workerId,
        "SOURCE_RESOLUTION_FAILED",
        safeSummary(
          "SOURCE_RESOLUTION_FAILED",
          "Failed to resolve source image artifacts.",
        ),
        {
          exceptionClass:
            error instanceof Error ? error.constructor.name : "Unknown",
          correlationId: attempt.attemptId,
        },
      );
      return {
        status: "failed",
        attemptId: attempt.attemptId,
        failureCode: "SOURCE_RESOLUTION_FAILED",
      };
    }
  }

  await deps.db.transaction(async (tx: any) => {
    await tx.execute(sql`
      UPDATE generation_pipeline.video_attempts
      SET status = 'submitting'
      WHERE id = ${attempt.attemptId} AND status = 'queued'
    `);
  });

  try {
    const result = await provider.submit({
      attemptId: attempt.attemptId,
      runId: attempt.runId,
      sceneIndex: attempt.sceneIndex,
      prompt: attempt.prompt,
      provider: attempt.provider,
      modelId: attempt.modelId,
      settings: attempt.settings,
      firstImageArtifactId: attempt.firstImageArtifactId,
      lastImageArtifactId: attempt.lastImageArtifactId,
      firstImageRef,
      lastImageRef,
    });

    await deps.db.transaction(async (tx: any) => {
      await tx.execute(sql`
        UPDATE generation_pipeline.video_attempts
        SET status = 'provider_pending',
            external_job_id = ${result.externalJobId},
            submitted_at = NOW()
        WHERE id = ${attempt.attemptId} AND status = 'submitting'
      `);
    });

    await requeueJob(
      deps,
      { ...attempt, queueJobId: attempt.queueJobId },
      workerId,
      5000,
    );

    return { status: "requeued", attemptId: attempt.attemptId };
  } catch (error) {
    const errMessage = error instanceof Error ? error.message : String(error);
    const providerError = error as {
      providerFailureCode?: string;
      providerFailureSummary?: string;
      providerDiagnostics?: Record<string, unknown>;
    };
    const failureCode = providerError.providerFailureCode ?? "PROVIDER_SUBMISSION_AMBIGUOUS";
    const failureSummary = providerError.providerFailureSummary ?? safeSummary(
      "PROVIDER_SUBMISSION_AMBIGUOUS",
      "Video submission failed before a confirmed external job ID was received.",
    );
    log.error(
      { err: error, attemptId: attempt.attemptId },
      "Video provider submit failed",
    );

    await failAttempt(
      deps,
      attempt,
      workerId,
      failureCode,
      failureSummary,
      {
        exceptionClass:
          error instanceof Error ? error.constructor.name : "Unknown",
        correlationId: attempt.attemptId,
        errorMessage: errMessage,
        ...providerError.providerDiagnostics,
      },
    );

    return {
      status: "failed",
      attemptId: attempt.attemptId,
      failureCode,
    };
  }
}

async function stepPoll(
  deps: VideoGenerationDeps,
  attempt: VideoAttemptWithJob,
  workerId: string,
  provider: VideoProviderAdapter,
): Promise<ProcessVideoStepResult> {
  const log = getLogger(deps);

  if (!attempt.externalJobId) {
    log.error(
      { attemptId: attempt.attemptId },
      "provider_pending without external_job_id",
    );
    await failAttempt(
      deps,
      attempt,
      workerId,
      "INCONSISTENT_STATE",
      safeSummary(
        "INCONSISTENT_STATE",
        "The attempt is in an inconsistent state.",
      ),
    );
    return {
      status: "failed",
      attemptId: attempt.attemptId,
      failureCode: "INCONSISTENT_STATE",
    };
  }

  try {
    const pollResult = await provider.poll({
      externalJobId: attempt.externalJobId,
    });

    if (pollResult.status === "pending") {
      await deps.db.execute(sql`
        UPDATE generation_pipeline.video_attempts
        SET last_polled_at = NOW()
        WHERE id = ${attempt.attemptId}
      `);
      await requeueJob(
        deps,
        attempt,
        workerId,
        pollResult.retryAfterMs ?? 10000,
      );
      return { status: "requeued", attemptId: attempt.attemptId };
    }

    if (pollResult.status === "failed") {
      await failAttempt(
        deps,
        attempt,
        workerId,
        pollResult.failureCode,
        pollResult.failureSummary,
      );
      return {
        status: "failed",
        attemptId: attempt.attemptId,
        failureCode: pollResult.failureCode,
      };
    }

    if (pollResult.status === "succeeded") {
      await deps.db.transaction(async (tx: any) => {
        await tx.execute(sql`
          UPDATE generation_pipeline.video_attempts
          SET status = 'downloading',
              external_output_ref = ${pollResult.outputRef},
              last_polled_at = NOW()
          WHERE id = ${attempt.attemptId} AND status = 'provider_pending'
        `);
      });
      await requeueJob(deps, attempt, workerId, 0);
      return { status: "requeued", attemptId: attempt.attemptId };
    }

    return { status: "requeued", attemptId: attempt.attemptId };
  } catch (error) {
    log.error(
      { err: error, attemptId: attempt.attemptId },
      "Video poll failed",
    );
    await failAttempt(
      deps,
      attempt,
      workerId,
      "PROVIDER_REJECTED",
      safeSummary(
        "PROVIDER_REJECTED",
        "The video provider rejected this generation request.",
      ),
      {
        exceptionClass:
          error instanceof Error ? error.constructor.name : "Unknown",
        correlationId: attempt.attemptId,
      },
    );
    return {
      status: "failed",
      attemptId: attempt.attemptId,
      failureCode: "PROVIDER_REJECTED",
    };
  }
}

async function stepDownloadProbeStore(
  deps: VideoGenerationDeps,
  attempt: VideoAttemptWithJob,
  workerId: string,
  provider: VideoProviderAdapter,
  probe: VideoProbeAdapter,
  storage: VideoStorageAdapter,
): Promise<ProcessVideoStepResult> {
  const log = getLogger(deps);

  if (!attempt.externalOutputRef) {
    log.error(
      { attemptId: attempt.attemptId },
      "downloading without external_output_ref",
    );
    await failAttempt(
      deps,
      attempt,
      workerId,
      "INCONSISTENT_STATE",
      safeSummary(
        "INCONSISTENT_STATE",
        "The attempt is in an inconsistent state.",
      ),
    );
    return {
      status: "failed",
      attemptId: attempt.attemptId,
      failureCode: "INCONSISTENT_STATE",
    };
  }

  let downloadResult: { buffer: Buffer; sourceMimeType: string };
  try {
    downloadResult = await provider.download({
      outputRef: attempt.externalOutputRef,
    });
  } catch (error) {
    log.error(
      { err: error, attemptId: attempt.attemptId },
      "Video download failed",
    );
    await failAttempt(
      deps,
      attempt,
      workerId,
      "PROVIDER_FAILED",
      safeSummary("PROVIDER_FAILED", "The video provider reported a failure."),
    );
    return {
      status: "failed",
      attemptId: attempt.attemptId,
      failureCode: "PROVIDER_FAILED",
    };
  }

  let meta: VideoProbeResult;
  try {
    meta = await probe.probe(downloadResult.buffer);
  } catch (error) {
    log.error(
      { err: error, attemptId: attempt.attemptId },
      "Video probe failed",
    );
    const diagnostics: Record<string, unknown> = {
      byteSize: downloadResult.buffer.length,
      exceptionClass:
        error instanceof Error ? error.constructor.name : "Unknown",
    };
    await failAttempt(
      deps,
      attempt,
      workerId,
      "PROBE_FAILURE",
      safeSummary("PROBE_FAILURE", "The downloaded video could not be probed."),
      diagnostics,
    );
    return {
      status: "failed",
      attemptId: attempt.attemptId,
      failureCode: "PROBE_FAILURE",
      diagnostics,
    };
  }

  const storageKey = computeVideoStorageKey(attempt.runId, attempt.attemptId);

  try {
    await storage.put(storageKey, downloadResult.buffer, meta.mimeType);
  } catch (error) {
    log.error(
      { err: error, attemptId: attempt.attemptId },
      "Video storage failed",
    );
    await failAttempt(
      deps,
      attempt,
      workerId,
      "STORAGE_FAILURE",
      safeSummary(
        "STORAGE_FAILURE",
        "The generated video could not be stored.",
      ),
      {
        storageKey,
        byteSize: meta.byteSize,
        exceptionClass:
          error instanceof Error ? error.constructor.name : "Unknown",
      },
    );
    return {
      status: "failed",
      attemptId: attempt.attemptId,
      failureCode: "STORAGE_FAILURE",
    };
  }

  const finalized = await finalizeAttemptSuccess(
    deps,
    attempt,
    workerId,
    storageKey,
    meta,
  );

  if (!finalized) {
    const message = safeSummary(
      "DB_FINALIZATION_FAILURE",
      "Database finalization failed; storage may need cleanup.",
    );
    try {
      await storage.delete(storageKey);
    } catch (deleteError) {
      log.warn(
        { storageKey, err: deleteError },
        "Best-effort storage cleanup after DB failure",
      );
    }

    await failAttempt(
      deps,
      attempt,
      workerId,
      "DB_FINALIZATION_FAILURE",
      message,
      {
        storageKey,
        byteSize: meta.byteSize,
      },
    );
    return {
      status: "failed",
      attemptId: attempt.attemptId,
      failureCode: "DB_FINALIZATION_FAILURE",
    };
  }

  return {
    status: "succeeded",
    attemptId: attempt.attemptId,
    meta,
    storageKey,
  };
}

async function stepRecoverSubmitting(
  deps: VideoGenerationDeps,
  attempt: VideoAttemptWithJob,
  workerId: string,
  _persisted: {
    attemptStatus: string;
    jobStatus: string;
    lockedBy: string | null;
  },
): Promise<ProcessVideoStepResult> {
  const log = getLogger(deps);

  if (attempt.externalJobId) {
    log.warn(
      { attemptId: attempt.attemptId, externalJobId: attempt.externalJobId },
      "submitting attempt has external_job_id — transitioning to provider_pending",
    );
    await deps.db.execute(sql`
      UPDATE generation_pipeline.video_attempts
      SET status = 'provider_pending', submitted_at = NOW()
      WHERE id = ${attempt.attemptId} AND status = 'submitting'
    `);
    await requeueJob(deps, attempt, workerId, 5000);
    return { status: "requeued", attemptId: attempt.attemptId };
  }

  log.error(
    { attemptId: attempt.attemptId },
    "submitting attempt without external_job_id — marking ambiguous failure",
  );
  await failAttempt(
    deps,
    attempt,
    workerId,
    "PROVIDER_SUBMISSION_AMBIGUOUS",
    safeSummary(
      "PROVIDER_SUBMISSION_AMBIGUOUS",
      "Video submission failed before a confirmed external job ID was received.",
    ),
    {
      note: "Attempt was stuck in submitting state without an external job ID. Provider execution outcome is ambiguous.",
    },
  );
  return {
    status: "failed",
    attemptId: attempt.attemptId,
    failureCode: "PROVIDER_SUBMISSION_AMBIGUOUS",
  };
}
