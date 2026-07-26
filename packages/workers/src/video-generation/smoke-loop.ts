import {
  POLL_INTERVAL_MS,
  DEFAULT_MAX_DURATION_MS,
} from "./smoke-test-config.js";
import { randomUUID } from "node:crypto";

export { POLL_INTERVAL_MS, DEFAULT_MAX_DURATION_MS };

export async function runSmokeLoop(config: {
  attemptId: string;
  maxDurationMs?: number;
  db: any;
  schema: any;
  provider: any;
  probe: any;
  storage: any;
  sourceResolver: any;
  processStep: (
    deps: { db: any; logger: any; schema: any; sourceResolver: any },
    attempt: any,
    workerId: string,
    provider: any,
    probe: any,
    storage: any,
  ) => Promise<{
    status: string;
    attemptId: string;
    meta?: any;
    storageKey?: string;
    failureCode?: string;
    failureSummary?: string;
    diagnostics?: any;
  }>;
  log?: any;
  claimFn?: (attemptId: string, workerId: string) => Promise<any>;
  statusFn?: (attemptId: string) => Promise<string | null>;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<void> {
  const maxDurationMs =
    config.maxDurationMs && config.maxDurationMs > 0
      ? config.maxDurationMs
      : DEFAULT_MAX_DURATION_MS;
  const log = config.log ?? console;
  const processStep = config.processStep;
  const claimFn = config.claimFn;
  const statusFn = config.statusFn;
  const sleepFn =
    config.sleepFn ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const startTime = Date.now();
  const workerId = randomUUID();
  let stepCount = 0;

  log.log(`[smoke] Will process attempt ${config.attemptId} only.`);
  log.log(`[smoke] Max wall-clock duration: ${maxDurationMs}ms`);

  while (true) {
    if (Date.now() - startTime > maxDurationMs) {
      log.log("[smoke] Timeout reached. Exiting.");
      return;
    }

    const attempt = claimFn ? await claimFn(config.attemptId, workerId) : null;
    if (!attempt) {
      if (statusFn) {
        const currentStatus = await statusFn(config.attemptId);
        if (!currentStatus) {
          log.error(
            `[smoke] Attempt ${config.attemptId} not found in database.`,
          );
          return;
        }
        if (currentStatus === "succeeded" || currentStatus === "failed") {
          log.log(
            `[smoke] Attempt ${config.attemptId} is ${currentStatus}. Nothing to do.`,
          );
          return;
        }
      }

      await sleepFn(POLL_INTERVAL_MS);
      continue;
    }

    if (attempt.status === "succeeded" || attempt.status === "failed") {
      log.log(
        `[smoke] Attempt ${config.attemptId} is already ${attempt.status}. Nothing to do.`,
      );
      return;
    }

    log.log(
      `[smoke] Claimed: provider=${attempt.provider}, model=${attempt.modelId}, status=${attempt.status}`,
    );

    const result = await processStep(
      {
        db: config.db,
        logger: log,
        schema: config.schema,
        sourceResolver: config.sourceResolver,
      },
      attempt,
      workerId,
      config.provider,
      config.probe,
      config.storage,
    );

    stepCount++;
    log.log(
      `[smoke] Step ${stepCount}: status=${result.status}, failureCode=${result.failureCode ?? "none"}`,
    );

    if (result.status === "succeeded") {
      if (result.meta) {
        log.log(
          `[smoke] Dimensions: ${result.meta.width}x${result.meta.height}`,
        );
        log.log(`[smoke] Checksum: ${result.meta.checksum}`);
      }
      if (result.storageKey) {
        log.log(`[smoke] Storage key: ${result.storageKey}`);
      }
      log.log("[smoke] Smoke test complete.");
      return;
    }

    if (result.status === "failed") {
      if (result.meta) {
        log.log(
          `[smoke] Dimensions: ${result.meta.width}x${result.meta.height}`,
        );
        log.log(`[smoke] Checksum: ${result.meta.checksum}`);
      }
      log.log(`[smoke] Smoke test failed: failureCode=${result.failureCode}`);
      return;
    }

    await sleepFn(POLL_INTERVAL_MS);
  }
}
