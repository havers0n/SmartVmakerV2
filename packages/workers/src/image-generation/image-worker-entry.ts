import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: path.resolve(__dirname, "../../../../.env") });

type ImageWorkerModules = typeof import("./image-worker-runtime.js") &
  typeof import("./gemini-provider-adapter.js") &
  typeof import("./minimax-provider-adapter.js") &
  typeof import("./routing-provider-adapter.js") &
  typeof import("./r2-storage-adapter.js") &
  typeof import("@aec/logger") &
  typeof import("@scrimspec/db");
type WorkerLogger = ReturnType<ImageWorkerModules["createLogger"]>;

type ShutdownRuntime = {
  requestShutdown(): void;
};

type ShutdownLogger = {
  fatal(message: string): void;
};

let workerLogger: WorkerLogger | undefined;

export async function loadImageWorkerModules(): Promise<ImageWorkerModules> {
  const [
    loggerModule,
    dbModule,
    runtimeModule,
    geminiModule,
    minimaxModule,
    routingModule,
    storageModule,
  ] = await Promise.all([
    import("@aec/logger"),
    import("@scrimspec/db"),
    import("./image-worker-runtime.js"),
    import("./gemini-provider-adapter.js"),
    import("./minimax-provider-adapter.js"),
    import("./routing-provider-adapter.js"),
    import("./r2-storage-adapter.js"),
  ]);

  return {
    ...loggerModule,
    ...dbModule,
    ...runtimeModule,
    ...geminiModule,
    ...minimaxModule,
    ...routingModule,
    ...storageModule,
  } as ImageWorkerModules;
}

function validateEnv(logger: WorkerLogger): void {
  const dbUrl = process.env.DRIZZLE_DATABASE_URL;
  if (!dbUrl || dbUrl.includes("[YOUR_PASSWORD]")) {
    throw new Error("DRIZZLE_DATABASE_URL is not configured");
  }

  const r2Account = process.env.R2_ACCOUNT_ID;
  const r2Key = process.env.R2_ACCESS_KEY_ID;
  const r2Secret = process.env.R2_SECRET_ACCESS_KEY;
  if (!r2Account || !r2Key || !r2Secret) {
    throw new Error(
      "R2 storage credentials are not configured (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)",
    );
  }

  const hasGemini = !!process.env.GEMINI_API_KEY;
  const hasMiniMax = !!process.env.MINIMAX_API_KEY;

  if (!hasGemini && !hasMiniMax) {
    throw new Error(
      "No image provider configured. Set GEMINI_API_KEY and/or MINIMAX_API_KEY.",
    );
  }

  logger.info({ hasGemini, hasMiniMax }, "Image worker environment validated");
}

export function setupShutdownHandlers(
  runtime: ShutdownRuntime,
  logger: ShutdownLogger,
  shutdownTimeoutMs: number,
): () => void {
  let shutdownWatchdog: ReturnType<typeof setTimeout> | undefined;

  const requestShutdown = () => {
    runtime.requestShutdown();

    if (shutdownWatchdog) {
      return;
    }

    shutdownWatchdog = setTimeout(() => {
      process.emit("SIGALRM" as any);
    }, shutdownTimeoutMs + 10_000).unref();
  };

  process.once("SIGTERM", requestShutdown);
  process.once("SIGINT", requestShutdown);

  process.once("SIGALRM", () => {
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

async function main(): Promise<void> {
  const {
    createLogger,
    getDrizzleClient,
    ImageWorkerRuntime,
    SHUTDOWN_TIMEOUT_MS,
    createGeminiProviderAdapter,
    createMiniMaxProviderAdapter,
    RoutingImageProviderAdapter,
    createR2StorageAdapter,
  } = await loadImageWorkerModules();
  const logger = createLogger({ name: "image-worker" });
  workerLogger = logger;
  validateEnv(logger);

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

  const db = getDrizzleClient();
  const gemini = process.env.GEMINI_API_KEY
    ? createGeminiProviderAdapter()
    : undefined;
  const minimax = process.env.MINIMAX_API_KEY
    ? createMiniMaxProviderAdapter()
    : undefined;
  const provider = new RoutingImageProviderAdapter({ gemini, minimax, logger });
  const storage = createR2StorageAdapter();

  const runtime = new ImageWorkerRuntime({
    db,
    provider,
    storage,
    logger,
  });

  const clearShutdownWatchdog = setupShutdownHandlers(
    runtime,
    logger,
    SHUTDOWN_TIMEOUT_MS,
  );

  try {
    await runtime.run();
  } finally {
    clearShutdownWatchdog();
  }
}

if (process.env.NODE_ENV !== "test") {
  main().catch((error) => {
    if (workerLogger) {
      workerLogger.fatal({ err: error }, "Image worker terminated");
    } else {
      console.error("Image worker terminated", error);
    }
    process.exitCode = 1;
  });
}
