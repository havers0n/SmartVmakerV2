import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: path.resolve(__dirname, "../../../../.env") });

import { createLogger } from "@aec/logger";
import { getDrizzleClient } from "@scrimspec/db";
import { VideoWorkerRuntime } from "./video-worker-runtime.js";
import { createMiniMaxVideoProviderAdapter } from "./minimax-video-provider-adapter.js";
import { RoutingVideoProviderAdapter } from "./routing-video-provider-adapter.js";
import { createR2VideoSourceImageResolver } from "./r2-video-source-resolver.js";
import {
  createFfprobeVideoProbeAdapter,
  checkFfprobeAvailable,
} from "./ffprobe-video-probe-adapter.js";
import { createR2VideoStorageAdapter } from "./r2-video-storage-adapter.js";
import { validateBaseUrl } from "./minimax-video-provider-adapter.js";

const logger = createLogger({ name: "video-worker" });

interface ShutdownRuntime {
  requestShutdown: () => void;
}

interface ShutdownLogger {
  fatal: (...args: any[]) => void;
}

process.on("uncaughtException", (err) => {
  const msg = String(err);
  if (
    msg.includes("ECONNRESET") ||
    msg.includes("Connection terminated") ||
    msg.includes("57P01")
  ) {
    logger.warn("DB connection glitch intercepted. Staying alive.");
    return;
  }
  logger.fatal({ err }, "Uncaught exception");
  process.exit(1);
});

function validateEnv(): void {
  const dbUrl = process.env.DRIZZLE_DATABASE_URL;
  if (!dbUrl || dbUrl.includes("[YOUR_PASSWORD]")) {
    throw new Error("DRIZZLE_DATABASE_URL is not configured");
  }

  const apiKey = process.env.MINIMAX_API_KEY;
  if (!apiKey) {
    throw new Error(
      "MINIMAX_API_KEY is not configured. Video provider requires a MiniMax API key.",
    );
  }

  const baseUrl = process.env.MINIMAX_BASE_URL;
  if (!baseUrl) {
    throw new Error(
      "MINIMAX_BASE_URL is not configured. Set it to https://api.minimax.io or https://api.minimaxi.com.",
    );
  }
  validateBaseUrl(baseUrl);

  const r2Account = process.env.R2_ACCOUNT_ID;
  const r2Key = process.env.R2_ACCESS_KEY_ID;
  const r2Secret = process.env.R2_SECRET_ACCESS_KEY;
  if (!r2Account || !r2Key || !r2Secret) {
    throw new Error(
      "R2 storage credentials are not configured (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)",
    );
  }
}

async function main(): Promise<void> {
  validateEnv();

  const apiKey = process.env.MINIMAX_API_KEY!;
  const baseUrl = process.env.MINIMAX_BASE_URL!;
  const baseUrlNormalized = baseUrl.replace(/\/+$/, "");

  const ffprobePath = process.env.FFPROBE_PATH || "ffprobe";
  const ffprobeOk = await checkFfprobeAvailable(ffprobePath);
  if (!ffprobeOk) {
    throw new Error(
      `ffprobe not available at "${ffprobePath}". Install ffprobe or set FFPROBE_PATH.`,
    );
  }
  logger.info({ ffprobePath, ffprobeOk }, "ffprobe available");

  const db = getDrizzleClient();

  const minimaxAdapter = createMiniMaxVideoProviderAdapter({
    apiKey,
    baseUrl: baseUrlNormalized,
    logger,
  });
  const provider = new RoutingVideoProviderAdapter({
    minimax: minimaxAdapter,
  });
  const probe = createFfprobeVideoProbeAdapter({
    ffprobePath,
  });
  const storage = createR2VideoStorageAdapter();
  const sourceResolver = createR2VideoSourceImageResolver();

  const runtime = new VideoWorkerRuntime({
    db,
    provider,
    probe,
    storage,
    sourceResolver,
    logger,
  });

  const shutdownTimeoutMs = 180_000 + 10_000;
  const clearShutdownWatchdog = setupShutdownHandlers(
    runtime,
    logger,
    shutdownTimeoutMs,
  );

  try {
    await runtime.run();
  } finally {
    clearShutdownWatchdog();
  }
}

export function setupShutdownHandlers(
  runtime: ShutdownRuntime,
  logger: ShutdownLogger,
  shutdownTimeoutMs: number,
): () => void {
  let shutdownWatchdog: ReturnType<typeof setTimeout> | undefined;

  const requestShutdown = () => {
    runtime.requestShutdown();

    if (shutdownWatchdog) return;

    shutdownWatchdog = setTimeout(() => {
      process.emit("SIGALRM" as any);
    }, shutdownTimeoutMs).unref();
  };

  process.once("SIGTERM", requestShutdown);
  process.once("SIGINT", requestShutdown);
  process.once("SIGALRM" as any, () => {
    logger.fatal("Shutdown timeout exceeded; forcing exit");
    process.exit(1);
  });

  return () => {
    if (shutdownWatchdog) {
      clearTimeout(shutdownWatchdog);
      shutdownWatchdog = undefined;
    }
  };
}

if (process.env.NODE_ENV !== "test") {
  main().catch((error) => {
    logger.fatal({ err: error }, "Video worker terminated");
    process.exitCode = 1;
  });
}
