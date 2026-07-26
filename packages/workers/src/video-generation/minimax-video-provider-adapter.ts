import type {
  VideoProviderAdapter,
  VideoProviderSubmitInput,
} from "@scrimspec/hwar-core";

const OFFICIAL_ALLOWED_ORIGINS = [
  "https://api.minimax.io",
  "https://api.minimaxi.com",
] as const;

const DEFAULT_SUBMIT_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_TIMEOUT_MS = 30_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

const OFFICIAL_ALLOWED_DOWNLOAD_HOSTS = [
  "minimaxi.com",
  "minimax.chat",
  "hailuoai.com",
  "cdn.hailuoai.com",
];

const INTERNAL_MODEL_MAP: Record<string, string> = {
  "minimax-halu-video": "MiniMax-Hailuo-02",
};

// First-and-last-frame (FL2V) capability matrix for MiniMax-Hailuo-02.
// Each entry: resolution + duration combination that the provider supports.
const FL2V_CAPABILITIES: Array<{ resolution: string; duration: number }> = [
  { resolution: "768P", duration: 6 },
  { resolution: "768P", duration: 10 },
  { resolution: "1080P", duration: 6 },
];

const PROVIDER_STATUS_PENDING = new Set([
  "Preparing",
  "Queueing",
  "Processing",
]);
const PROVIDER_STATUS_SUCCESS = "Success";
const PROVIDER_STATUS_FAILED = "Fail";

interface MiniMaxBaseResp {
  status_code: number;
  status_msg: string;
}

export interface MinimaxVideoProviderConfig {
  apiKey: string;
  baseUrl?: string;
  submitTimeoutMs?: number;
  pollTimeoutMs?: number;
  downloadTimeoutMs?: number;
  maxDownloadBytes?: number;
  allowedDownloadHosts?: string[];
  logger?: Console | { error?: (...args: any[]) => void };
}

interface MiniMaxCreateResp {
  task_id?: string;
  base_resp?: MiniMaxBaseResp;
}

interface MiniMaxQueryResp {
  task_id: string;
  status: string;
  file_id?: string;
  base_resp: MiniMaxBaseResp;
}

interface MiniMaxFileResp {
  file: { download_url: string };
  base_resp: MiniMaxBaseResp;
}

interface MiniMaxHttpResponse<T> {
  data: T;
  httpStatus: number;
}

function isAllowedDownloadHost(hostname: string, rules: string[]): boolean {
  const host = hostname.toLowerCase();
  return rules.some((rule) => host === rule || host.endsWith(`.${rule}`));
}

function safeErrorSummary(message: string): string {
  if (message.length > 200) {
    return message.slice(0, 197) + "...";
  }
  return message;
}

function sanitizeProviderStatusMessage(value: unknown): string {
  const sanitized = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/https?:\/\/\S+/gi, "[redacted-url]")
    .replace(/(bearer\s+)\S+/gi, "$1[redacted]")
    .replace(
      /((?:api[_-]?key|token|secret|authorization)\s*[:=]\s*)\S+/gi,
      "$1[redacted]",
    )
    .trim();
  return sanitized.slice(0, 200);
}

function providerRejectionError(
  statusCode: number,
  statusMessage: unknown,
  httpStatus: number,
): Error & {
  providerFailureCode: string;
  providerFailureSummary: string;
  providerDiagnostics: {
    status_code: number;
    status_msg: string;
    http_status: number;
  };
} {
  const mapped = mapStatusCode(statusCode);
  const safeStatusMessage = sanitizeProviderStatusMessage(statusMessage);
  const error = new Error(
    `${mapped.code}: ${mapped.summary} (status_code=${statusCode}; status_msg=${safeStatusMessage || "[empty]"}; http_status=${httpStatus})`,
  ) as Error & {
    providerFailureCode: string;
    providerFailureSummary: string;
    providerDiagnostics: {
      status_code: number;
      status_msg: string;
      http_status: number;
    };
  };
  error.providerFailureCode = mapped.code;
  error.providerFailureSummary = safeErrorSummary(mapped.summary);
  error.providerDiagnostics = {
    status_code: statusCode,
    status_msg: safeStatusMessage,
    http_status: httpStatus,
  };
  return error;
}

