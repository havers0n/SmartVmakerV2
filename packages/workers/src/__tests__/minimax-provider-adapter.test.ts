import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHaluClient } from "@scrimspec/halu-client";
import { createMiniMaxProviderAdapter } from "../image-generation/minimax-provider-adapter";

vi.mock("@scrimspec/halu-client", () => ({
  createHaluClient: vi.fn(),
}));

const IMAGE_BASE64 = Buffer.from("test-image").toString("base64");

function makeInput() {
  return {
    attemptId: "attempt-1",
    runId: "run-1",
    sceneIndex: 0,
    prompt: "A test prompt",
    provider: "minimax",
    modelId: "image-01",
    settings: { aspectRatio: "16:9" },
    signal: new AbortController().signal,
  };
}

describe("MiniMaxProviderAdapter", () => {
  beforeEach(() => {
    process.env.MINIMAX_API_KEY = "test-key";
    vi.mocked(createHaluClient).mockReset();
  });

  it("accepts the official object-with-array response", async () => {
    vi.mocked(createHaluClient).mockReturnValue({
      generateImage: vi.fn().mockResolvedValue({
        data: { image_base64: ["", IMAGE_BASE64] },
      }),
    } as never);

    await expect(
      createMiniMaxProviderAdapter().generate(makeInput()),
    ).resolves.toMatchObject({
      buffer: Buffer.from("test-image"),
    });
  });

  it("accepts the scalar compatibility response", async () => {
    vi.mocked(createHaluClient).mockReturnValue({
      generateImage: vi.fn().mockResolvedValue({
        data: { image_base64: IMAGE_BASE64 },
      }),
    } as never);

    await expect(
      createMiniMaxProviderAdapter().generate(makeInput()),
    ).resolves.toMatchObject({
      buffer: Buffer.from("test-image"),
    });
  });

  it("accepts the legacy array-of-object response", async () => {
    vi.mocked(createHaluClient).mockReturnValue({
      generateImage: vi.fn().mockResolvedValue({
        data: [{ image_base64: IMAGE_BASE64 }],
      }),
    } as never);

    await expect(
      createMiniMaxProviderAdapter().generate(makeInput()),
    ).resolves.toMatchObject({
      buffer: Buffer.from("test-image"),
    });
  });

  it("rejects an empty image_base64 array with PROVIDER_INVALID_RESPONSE", async () => {
    vi.mocked(createHaluClient).mockReturnValue({
      generateImage: vi.fn().mockResolvedValue({
        data: { image_base64: [] },
      }),
    } as never);

    await expect(
      createMiniMaxProviderAdapter().generate(makeInput()),
    ).rejects.toThrow("PROVIDER_INVALID_RESPONSE");
  });

  it("rejects malformed values without exposing payload contents", async () => {
    const secret = "payload-should-not-appear";
    vi.mocked(createHaluClient).mockReturnValue({
      generateImage: vi.fn().mockResolvedValue({
        data: { image_base64: [null, { secret }, 42, ""] },
      }),
    } as never);

    await expect(
      createMiniMaxProviderAdapter().generate(makeInput()),
    ).rejects.toThrow(
      "PROVIDER_INVALID_RESPONSE: MiniMax response missing image_base64",
    );
    await expect(
      createMiniMaxProviderAdapter().generate(makeInput()),
    ).rejects.not.toThrow(secret);
  });
});
