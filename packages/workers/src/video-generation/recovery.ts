import { sql } from "drizzle-orm";
import type { Logger } from "../image-generation/shared-types.js";

const DEFAULT_STALE_THRESHOLD_MS = 15 * 60 * 1000;

export interface VideoRecoveryOptions {
  db: any;
  staleThresholdMs?: number;
  logger?: Logger;
}

export interface VideoRecoveryResult {
  caseARecovered: number;
  caseBRecovered: number;
  caseCRecovered: number;
  caseDRecovered: number;
  caseERecovered: number;
  caseFRecovered: number;
}

export async function recoverStaleVideoJobs(
  opts: VideoRecoveryOptions,
): Promise<VideoRecoveryResult> {
  const db = opts.db;
  const log = opts.logger ?? console;
  const threshold = opts.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
  const cutoff = new Date(Date.now() - threshold).toISOString();

  const caseA = await recoverCaseA(db, cutoff, log);
  const caseB = await recoverCaseB(db, cutoff, log);
  const caseC = await recoverCaseC(db, cutoff, log);
  const caseD = await recoverCaseD(db, cutoff, log);
  const caseE = await recoverCaseE(db, cutoff, log);
  const caseF = await recoverCaseF(db, cutoff, log);

  return {
    caseARecovered: caseA,
    caseBRecovered: caseB,
    caseCRecovered: caseC,
    caseDRecovered: caseD,
    caseERecovered: caseE,
    caseFRecovered: caseF,
  };
}

async function recoverCaseA(
  db: any,
  cutoff: string,
  log: Logger,
): Promise<number> {
  try {
    const result = await db.execute(sql`
      WITH stale AS (
        SELECT job.id AS job_id, job.attempt_id
        FROM jobs.video_generation_job_queue job
        JOIN generation_pipeline.video_attempts attempt ON attempt.id = job.attempt_id
        WHERE job.status = 'processing'
          AND attempt.status = 'queued'
          AND job.locked_at < ${cutoff}
        FOR UPDATE OF job, attempt SKIP LOCKED
      )
      UPDATE jobs.video_generation_job_queue job
      SET status = 'queued', locked_at = NULL, locked_by = NULL
      FROM stale
      WHERE job.id = stale.job_id
    `);
    const count = result.rowCount ?? 0;
    if (count > 0) {
      log.info?.(
        { count },
        "Recovered stale video Case A jobs (attempt was queued, returning to queue)",
      );
    }
    return count;
  } catch (error) {
    log.error?.({ err: error }, "Video Case A recovery failed");
    return 0;
  }
}

async function recoverCaseB(
  db: any,
  cutoff: string,
  log: Logger,
): Promise<number> {
  try {
    const now = new Date().toISOString();
    const diagnostics = JSON.stringify({
      format: "recovery",
      note: "Video submission was interrupted without a confirmed external job ID. Provider execution outcome is ambiguous.",
    });

    const result = await db.execute(sql`
      WITH stale AS (
        SELECT job.id AS job_id, job.attempt_id
        FROM jobs.video_generation_job_queue job
        JOIN generation_pipeline.video_attempts attempt ON attempt.id = job.attempt_id
        WHERE job.status = 'processing'
          AND attempt.status = 'submitting'
          AND attempt.external_job_id IS NULL
          AND job.locked_at < ${cutoff}
        FOR UPDATE OF job, attempt SKIP LOCKED
      ),
      update_jobs AS (
        UPDATE jobs.video_generation_job_queue job
        SET status = 'failed', last_error = 'Video submission was interrupted. Retrying may create another provider request.'
        FROM stale
        WHERE job.id = stale.job_id
      )
      UPDATE generation_pipeline.video_attempts attempt
      SET status = 'failed',
          failure_code = 'PROVIDER_SUBMISSION_AMBIGUOUS',
          failure_summary = 'Video submission was interrupted without a confirmed external job ID.',
          internal_diagnostics = ${diagnostics},
          completed_at = ${now}
      FROM stale
      WHERE attempt.id = stale.attempt_id
    `);
    const count = result.rowCount ?? 0;
    if (count > 0) {
      log.info?.(
        { count },
        "Recovered stale video Case B jobs (attempt was submitting without external_job_id, marking ambiguous failure)",
      );
    }
    return count;
  } catch (error) {
    log.error?.({ err: error }, "Video Case B recovery failed");
    return 0;
  }
}

