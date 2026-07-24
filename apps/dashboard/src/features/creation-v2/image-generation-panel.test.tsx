// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ImageGenerationPanel } from "./image-generation-panel";
import { generationV2Api } from "./api";

const mocks = vi.hoisted(() => ({ preview: vi.fn() }));
vi.mock("./api", () => ({
  generationV2Api: {
    getImageGenerationStatus: vi.fn(),
    enqueueImageGeneration: vi.fn(),
    retryImageAttempt: vi.fn(),
    getImageArtifactPreview: mocks.preview,
  },
}));
vi.mock("./image-artifact-preview", () => ({
  ImageArtifactPreview: ({ artifact }: any) => (
    <div data-testid="preview">artifact:{artifact.id}</div>
  ),
}));
const id = "00000000-0000-4000-8000-000000000001";
const status = (revisionId = id, attempts: any[] = []) => ({
  currentApprovedRevisionId: revisionId,
  scenePlans: [],
  requests: [],
  attempts,
});
const id2 = "00000000-0000-4000-8000-000000000002";
const id3 = "00000000-0000-4000-8000-000000000003";
const artifact = (artifactId = id3) => ({
  id: artifactId,
  attemptId: id,
  mimeType: "image/png",
  byteSize: 1,
  width: 1,
  height: 1,
  checksum: "x",
  createdAt: new Date().toISOString(),
  previewAvailable: true,
});
const attempt = (
  attemptId: string,
  state: string,
  number: number,
  planId = id,
  value: any = null,
) =>
  ({
    id: attemptId,
    runId: id,
    requestId: id,
    scenePlanId: planId,
    sceneIndex: 0,
    frameRole: "first",
    attemptNumber: number,
    status: state,
    provider: "gemini",
    modelId: "model",
    failureCode: state === "failed" ? "FAILED" : null,
    failureSummary: state === "failed" ? "failed" : null,
    queuedAt: new Date().toISOString(),
    startedAt: null,
    completedAt: null,
    artifact: value,
  }) as any;