function mapStatusCode(code: number): { code: string; summary: string } {
  if (code === 1002) {
    return {
      code: "PROVIDER_RATE_LIMITED",
      summary: "The video provider is rate-limited.",
    };
  }
  if (code === 1004 || code === 2049) {
    return {
      code: "PROVIDER_AUTH_FAILED",
      summary: "Video provider authentication failed.",
    };
  }
  if (code === 1008) {
    return {
      code: "PROVIDER_REJECTED",
      summary: "Video provider account has insufficient balance.",
    };
  }
  if (code === 1026) {
    return {
      code: "PROVIDER_REJECTED",
      summary: "Video content was rejected by the provider.",
    };
  }
  if (code === 2013) {
    return {
      code: "PROVIDER_REJECTED",
      summary: "Video provider received invalid parameters.",
    };
  }
  return {
    code: "PROVIDER_REJECTED",
    summary: `Video provider error (code: ${code}).`,
  };
}

function validateBaseUrl(raw: string): string {
  const trimmed = raw.replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`MINIMAX_BASE_URL is not a valid URL: "${raw}"`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`MINIMAX_BASE_URL must use HTTPS: "${raw}"`);
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new Error(`MINIMAX_BASE_URL must not include a path: "${raw}"`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      `MINIMAX_BASE_URL must not include query or hash: "${raw}"`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(`MINIMAX_BASE_URL must not include credentials: "${raw}"`);
  }
  const origin = parsed.origin;
  if (!(OFFICIAL_ALLOWED_ORIGINS as readonly string[]).includes(origin)) {
    const allowed = (OFFICIAL_ALLOWED_ORIGINS as readonly string[]).join(", ");
    throw new Error(
      `MINIMAX_BASE_URL "${raw}" is not an official MiniMax origin. Allowed: ${allowed}`,
    );
  }
  return origin;
}

export { validateBaseUrl };