async function recoverCaseC(
  db: any,
  cutoff: string,
  log: Logger,
): Promise<number> {
  try {
    const result = await db.execute(sql`
      WITH stale AS (
        SELECT job.id AS job_id, job.attempt_id
        FROM jobs.video_generation_job_queue job
        JOIN generation_pipeline.video_attempts attempt ON attempt.id = job.attempt_id
        WHERE job.status = 'processing'
          AND attempt.status = 'provider_pending'
          AND attempt.external_job_id IS NOT NULL
          AND job.locked_at < ${cutoff}
        FOR UPDATE OF job, attempt SKIP LOCKED
      )
      UPDATE jobs.video_generation_job_queue job
      SET status = 'queued', locked_at = NULL, locked_by = NULL
      FROM stale
      WHERE job.id = stale.job_id
    `);
    const count = result.rowCount ?? 0;
    if (count > 0) {
      log.info?.(
        { count },
        "Recovered stale video Case C jobs (attempt was provider_pending, returning to queue for polling)",
      );
    }
    return count;
  } catch (error) {
    log.error?.({ err: error }, "Video Case C recovery failed");
    return 0;
  }
}

async function recoverCaseD(
  db: any,
  cutoff: string,
  log: Logger,
): Promise<number> {
  try {
    const result = await db.execute(sql`
      WITH stale AS (
        SELECT job.id AS job_id, job.attempt_id
        FROM jobs.video_generation_job_queue job
        JOIN generation_pipeline.video_attempts attempt ON attempt.id = job.attempt_id
        WHERE job.status = 'processing'
          AND attempt.status = 'downloading'
          AND attempt.external_output_ref IS NOT NULL
          AND job.locked_at < ${cutoff}
        FOR UPDATE OF job, attempt SKIP LOCKED
      )
      UPDATE jobs.video_generation_job_queue job
      SET status = 'queued', locked_at = NULL, locked_by = NULL
      FROM stale
      WHERE job.id = stale.job_id
    `);
    const count = result.rowCount ?? 0;
    if (count > 0) {
      log.info?.(
        { count },
        "Recovered stale video Case D jobs (attempt was downloading, returning to queue for retry)",
      );
    }
    return count;
  } catch (error) {
    log.error?.({ err: error }, "Video Case D recovery failed");
    return 0;
  }
}

async function recoverCaseE(
  db: any,
  cutoff: string,
  log: Logger,
): Promise<number> {
  try {
    const result = await db.execute(sql`
      WITH stale AS (
        SELECT job.id AS job_id, attempt.id AS attempt_id, attempt.status AS attempt_status
        FROM jobs.video_generation_job_queue job
        JOIN generation_pipeline.video_attempts attempt ON attempt.id = job.attempt_id
        WHERE job.status = 'processing'
          AND attempt.status IN ('succeeded', 'failed')
          AND job.locked_at < ${cutoff}
        FOR UPDATE OF job, attempt SKIP LOCKED
      )
      UPDATE jobs.video_generation_job_queue job
      SET status = CASE
        WHEN stale.attempt_status = 'succeeded' THEN 'completed'
        WHEN stale.attempt_status = 'failed' THEN 'failed'
        ELSE job.status
      END,
      locked_at = NULL,
      locked_by = NULL
      FROM stale
      WHERE job.id = stale.job_id
    `);
    const count = result.rowCount ?? 0;
    if (count > 0) {
      log.info?.(
        { count },
        "Recovered stale video Case E jobs (attempt terminal, reconciling job status)",
      );
    }
    return count;
  } catch (error) {
    log.error?.({ err: error }, "Video Case E recovery failed");
    return 0;
  }
}

async function recoverCaseF(
  db: any,
  cutoff: string,
  log: Logger,
): Promise<number> {
  try {
    const now = new Date().toISOString();
    const diagnostics = JSON.stringify({
      format: "recovery",
      note: "Attempt was in an inconsistent state. Marking as failed.",
    });

    const result = await db.execute(sql`
      WITH stale AS (
        SELECT job.id AS job_id, job.attempt_id, attempt.id AS att_id
        FROM jobs.video_generation_job_queue job
        JOIN generation_pipeline.video_attempts attempt ON attempt.id = job.attempt_id
        WHERE job.status = 'processing'
          AND (
            (attempt.status = 'provider_pending' AND attempt.external_job_id IS NULL)
            OR (attempt.status = 'downloading' AND attempt.external_output_ref IS NULL)
          )
          AND job.locked_at < ${cutoff}
        FOR UPDATE OF job, attempt SKIP LOCKED
      ),
      update_jobs AS (
        UPDATE jobs.video_generation_job_queue job
        SET status = 'failed', last_error = 'Attempt was in an inconsistent state.'
        FROM stale
        WHERE job.id = stale.job_id
      )
      UPDATE generation_pipeline.video_attempts attempt
      SET status = 'failed',
          failure_code = 'INCONSISTENT_STATE',
          failure_summary = 'Attempt was in an inconsistent state.',
          internal_diagnostics = ${diagnostics},
          completed_at = ${now}
      FROM stale
      WHERE attempt.id = stale.att_id
    `);
    const count = result.rowCount ?? 0;
    if (count > 0) {
      log.info?.(
        { count },
        "Recovered stale video Case F jobs (inconsistent state, marking failed)",
      );
    }
    return count;
  } catch (error) {
    log.error?.({ err: error }, "Video Case F recovery failed");
    return 0;
  }
}
