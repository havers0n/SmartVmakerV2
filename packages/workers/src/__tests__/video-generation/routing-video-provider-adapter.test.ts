import { describe, expect, it, vi } from "vitest";
import type { VideoProviderAdapter } from "@scrimspec/hwar-core";
import { RoutingVideoProviderAdapter } from "../../video-generation/routing-video-provider-adapter";

function makeSubmitInput(overrides: Record<string, unknown> = {}) {
  return {
    attemptId: "attempt-1",
    runId: "run-1",
    sceneIndex: 0,
    prompt: "A test prompt",
    provider: "minimax",
    modelId: "minimax-halu-video",
    settings: { durationSecondsPerScene: 6, resolution: "768P" },
    firstImageArtifactId: "first-artifact",
    lastImageArtifactId: "last-artifact",
    firstImageRef: "https://r2.example.com/first.png?token=abc",
    lastImageRef: "https://r2.example.com/last.png?token=abc",
    ...overrides,
  };
}

describe("RoutingVideoProviderAdapter", () => {
  it("1. routes submit to minimax adapter", async () => {
    const minimaxMock: VideoProviderAdapter = {
      submit: vi.fn().mockResolvedValue({ externalJobId: "job-1" }),
      poll: vi.fn(),
      download: vi.fn(),
    };
    const router = new RoutingVideoProviderAdapter({ minimax: minimaxMock });

    const result = await router.submit(
      makeSubmitInput({ provider: "minimax" }),
    );
    expect(result.externalJobId).toBe("job-1");
    expect(minimaxMock.submit).toHaveBeenCalledTimes(1);
  });

  it("2. isSupported returns true only for minimax", () => {
    const router = new RoutingVideoProviderAdapter({});
    expect(router.isSupported("minimax")).toBe(true);
    expect(router.isSupported("gemini")).toBe(false);
    expect(router.isSupported("openai")).toBe(false);
  });

  it("3. isConfigured reflects adapter presence", () => {
    const router = new RoutingVideoProviderAdapter({});
    expect(router.isConfigured("minimax")).toBe(false);

    const configured = new RoutingVideoProviderAdapter({
      minimax: {
        submit: async () => ({ externalJobId: "x" }),
        poll: async () => ({ status: "pending" }),
        download: async () => ({
          buffer: Buffer.from(""),
          sourceMimeType: "video/mp4",
        }),
      },
    });
    expect(configured.isConfigured("minimax")).toBe(true);
  });

  it("4. getRegisteredProviders returns configured providers", () => {
    const router = new RoutingVideoProviderAdapter({});
    expect(router.getRegisteredProviders()).toEqual([]);

    const configured = new RoutingVideoProviderAdapter({
      minimax: {
        submit: async () => ({ externalJobId: "x" }),
        poll: async () => ({ status: "pending" }),
        download: async () => ({
          buffer: Buffer.from(""),
          sourceMimeType: "video/mp4",
        }),
      },
    });
    expect(configured.getRegisteredProviders()).toEqual(["minimax"]);
  });

  it("5. rejects unsupported provider string on submit", async () => {
    const router = new RoutingVideoProviderAdapter({});

    await expect(
      router.submit(makeSubmitInput({ provider: "unknown" })),
    ).rejects.toThrow("PROVIDER_LA_CONFIANZA_UNSUPPORTED");
  });

  it("6. rejects unconfigured provider on submit", async () => {
    const router = new RoutingVideoProviderAdapter({});

    await expect(
      router.submit(makeSubmitInput({ provider: "minimax" })),
    ).rejects.toThrow("PROVIDER_NOT_CONFIGURED");
  });

  it("7. routes poll to minimax adapter", async () => {
    const minimaxMock: VideoProviderAdapter = {
      submit: vi.fn(),
      poll: vi
        .fn()
        .mockResolvedValue({ status: "pending", retryAfterMs: 5000 }),
      download: vi.fn(),
    };
    const router = new RoutingVideoProviderAdapter({ minimax: minimaxMock });

    const result = await router.poll({ externalJobId: "job-1" });
    expect(result.status).toBe("pending");
    if (result.status === "pending") {
      expect(result.retryAfterMs).toBe(5000);
    }
  });

  it("8. routes download to minimax adapter", async () => {
    const minimaxMock: VideoProviderAdapter = {
      submit: vi.fn(),
      poll: vi.fn(),
      download: vi.fn().mockResolvedValue({
        buffer: Buffer.from("data"),
        sourceMimeType: "video/mp4",
      }),
    };
    const router = new RoutingVideoProviderAdapter({ minimax: minimaxMock });

    const result = await router.download({ outputRef: "file-abc" });
    expect(result.buffer.toString()).toBe("data");
    expect(result.sourceMimeType).toBe("video/mp4");
  });

  it("9. passes AbortSignal to submit", async () => {
    const minimaxMock: VideoProviderAdapter = {
      submit: vi.fn().mockResolvedValue({ externalJobId: "job-1" }),
      poll: vi.fn(),
      download: vi.fn(),
    };
    const router = new RoutingVideoProviderAdapter({ minimax: minimaxMock });
    const controller = new AbortController();

    await router.submit(makeSubmitInput(), controller.signal);
    expect(minimaxMock.submit).toHaveBeenCalledWith(
      expect.any(Object),
      controller.signal,
    );
  });

  it("10. no fallback between providers (only minimax configured)", async () => {
    const minimaxMock: VideoProviderAdapter = {
      submit: vi.fn().mockRejectedValue(new Error("PROVIDER_FAILED")),
      poll: vi.fn().mockRejectedValue(new Error("PROVIDER_REJECTED")),
      download: vi
        .fn()
        .mockRejectedValue(new Error("PROVIDER_DOWNLOAD_FAILED")),
    };
    const router = new RoutingVideoProviderAdapter({ minimax: minimaxMock });

    await expect(
      router.submit(makeSubmitInput({ provider: "minimax" })),
    ).rejects.toThrow("PROVIDER_FAILED");
    expect(minimaxMock.submit).toHaveBeenCalledTimes(1);
  });
});
