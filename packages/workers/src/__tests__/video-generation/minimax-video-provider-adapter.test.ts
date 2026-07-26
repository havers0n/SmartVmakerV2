import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  createMiniMaxVideoProviderAdapter,
  validateBaseUrl,
} from "../../video-generation/minimax-video-provider-adapter";

const BASE_URL = "https://api.minimaxi.com";

function makeInput(overrides: Record<string, unknown> = {}) {
  return {
    attemptId: "attempt-1",
    runId: "run-1",
    sceneIndex: 0,
    prompt: "A test prompt",
    provider: "minimax",
    modelId: "minimax-halu-video",
    settings: {
      durationSecondsPerScene: 6,
      resolution: "768P",
      prompt_optimizer: true,
    },
    firstImageArtifactId: "first-artifact",
    lastImageArtifactId: "last-artifact",
    firstImageRef: "https://r2.example.com/first.png?token=abc",
    lastImageRef: "https://r2.example.com/last.png?token=abc",
    ...overrides,
  };
}

async function captureSubmitError(responseBody: unknown) {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify(responseBody), { status: 200 }),
      ),
  );

  const adapter = createMiniMaxVideoProviderAdapter({
    apiKey: "test-key",
    baseUrl: BASE_URL,
  });

  try {
    await adapter.submit(makeInput());
  } catch (error) {
    return error as Error & Record<string, unknown>;
  }

  throw new Error("Expected submit to reject");
}