const withPlan = (attempts: any[], revisionId = id) => ({
  currentApprovedRevisionId: revisionId,
  scenePlans: [
    {
      id,
      runId: id,
      revisionId,
      scenes: [
        { sceneIndex: 0, phase: "HOOK", description: "current", duration: 1 },
      ],
      requiredFrames: ["first"],
      createdAt: new Date().toISOString(),
    },
  ],
  requests: [],
  attempts,
});
function renderPanel(
  props: Partial<React.ComponentProps<typeof ImageGenerationPanel>> = {},
) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ImageGenerationPanel
        projectId={id}
        runId={id}
        currentApprovedRevisionId={id}
        approvedSceneCount={2}
        imageModel={{ provider: "gemini", modelId: "model" }}
        {...props}
      />
    </QueryClientProvider>,
  );
}
afterEach(() => vi.restoreAllMocks());
beforeEach(() => vi.clearAllMocks());
describe("ImageGenerationPanel", () => {
  it("is absent without approval", () => {
    vi.mocked(generationV2Api.getImageGenerationStatus).mockResolvedValue(
      status(),
    );
    const { container } = renderPanel({ currentApprovedRevisionId: null });
    expect(container.textContent).toBe("");
  });
  it("shows durable pre-generation details and submits the explicit revision", async () => {
    vi.mocked(generationV2Api.getImageGenerationStatus).mockResolvedValue(
      status(),
    );
    vi.mocked(generationV2Api.enqueueImageGeneration).mockResolvedValue({
      request: {},
      attempts: [],
      idempotentReplay: false,
    } as any);
    renderPanel();
    expect(await screen.findByText(/2 scenes/)).toBeTruthy();
    expect(screen.getByText(/4 frames/)).toBeTruthy();
    expect(screen.getByText(/gemini/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Generate keyframes" }));
    expect(
      screen.getByText("This will create 4 paid image-generation requests."),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Generate 4 keyframes" }),
    );
    await waitFor(() =>
      expect(generationV2Api.enqueueImageGeneration).toHaveBeenCalledWith(
        id,
        id,
        { approvedRevisionId: id },
        expect.any(String),
      ),
    );
  });
  it("does not render sensitive fields from raw status data", async () => {
    vi.mocked(generationV2Api.getImageGenerationStatus).mockResolvedValue({
      ...status(),
      requests: [
        {
          id,
          runId: id,
          scenePlanId: id,
          targets: [{ sceneIndex: 0, frameRole: "first" }],
          provider: "gemini",
          modelId: "model",
          status: "queued",
          createdAt: new Date().toISOString(),
          prompt: "SECRET_PROMPT_MARKER",
          settings: { marker: "SECRET_SETTINGS_MARKER" },
          idempotencyKey: "SECRET_IDEMPOTENCY_MARKER",
          diagnostics: "SECRET_DIAGNOSTICS_MARKER",
        },
      ],
      attempts: [
        {
          ...attempt(id2, "failed", 1),
          prompt: "SECRET_PROMPT_MARKER",
          diagnostics: "SECRET_DIAGNOSTICS_MARKER",
          idempotencyKey: "SECRET_IDEMPOTENCY_MARKER",
        },
      ],
      artifacts: [
        {
          ...artifact(),
          storageKey: "SECRET_STORAGE_KEY_MARKER",
        },
      ],
    } as any);

    const { container } = renderPanel();
    await screen.findByText(/2 scenes/);
    for (const marker of [
      "SECRET_PROMPT_MARKER",
      "SECRET_SETTINGS_MARKER",
      "SECRET_STORAGE_KEY_MARKER",
      "SECRET_DIAGNOSTICS_MARKER",
      "SECRET_IDEMPOTENCY_MARKER",
    ]) {
      expect(container.innerHTML).not.toContain(marker);
    }
  });
  it("reuses a failed Generate key and rotates it after success", async () => {
    vi.mocked(generationV2Api.getImageGenerationStatus).mockResolvedValue(
      status(),
    );
    vi.mocked(generationV2Api.enqueueImageGeneration)
      .mockRejectedValueOnce(new Error("failed"))
      .mockResolvedValue({
        request: {},
        attempts: [],
        idempotentReplay: false,
      } as any);
    renderPanel();
    await screen.findByText(/2 scenes/);

    const submit = async () => {
      screen.queryByRole("button", { name: "Generate keyframes" }) &&
        fireEvent.click(
          screen.getByRole("button", { name: "Generate keyframes" }),
        );
      fireEvent.click(
        screen.getByRole("button", { name: "Generate 4 keyframes" }),
      );
      await waitFor(() =>
        expect(generationV2Api.enqueueImageGeneration).toHaveBeenCalled(),
      );
    };
    await submit();
    await submit();
    const calls = vi.mocked(generationV2Api.enqueueImageGeneration).mock.calls;
    expect(calls[0]?.[3]).toBe(calls[1]?.[3]);
    expect(calls[0]?.[3]).not.toBeUndefined();
    await submit();
    expect(calls[2]?.[3]).not.toBe(calls[0]?.[3]);
    expect(document.body.textContent).not.toContain(calls[0]?.[3] as string);
  });
  it("retries only the latest failed attempt and preserves an older success", async () => {
    const first = "00000000-0000-4000-8000-000000000011",
      success = "00000000-0000-4000-8000-000000000012",
      latest = "00000000-0000-4000-8000-000000000013";
    vi.mocked(generationV2Api.getImageGenerationStatus).mockResolvedValue(
      withPlan([
        attempt(first, "failed", 1),
        attempt(success, "succeeded", 2, id, artifact(success)),
        attempt(latest, "failed", 3),
      ]) as any,
    );
    vi.mocked(generationV2Api.retryImageAttempt).mockResolvedValue({} as any);
    renderPanel();
    expect(await screen.findByText("Latest retry failed")).toBeTruthy();
    expect(screen.getByTestId("preview").textContent).toContain(success);
    fireEvent.click(
      screen.getByRole("button", { name: /Retry scene 1 first frame/ }),
    );
    await waitFor(() =>
      expect(generationV2Api.retryImageAttempt).toHaveBeenCalledWith(
        id,
        id,
        latest,
        expect.any(String),
      ),
    );
    expect(generationV2Api.retryImageAttempt).not.toHaveBeenCalledWith(
      id,
      id,
      first,
      expect.any(String),
    );
  });
  it("reuses a failed Retry key and rotates it after success", async () => {
    const older = "00000000-0000-4000-8000-000000000021";
    const latest = "00000000-0000-4000-8000-000000000022";
    vi.mocked(generationV2Api.getImageGenerationStatus).mockResolvedValue(
      withPlan([
        attempt(older, "succeeded", 1, id, artifact(older)),
        attempt(latest, "failed", 2),
      ]) as any,
    );
    vi.mocked(generationV2Api.retryImageAttempt)
      .mockRejectedValueOnce(new Error("failed"))
      .mockResolvedValue({} as any);
    renderPanel();
    await screen.findByText("Latest retry failed");
    const retry = async () => {
      fireEvent.click(
        screen.getByRole("button", { name: /Retry scene 1 first frame/ }),
      );
      await waitFor(() =>
        expect(generationV2Api.retryImageAttempt).toHaveBeenCalled(),
      );
    };
    await retry();
    await retry();
    const calls = vi.mocked(generationV2Api.retryImageAttempt).mock.calls;
    expect(calls[0]?.[2]).toBe(latest);
    expect(calls[1]?.[2]).toBe(latest);
    expect(calls[0]?.[3]).toBe(calls[1]?.[3]);
    await retry();
    expect(calls[2]?.[2]).toBe(latest);
    expect(calls[2]?.[3]).not.toBe(calls[0]?.[3]);
    expect(document.body.textContent).not.toContain(calls[0]?.[3] as string);
  });
  it("shows regenerating with the older artifact and separates previous revisions", async () => {
    const previousPlan = id2,
      revisionB = id3,
      oldArtifact = artifact("00000000-0000-4000-8000-000000000014");
    vi.mocked(generationV2Api.getImageGenerationStatus).mockResolvedValue({
      currentApprovedRevisionId: revisionB,
      scenePlans: [
        {
          id: previousPlan,
          runId: id,
          revisionId: id2,
          scenes: [
            {
              sceneIndex: 0,
              phase: "OLD",
              description: "old-only",
              duration: 1,
            },
          ],
          requiredFrames: ["first"],
          createdAt: new Date().toISOString(),
        },
        {
          id,
          runId: id,
          revisionId: revisionB,
          scenes: [
            {
              sceneIndex: 0,
              phase: "NEW",
              description: "current-only",
              duration: 1,
            },
          ],
          requiredFrames: ["first"],
          createdAt: new Date().toISOString(),
        },
      ],
      requests: [],
      attempts: [
        attempt(
          "00000000-0000-4000-8000-000000000015",
          "succeeded",
          1,
          id,
          oldArtifact,
        ),
        attempt("00000000-0000-4000-8000-000000000016", "running", 2),
        attempt(
          "00000000-0000-4000-8000-000000000017",
          "succeeded",
          1,
          previousPlan,
          artifact("00000000-0000-4000-8000-000000000018"),
        ),
      ],
    });
    renderPanel({ currentApprovedRevisionId: revisionB });
    expect(await screen.findByText("Regenerating")).toBeTruthy();
    expect(screen.getAllByTestId("preview")[0]?.textContent).toContain(
      oldArtifact.id,
    );
    expect(screen.getByText("Previous scenario revisions")).toBeTruthy();
    expect(screen.queryByText("old-only")).toBeNull();
  });
});