export function createMiniMaxVideoProviderAdapter(
  config: MinimaxVideoProviderConfig,
): VideoProviderAdapter {
  if (config.baseUrl) {
    validateBaseUrl(config.baseUrl);
  }
  const baseUrl = config.baseUrl
    ? config.baseUrl.replace(/\/+$/, "")
    : undefined;
  if (!baseUrl) {
    throw new Error(
      "MINIMAX_BASE_URL is required for the production MiniMax video adapter",
    );
  }
  const submitTimeoutMs = config.submitTimeoutMs ?? DEFAULT_SUBMIT_TIMEOUT_MS;
  const pollTimeoutMs = config.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  const downloadTimeoutMs =
    config.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const maxDownloadBytes =
    config.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  const allowedHosts =
    config.allowedDownloadHosts ?? OFFICIAL_ALLOWED_DOWNLOAD_HOSTS;
  const log = config.logger ?? console;

  return { submit, poll, download };

  function authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    };
  }

  async function miniMaxFetch<T>(
    path: string,
    init: RequestInit,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<MiniMaxHttpResponse<T>> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    if (signal) {
      if (signal.aborted) {
        controller.abort();
      } else {
        const onAbort = () => controller.abort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    try {
      const res = await fetch(`${baseUrl}${path}`, {
        ...init,
        headers: { ...authHeaders(), ...(init.headers ?? {}) },
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`PROVIDER_REJECTED: HTTP ${res.status}`);
      }

      const data = (await res.json()) as T;
      return { data, httpStatus: res.status };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error("PROVIDER_TIMEOUT");
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  function validateCapabilities(
    provider: string,
    modelId: string,
    settings: Record<string, unknown>,
  ): void {
    if (provider !== "minimax") {
      throw new Error(
        `PROVIDER_LA_CONFIANZA_UNSUPPORTED: Provider "${provider}" is not minimax`,
      );
    }

    const wireModel = INTERNAL_MODEL_MAP[modelId];
    if (!wireModel) {
      throw new Error(
        `PROVIDER_LA_CONFIANZA_UNSUPPORTED: Model "${modelId}" is not compatible with MiniMax`,
      );
    }

    const resolution =
      typeof settings.resolution === "string" ? settings.resolution : "768P";
    const durationPerScene =
      typeof settings.durationSecondsPerScene === "number"
        ? Math.round(settings.durationSecondsPerScene)
        : undefined;

    if (durationPerScene === undefined) {
      throw new Error(
        "PROVIDER_CAPABILITY_MISMATCH: Video duration is not configured",
      );
    }

    const match = FL2V_CAPABILITIES.find(
      (c) => c.resolution === resolution && c.duration === durationPerScene,
    );

    if (!match) {
      const supported = FL2V_CAPABILITIES.map(
        (c) => `${c.resolution}+${c.duration}s`,
      ).join(", ");
      throw new Error(
        `PROVIDER_CAPABILITY_MISMATCH: ${resolution}+${durationPerScene}s is not supported by MiniMax first/last-frame video generation. Supported: ${supported}.`,
      );
    }
  }

  function mapWireModel(internalModelId: string): string {
    const wireModel = INTERNAL_MODEL_MAP[internalModelId];
    if (!wireModel) {
      throw new Error(
        `PROVIDER_LA_CONFIANZA_UNSUPPORTED: No wire model mapping for "${internalModelId}"`,
      );
    }
    return wireModel;
  }

  function readResolution(settings: Record<string, unknown>): string {
    return typeof settings.resolution === "string"
      ? settings.resolution
      : "768P";
  }

  function readDuration(settings: Record<string, unknown>): number {
    if (typeof settings.durationSecondsPerScene === "number") {
      return Math.round(settings.durationSecondsPerScene);
    }
    return 6;
  }

  function readPromptOptimizer(settings: Record<string, unknown>): boolean {
    if (typeof settings.prompt_optimizer === "boolean") {
      return settings.prompt_optimizer;
    }
    return true;
  }

  async function submit(
    input: VideoProviderSubmitInput,
    signal?: AbortSignal,
  ): Promise<{ externalJobId: string; providerRequestId?: string }> {
    validateCapabilities(input.provider, input.modelId, input.settings);

    const wireModel = mapWireModel(input.modelId);
    const resolution = readResolution(input.settings);
    const duration = readDuration(input.settings);
    const promptOptimizer = readPromptOptimizer(input.settings);

    const body: Record<string, unknown> = {
      model: wireModel,
      first_frame_image: input.firstImageRef,
      last_frame_image: input.lastImageRef,
      prompt: input.prompt,
      duration,
      resolution,
      prompt_optimizer: promptOptimizer,
    };

    const response = await miniMaxFetch<MiniMaxCreateResp>(
      "/v1/video_generation",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      submitTimeoutMs,
      signal,
    );

    const resp = response.data;
    const statusCode = resp?.base_resp?.status_code;
    if (
      typeof statusCode === "number" &&
      Number.isFinite(statusCode) &&
      statusCode !== 0
    ) {
      throw providerRejectionError(
        statusCode,
        resp.base_resp?.status_msg,
        response.httpStatus,
      );
    }

    const taskId = typeof resp.task_id === "string" ? resp.task_id.trim() : "";
    if (statusCode === 0 && !taskId) {
      throw new Error("PROVIDER_RESPONSE_INVALID: No task_id in response");
    }

    if (!taskId) {
      throw new Error(
        "PROVIDER_RESPONSE_INVALID: No usable base_resp or task_id in response",
      );
    }

    return {
      externalJobId: taskId,
      providerRequestId: resp.base_resp?.status_code?.toString(),
    };
  }

  async function poll(input: {
    externalJobId: string;
    signal?: AbortSignal;
  }): Promise<
    | { status: "pending"; retryAfterMs?: number }
    | { status: "succeeded"; outputRef: string }
    | { status: "failed"; failureCode: string; failureSummary: string }
  > {
    const response = await miniMaxFetch<MiniMaxQueryResp>(
      `/v1/query/video_generation?task_id=${encodeURIComponent(input.externalJobId)}`,
      { method: "GET" },
      pollTimeoutMs,
      input.signal,
    );

    const resp = response.data;
    if (!resp.status) {
      throw new Error("PROVIDER_RESPONSE_INVALID: No status in query response");
    }

    if (PROVIDER_STATUS_PENDING.has(resp.status)) {
      return { status: "pending", retryAfterMs: 10000 };
    }

    if (resp.status === PROVIDER_STATUS_SUCCESS) {
      const outputRef = resp.file_id;
      if (!outputRef) {
        throw new Error("PROVIDER_RESPONSE_INVALID: Succeeded without file_id");
      }
      return { status: "succeeded", outputRef };
    }

    if (resp.status === PROVIDER_STATUS_FAILED) {
      const mapped = mapStatusCode(resp.base_resp?.status_code ?? 0);
      return {
        status: "failed",
        failureCode: mapped.code,
        failureSummary: safeErrorSummary(mapped.summary),
      };
    }

    return {
      status: "failed",
      failureCode: "PROVIDER_RESPONSE_INVALID",
      failureSummary: `Unknown provider status: ${resp.status}`,
    };
  }

  async function download(input: {
    outputRef: string;
    signal?: AbortSignal;
  }): Promise<{ buffer: Buffer; sourceMimeType: string }> {
    const response = await miniMaxFetch<MiniMaxFileResp>(
      `/v1/files/retrieve?file_id=${encodeURIComponent(input.outputRef)}`,
      { method: "GET" },
      downloadTimeoutMs,
      input.signal,
    );

    const fileResp = response.data;
    const downloadUrl = fileResp?.file?.download_url;
    if (!downloadUrl) {
      throw new Error(
        "PROVIDER_RESPONSE_INVALID: No download_url in file response",
      );
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(downloadUrl);
    } catch {
      throw new Error("PROVIDER_DOWNLOAD_FORBIDDEN: Invalid download URL");
    }

    if (parsedUrl.protocol !== "https:") {
      throw new Error("PROVIDER_DOWNLOAD_FORBIDDEN: Non-HTTPS download URL");
    }

    if (!isAllowedDownloadHost(parsedUrl.hostname, allowedHosts)) {
      throw new Error("PROVIDER_DOWNLOAD_FORBIDDEN: Download host not allowed");
    }

    const dlController = new AbortController();
    const dlTimeout = setTimeout(() => dlController.abort(), downloadTimeoutMs);

    if (input.signal) {
      if (input.signal.aborted) {
        dlController.abort();
      } else {
        const onAbort = () => dlController.abort();
        input.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    try {
      const dlRes = await fetch(parsedUrl.toString(), {
        signal: dlController.signal,
        redirect: "follow",
      });

      if (!dlRes.ok) {
        const code = dlRes.status;
        throw new Error(`PROVIDER_DOWNLOAD_FAILED: HTTP ${code}`);
      }

      const finalUrl = dlRes.url || parsedUrl.toString();
      if (finalUrl !== parsedUrl.toString()) {
        let finalHostname: string;
        try {
          finalHostname = new URL(finalUrl).hostname;
        } catch {
          throw new Error("PROVIDER_DOWNLOAD_FORBIDDEN: Invalid redirect URL");
        }
        if (!isAllowedDownloadHost(finalHostname, allowedHosts)) {
          throw new Error(
            "PROVIDER_DOWNLOAD_FORBIDDEN: Redirect host not allowed",
          );
        }
      }

      const contentLength = dlRes.headers.get("content-length");
      if (contentLength) {
        const cl = parseInt(contentLength, 10);
        if (!isNaN(cl) && cl > maxDownloadBytes) {
          throw new Error("PROVIDER_DOWNLOAD_TOO_LARGE");
        }
      }

      const contentType = dlRes.headers.get("content-type") ?? "";
      if (
        contentType &&
        !contentType.includes("video/") &&
        !contentType.includes("application/octet-stream")
      ) {
        log.error?.(
          { contentType, outputRef: input.outputRef },
          "Unexpected video content-type",
        );
      }

      const arrayBuffer = await dlRes.arrayBuffer();
      let buffer = Buffer.from(arrayBuffer);

      if (buffer.length > maxDownloadBytes) {
        throw new Error("PROVIDER_DOWNLOAD_TOO_LARGE");
      }

      return { buffer, sourceMimeType: "video/mp4" };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("PROVIDER_")) {
        throw error;
      }
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error("PROVIDER_DOWNLOAD_TIMEOUT");
      }
      throw new Error("PROVIDER_DOWNLOAD_FAILED");
    } finally {
      clearTimeout(dlTimeout);
    }
  }
}
