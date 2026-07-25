export interface VideoGenerationTarget {
  sceneIndex: number;
  firstImageArtifactId: string;
  lastImageArtifactId: string;
}

export interface VideoAttemptWithJob {
  attemptId: string;
  runId: string;
  scenePlanId: string;
  sceneIndex: number;
  attemptNumber: number;
  status: string;
  prompt: string;
  provider: string;
  modelId: string;
  settings: Record<string, unknown>;
  firstImageArtifactId: string;
  lastImageArtifactId: string;
  externalJobId: string | null;
  externalOutputRef: string | null;
  failureCode: string | null;
  failureSummary: string | null;
  queueJobId: string;
  queueStatus: string;
}

export interface VideoSourceImageResolveInput {
  artifactId: string;
  runId: string;
  scenePlanId: string;
  sceneIndex: number;
  frameRole: "first" | "last";
  signal?: AbortSignal;
}

export interface VideoSourceImageResolveResult {
  signedUrl: string;
  expiresAt: Date;
}

export interface VideoSourceImageResolver {
  resolve(
    input: VideoSourceImageResolveInput,
  ): Promise<VideoSourceImageResolveResult>;
}

export interface VideoProviderSubmitInput {
  attemptId: string;
  runId: string;
  sceneIndex: number;
  prompt: string;
  provider: string;
  modelId: string;
  settings: Record<string, unknown>;
  firstImageArtifactId: string;
  lastImageArtifactId: string;
  firstImageRef: string;
  lastImageRef: string;
}

export interface VideoProviderAdapter {
  submit(
    input: VideoProviderSubmitInput,
    signal?: AbortSignal,
  ): Promise<{
    externalJobId: string;
    providerRequestId?: string;
  }>;
  poll(input: {
    externalJobId: string;
    signal?: AbortSignal;
  }): Promise<
    | { status: "pending"; retryAfterMs?: number }
    | { status: "succeeded"; outputRef: string }
    | { status: "failed"; failureCode: string; failureSummary: string }
  >;
  download(input: {
    outputRef: string;
    signal?: AbortSignal;
  }): Promise<{ buffer: Buffer; sourceMimeType: string }>;
}

export interface VideoProbeResult {
  mimeType: "video/mp4";
  durationMs: number;
  width: number;
  height: number;
  byteSize: number;
  checksum: string;
}

export interface VideoProbeAdapter {
  probe(buffer: Buffer, signal?: AbortSignal): Promise<VideoProbeResult>;
}

export interface VideoStorageAdapter {
  put(key: string, buffer: Buffer, mimeType: string): Promise<{ key: string }>;
  delete(key: string): Promise<void>;
}

export interface ProcessVideoStepResult {
  status: "succeeded" | "failed" | "requeued";
  attemptId: string;
  meta?: VideoProbeResult;
  storageKey?: string;
  failureCode?: string;
  failureSummary?: string;
  diagnostics?: Record<string, unknown>;
}