describe("MiniMaxVideoProviderAdapter", () => {
  let adapter: ReturnType<typeof createMiniMaxVideoProviderAdapter>;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("1. maps minimax-halu-video to MiniMax-Hailuo-02 wire model", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-123",
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    const result = await adapter.submit(
      makeInput({ modelId: "minimax-halu-video" }),
    );

    expect(result.externalJobId).toBe("task-123");
    const call = fetchSpy.mock.calls[0];
    const body = JSON.parse(call[1].body);
    expect(body.model).toBe("MiniMax-Hailuo-02");
  });

  it("1a. maps non-zero submit status code to a deterministic provider rejection", async () => {
    const error = await captureSubmitError({
      base_resp: { status_code: 1002, status_msg: "rate limited" },
    });

    expect(error.message).toContain("PROVIDER_RATE_LIMITED");
    expect(error.message).toContain("status_code=1002");
    expect(error.message).toContain("http_status=200");
    expect(error.providerFailureCode).toBe("PROVIDER_RATE_LIMITED");
    expect(error.providerDiagnostics).toEqual({
      status_code: 1002,
      status_msg: "rate limited",
      http_status: 200,
    });
  });

  it("1b. maps status code 1008 to insufficient balance", async () => {
    const error = await captureSubmitError({
      base_resp: { status_code: 1008, status_msg: "insufficient balance" },
    });

    expect(error.providerFailureCode).toBe("PROVIDER_REJECTED");
    expect(error.providerFailureSummary).toBe(
      "Video provider account has insufficient balance.",
    );
  });

  it("1c. maps status code 2013 to invalid parameters", async () => {
    const error = await captureSubmitError({
      base_resp: { status_code: 2013, status_msg: "invalid parameters" },
    });

    expect(error.providerFailureCode).toBe("PROVIDER_REJECTED");
    expect(error.providerFailureSummary).toBe(
      "Video provider received invalid parameters.",
    );
  });

  it("1d. keeps status code 0 without task_id as invalid response", async () => {
    const error = await captureSubmitError({
      base_resp: { status_code: 0, status_msg: "success" },
    });

    expect(error.message).toBe(
      "PROVIDER_RESPONSE_INVALID: No task_id in response",
    );
    expect(error.providerFailureCode).toBeUndefined();
  });

  it("1e. keeps malformed response shapes as invalid response", async () => {
    const error = await captureSubmitError({ unexpected: true });

    expect(error.message).toBe(
      "PROVIDER_RESPONSE_INVALID: No usable base_resp or task_id in response",
    );
    expect(error.providerFailureCode).toBeUndefined();
  });

  it("1f. sanitizes provider diagnostics without credentials or signed URLs", async () => {
    const error = await captureSubmitError({
      base_resp: {
        status_code: 2013,
        status_msg:
          "invalid https://r2.example.com/source.png?X-Amz-Signature=secret Bearer api-secret token=private",
      },
    });

    const serialized = JSON.stringify({
      message: error.message,
      diagnostics: error.providerDiagnostics,
    });
    expect(serialized).not.toContain("api-secret");
    expect(serialized).not.toContain("private");
    expect(serialized).not.toContain("X-Amz-Signature=secret");
    expect(serialized).not.toContain("https://r2.example.com");
    expect(serialized).toContain("[redacted-url]");
  });

  it("2. rejects unsupported provider before fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(
      adapter.submit(makeInput({ provider: "other-provider" })),
    ).rejects.toThrow("PROVIDER_LA_CONFIANZA_UNSUPPORTED");

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("3. rejects unsupported duration (8 seconds) before fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(
      adapter.submit(
        makeInput({
          settings: { durationSecondsPerScene: 8, resolution: "768P" },
        }),
      ),
    ).rejects.toThrow("PROVIDER_CAPABILITY_MISMATCH");

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("4. accepts duration 6", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-456",
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(
      adapter.submit(
        makeInput({
          settings: { durationSecondsPerScene: 6, resolution: "768P" },
        }),
      ),
    ).resolves.toBeDefined();
  });

  it("5. accepts duration 10 with 768P", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-10",
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(
      adapter.submit(
        makeInput({
          settings: { durationSecondsPerScene: 10, resolution: "768P" },
        }),
      ),
    ).resolves.toBeDefined();
  });

  it("6. maps Preparing status to pending", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-1",
          status: "Preparing",
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    const result = await adapter.poll({ externalJobId: "task-1" });
    expect(result.status).toBe("pending");
  });

  it("7. maps Queueing status to pending", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-1",
          status: "Queueing",
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    const result = await adapter.poll({ externalJobId: "task-1" });
    expect(result.status).toBe("pending");
  });

  it("8. maps Processing status to pending", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-1",
          status: "Processing",
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    const result = await adapter.poll({ externalJobId: "task-1" });
    expect(result.status).toBe("pending");
  });

  it("9. maps Success status to succeeded with outputRef", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-1",
          status: "Success",
          file_id: "file-abc",
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    const result = await adapter.poll({ externalJobId: "task-1" });
    expect(result.status).toBe("succeeded");
    if (result.status === "succeeded") {
      expect(result.outputRef).toBe("file-abc");
    }
  });

  it("10. maps Fail status to failed with failureCode", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-1",
          status: "Fail",
          base_resp: { status_code: 1002, status_msg: "rate limited" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    const result = await adapter.poll({ externalJobId: "task-1" });
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.failureCode).toBe("PROVIDER_RATE_LIMITED");
    }
  });

  it("11. handles unknown status safely", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-1",
          status: "UnknownStatus",
          base_resp: { status_code: 0, status_msg: "ok" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    const result = await adapter.poll({ externalJobId: "task-1" });
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.failureCode).toBe("PROVIDER_RESPONSE_INVALID");
    }
  });

  it("12. download resolves opaque outputRef via file retrieval API", async () => {
    const downloadUrl = "https://cdn.minimaxi.com/video.mp4";
    let fetchCount = 0;
    const fetchSpy = vi.fn().mockImplementation((_url: string) => {
      fetchCount++;
      if (fetchCount === 1) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              file: { download_url: downloadUrl },
              base_resp: { status_code: 0, status_msg: "success" },
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(
        new Response(Buffer.from("fake-mp4-data"), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "12" },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    const result = await adapter.download({ outputRef: "file-abc" });
    expect(result.buffer).toBeInstanceOf(Buffer);
    expect(result.sourceMimeType).toBe("video/mp4");
    expect(fetchCount).toBe(2);
  });

  it("13. download rejects non-allowed host", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          file: { download_url: "https://evil.example.com/video.mp4" },
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(adapter.download({ outputRef: "file-bad" })).rejects.toThrow(
      "PROVIDER_DOWNLOAD_FORBIDDEN",
    );
  });

  it("14. download rejects localhost", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          file: { download_url: "http://localhost:8080/video.mp4" },
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(adapter.download({ outputRef: "file-bad" })).rejects.toThrow();
  });

  it("15. timeout maps to PROVIDER_TIMEOUT", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(
        Object.assign(new Error("The operation was aborted"), {
          name: "AbortError",
        }),
      ),
    );

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(adapter.submit(makeInput())).rejects.toThrow(
      "PROVIDER_TIMEOUT",
    );
  });

  it("16. auth error (1004) maps to PROVIDER_AUTH_FAILED", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-1",
          status: "Fail",
          base_resp: { status_code: 1004, status_msg: "auth error" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    const result = await adapter.poll({ externalJobId: "task-1" });
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.failureCode).toBe("PROVIDER_AUTH_FAILED");
    }
  });

  it("17. HTTP error from submit maps safely", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response("Internal Server Error", { status: 500 }),
        ),
    );

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(adapter.submit(makeInput())).rejects.toThrow(
      "PROVIDER_REJECTED",
    );
  });

  it("18. Success without file_id fails safely", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-1",
          status: "Success",
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(adapter.poll({ externalJobId: "task-1" })).rejects.toThrow(
      "PROVIDER_RESPONSE_INVALID",
    );
  });

  it("19. accepts AbortSignal and aborts early", async () => {
    const fetchSpy = vi
      .fn()
      .mockImplementation(
        () =>
          new Promise((_, reject) =>
            setTimeout(
              () =>
                reject(
                  Object.assign(new Error("Aborted"), { name: "AbortError" }),
                ),
              100,
            ),
          ),
      );
    vi.stubGlobal("fetch", fetchSpy);

    const controller = new AbortController();
    controller.abort();

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(
      adapter.submit(makeInput(), controller.signal),
    ).rejects.toThrow("PROVIDER_TIMEOUT");
  });

  // --- Base URL validation ---

  it("20. validateBaseUrl accepts https://api.minimax.io", () => {
    expect(() => validateBaseUrl("https://api.minimax.io")).not.toThrow();
  });

  it("21. validateBaseUrl accepts https://api.minimaxi.com", () => {
    expect(() => validateBaseUrl("https://api.minimaxi.com")).not.toThrow();
  });

  it("22. validateBaseUrl strips trailing slashes", () => {
    const result = validateBaseUrl("https://api.minimax.io///");
    expect(result).toBe("https://api.minimax.io");
  });

  it("23. validateBaseUrl rejects HTTP", () => {
    expect(() => validateBaseUrl("http://api.minimax.io")).toThrow("HTTPS");
  });

  it("24. validateBaseUrl rejects unknown host", () => {
    expect(() => validateBaseUrl("https://api.example.com")).toThrow(
      "not an official MiniMax origin",
    );
  });

  it("25. validateBaseUrl rejects localhost", () => {
    expect(() => validateBaseUrl("https://localhost:3000")).toThrow(
      "not an official MiniMax origin",
    );
  });

  it("26. validateBaseUrl rejects IP literal", () => {
    expect(() => validateBaseUrl("https://1.2.3.4")).toThrow(
      "not an official MiniMax origin",
    );
  });

  it("27. validateBaseUrl rejects URL with path", () => {
    expect(() => validateBaseUrl("https://api.minimax.io/v1")).toThrow(
      "must not include a path",
    );
  });

  it("28. validateBaseUrl rejects URL with query string", () => {
    expect(() => validateBaseUrl("https://api.minimax.io?key=val")).toThrow(
      "must not include query",
    );
  });

  it("29. validateBaseUrl rejects URL with credentials", () => {
    expect(() => validateBaseUrl("https://user:pass@api.minimax.io")).toThrow(
      "must not include credentials",
    );
  });

  // --- FL2V capability matrix ---

  it("30. accepts 768P + 6s (no fetch)", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-fl2v-1",
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await adapter.submit(
      makeInput({
        settings: { durationSecondsPerScene: 6, resolution: "768P" },
      }),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("31. accepts 768P + 10s (no fetch)", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-fl2v-10",
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await adapter.submit(
      makeInput({
        settings: { durationSecondsPerScene: 10, resolution: "768P" },
      }),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("32. accepts 1080P + 6s", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: "task-1080p-6",
          base_resp: { status_code: 0, status_msg: "success" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await adapter.submit(
      makeInput({
        settings: { durationSecondsPerScene: 6, resolution: "1080P" },
      }),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("33. rejects 512P + 6s before fetch (512P not in FL2V)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(
      adapter.submit(
        makeInput({
          settings: { durationSecondsPerScene: 6, resolution: "512P" },
        }),
      ),
    ).rejects.toThrow("PROVIDER_CAPABILITY_MISMATCH");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("34. rejects 1080P + 10s before fetch (not in FL2V)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(
      adapter.submit(
        makeInput({
          settings: { durationSecondsPerScene: 10, resolution: "1080P" },
        }),
      ),
    ).rejects.toThrow("PROVIDER_CAPABILITY_MISMATCH");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("35. rejects 720P before fetch (not in FL2V)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(
      adapter.submit(
        makeInput({
          settings: { durationSecondsPerScene: 6, resolution: "720P" },
        }),
      ),
    ).rejects.toThrow("PROVIDER_CAPABILITY_MISMATCH");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("36. existing 8-second attempt fails before provider.submit", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    adapter = createMiniMaxVideoProviderAdapter({
      apiKey: "test-key",
      baseUrl: BASE_URL,
    });

    await expect(
      adapter.submit(
        makeInput({
          settings: { durationSecondsPerScene: 8, resolution: "768P" },
        }),
      ),
    ).rejects.toThrow("PROVIDER_CAPABILITY_MISMATCH");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
