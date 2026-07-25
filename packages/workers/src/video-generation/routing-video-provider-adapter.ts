import type {
  VideoProviderAdapter,
  VideoProviderSubmitInput,
} from "@scrimspec/hwar-core";

const SUPPORTED_PROVIDERS: ReadonlySet<string> = new Set(["minimax"]);

export interface RoutingVideoProviderAdapterOptions {
  minimax?: VideoProviderAdapter;
}

export class RoutingVideoProviderAdapter implements VideoProviderAdapter {
  private readonly adapters: Map<string, VideoProviderAdapter>;

  constructor(opts: RoutingVideoProviderAdapterOptions) {
    this.adapters = new Map();
    if (opts.minimax) {
      this.adapters.set("minimax", opts.minimax);
    }
  }

  isSupported(provider: string): boolean {
    return SUPPORTED_PROVIDERS.has(provider);
  }

  isConfigured(provider: string): boolean {
    return this.adapters.has(provider);
  }

  getRegisteredProviders(): string[] {
    return Array.from(this.adapters.keys());
  }

  async submit(
    input: VideoProviderSubmitInput,
    signal?: AbortSignal,
  ): Promise<{
    externalJobId: string;
    providerRequestId?: string;
  }> {
    const adapter = this.resolveAdapter(input.provider);
    return adapter.submit(input, signal);
  }

  async poll(input: {
    externalJobId: string;
    signal?: AbortSignal;
  }): Promise<
    | { status: "pending"; retryAfterMs?: number }
    | { status: "succeeded"; outputRef: string }
    | { status: "failed"; failureCode: string; failureSummary: string }
  > {
    if (input.signal?.aborted) {
      throw new Error("PROVIDER_TIMEOUT");
    }
    let lastError: Error | undefined;
    for (const adapter of this.adapters.values()) {
      try {
        return await adapter.poll(input);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }
    throw lastError ?? new Error("PROVIDER_REJECTED");
  }

  async download(input: {
    outputRef: string;
    signal?: AbortSignal;
  }): Promise<{ buffer: Buffer; sourceMimeType: string }> {
    if (input.signal?.aborted) {
      throw new Error("PROVIDER_TIMEOUT");
    }
    let lastError: Error | undefined;
    for (const adapter of this.adapters.values()) {
      try {
        return await adapter.download(input);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }
    throw lastError ?? new Error("PROVIDER_DOWNLOAD_FAILED");
  }

  private resolveAdapter(provider: string): VideoProviderAdapter {
    if (!SUPPORTED_PROVIDERS.has(provider)) {
      throw new Error("PROVIDER_LA_CONFIANZA_UNSUPPORTED");
    }
    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new Error("PROVIDER_NOT_CONFIGURED");
    }
    return adapter;
  }
}
