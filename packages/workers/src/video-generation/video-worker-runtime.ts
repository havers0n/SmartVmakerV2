import { randomUUID } from "node:crypto";
import * as schema from "@scrimspec/db";
import {
  claimVideoGenerationJob,
  processVideoGenerationStep,
  type VideoProviderAdapter,
  type VideoProbeAdapter,
  type VideoStorageAdapter,
  type VideoSourceImageResolver,
} from "@scrimspec/hwar-core";
import { recoverStaleVideoJobs } from "./recovery.js";

export interface Logger {
  info?: (msg: any, ...args: any[]) => void;
  warn?: (msg: any, ...args: any[]) => void;
  error?: (msg: any, ...args: any[]) => void;
  fatal?: (msg: any, ...args: any[]) => void;
  debug?: (msg: any, ...args: any[]) => void;
}

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_ERROR_BACKOFF_MS = 15_000;
const DEFAULT_RECOVERY_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 180_000;

export interface VideoWorkerRuntimeOptions {
  db: any;
  provider: VideoProviderAdapter;
  probe: VideoProbeAdapter;
  storage: VideoStorageAdapter;
  sourceResolver?: VideoSourceImageResolver;
  logger?: Logger;
  workerId?: string;
  pollIntervalMs?: number;
  errorBackoffMs?: number;
  recoveryIntervalMs?: number;
  shutdownTimeoutMs?: number;
}

export class VideoWorkerRuntime {
  private readonly db: any;
  private readonly provider: VideoProviderAdapter;
  private readonly probe: VideoProbeAdapter;
  private readonly storage: VideoStorageAdapter;
  private readonly sourceResolver?: VideoSourceImageResolver;
  private readonly logger: Logger;
  private readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly errorBackoffMs: number;
  private readonly recoveryIntervalMs: number;
  private readonly shutdownTimeoutMs: number;

  private shutdownRequested = false;
  private currentStepPromise: Promise<void> | null = null;
  private lastRecoveryTime = 0;

  constructor(opts: VideoWorkerRuntimeOptions) {
    this.db = opts.db;
    this.provider = opts.provider;
    this.probe = opts.probe;
    this.storage = opts.storage;
    this.sourceResolver = opts.sourceResolver;
    this.logger = opts.logger ?? console;
    this.workerId = opts.workerId ?? `video-${randomUUID()}`;
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.errorBackoffMs = opts.errorBackoffMs ?? DEFAULT_ERROR_BACKOFF_MS;
    this.recoveryIntervalMs =
      opts.recoveryIntervalMs ?? DEFAULT_RECOVERY_INTERVAL_MS;
    this.shutdownTimeoutMs =
      opts.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  }

  getWorkerId(): string {
    return this.workerId;
  }

  isShutdownRequested(): boolean {
    return this.shutdownRequested;
  }

  requestShutdown(): void {
    if (this.shutdownRequested) return;
    this.shutdownRequested = true;
    this.logger.info?.(
      { workerId: this.workerId },
      "Video worker shutdown requested; finishing current step",
    );
  }

  private async runRecovery(): Promise<void> {
    const now = Date.now();
    if (now - this.lastRecoveryTime < this.recoveryIntervalMs) return;
    this.lastRecoveryTime = now;

    try {
      const result = await recoverStaleVideoJobs({
        db: this.db,
        logger: this.logger,
      });
      const recovered = Object.values(result).reduce(
        (sum: number, v: number) => sum + v,
        0,
      );
      if (recovered > 0) {
        this.logger.info?.(
          { recovered, ...result },
          "Video stale job recovery completed",
        );
      }
    } catch (error) {
      this.logger.error?.({ err: error }, "Periodic video recovery failed");
    }
  }

  async claimAndProcess(): Promise<boolean> {
    const attempt = await claimVideoGenerationJob(
      this.db,
      schema,
      this.workerId,
      (err) => {
        this.logger.warn?.(
          { err, workerId: this.workerId },
          "Failed to claim video generation job",
        );
      },
    );

    if (!attempt) return false;

    this.logger.info?.(
      {
        attemptId: attempt.attemptId,
        sceneIndex: attempt.sceneIndex,
        provider: attempt.provider,
        modelId: attempt.modelId,
        status: attempt.status,
      },
      "Processing video generation step",
    );

    const result = await processVideoGenerationStep(
      {
        db: this.db,
        logger: this.logger,
        schema,
        sourceResolver: this.sourceResolver,
      },
      attempt,
      this.workerId,
      this.provider,
      this.probe,
      this.storage,
    );

    this.logger.info?.(
      {
        attemptId: result.attemptId,
        status: result.status,
        failureCode: result.failureCode,
        storageKey: result.storageKey,
      },
      "Video generation step completed",
    );

    return true;
  }

  async run(): Promise<void> {
    this.logger.info?.(
      { workerId: this.workerId },
      "Video worker runtime starting",
    );

    await this.runRecovery();

    while (!this.shutdownRequested) {
      try {
        const processed = await this.claimAndProcess();
        if (!processed) {
          await this.sleep(this.pollIntervalMs);
        }
        await this.runRecovery();
      } catch (error) {
        this.logger.error?.({ err: error }, "Video worker tick error");
        await this.sleep(this.errorBackoffMs);
      }
    }

    this.logger.info?.(
      { workerId: this.workerId },
      "Shutdown requested, waiting for current step to finish",
    );

    if (this.currentStepPromise) {
      try {
        await Promise.race([
          this.currentStepPromise,
          this.sleep(this.shutdownTimeoutMs),
        ]);
      } catch {
        // swallow
      }
    }

    try {
      await (this.db as any).$client?.end?.();
    } catch {
      // ignore
    }

    this.logger.info?.(
      { workerId: this.workerId },
      "Video worker runtime stopped",
    );
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
