import { describe, expect, it } from "vitest";
import {
  deriveImageSlots,
  imageGenerationPollInterval,
} from "./image-generation-model";

const id = "00000000-0000-4000-8000-000000000001";
const status = (attempts: any[]) => ({
  currentApprovedRevisionId: id,
  scenePlans: [
    {
      id,
      runId: id,
      revisionId: id,
      scenes: [
        { sceneIndex: 0, phase: "HOOK", description: "Scene", duration: 1 },
      ],
      requiredFrames: ["first"],
      createdAt: new Date().toISOString(),
    },
  ],
  requests: [],
  attempts,
});
const attempt = (state: string, number: number, artifact: any = null) => ({
  id: `00000000-0000-4000-8000-0000000000${number}`,
  runId: id,
  requestId: id,
  scenePlanId: id,
  sceneIndex: 0,
  frameRole: "first",
  attemptNumber: number,
  status: state,
  provider: "gemini",
  modelId: "model",
  failureCode: state === "failed" ? "FAILED" : null,
  failureSummary: state === "failed" ? "Failed" : null,
  queuedAt: new Date().toISOString(),
  startedAt: null,
  completedAt: null,
  artifact,
});
const artifact = {
  id,
  attemptId: id,
  mimeType: "image/png",
  byteSize: 1,
  width: 1,
  height: 1,
  checksum: "x",
  createdAt: new Date().toISOString(),
  previewAvailable: true,
};

describe("deriveImageSlots", () => {
  it("derives empty, queued, running, succeeded, and failed slots", () => {
    expect(deriveImageSlots(status([]) as any, id)[0]?.state).toBe(
      "not_generated",
    );
    expect(
      deriveImageSlots(status([attempt("queued", 1)]) as any, id)[0]?.state,
    ).toBe("queued");
    expect(
      deriveImageSlots(status([attempt("running", 1)]) as any, id)[0]?.state,
    ).toBe("running");
    expect(
      deriveImageSlots(
        status([attempt("succeeded", 1, artifact)]) as any,
        id,
      )[0]?.state,
    ).toBe("succeeded");
    expect(
      deriveImageSlots(status([attempt("failed", 1)]) as any, id)[0]?.state,
    ).toBe("failed");
  });
  it("preserves an older successful artifact during a retry", () => {
    const running = deriveImageSlots(
      status([attempt("succeeded", 1, artifact), attempt("running", 2)]) as any,
      id,
    )[0]!;
    const failed = deriveImageSlots(
      status([attempt("succeeded", 1, artifact), attempt("failed", 2)]) as any,
      id,
    )[0]!;
    expect(running.state).toBe("regenerating");
    expect(running.displayArtifact).toEqual(artifact);
    expect(failed.state).toBe("latest_retry_failed");
    expect(failed.displayArtifact).toEqual(artifact);
    expect(failed.canRetry).toBe(true);
  });
  it("polls only active attempts in the current plan", () => {
    expect(
      imageGenerationPollInterval(
        status([attempt("queued", 1)]) as any,
        id,
        false,
      ),
    ).toBe(2000);
    expect(
      imageGenerationPollInterval(
        status([attempt("running", 1)]) as any,
        id,
        false,
      ),
    ).toBe(2000);
    expect(
      imageGenerationPollInterval(
        status([attempt("succeeded", 1, artifact)]) as any,
        id,
        false,
      ),
    ).toBe(false);
    expect(
      imageGenerationPollInterval(
        status([attempt("queued", 1)]) as any,
        "other",
        false,
      ),
    ).toBe(false);
    expect(
      imageGenerationPollInterval(
        status([attempt("queued", 1)]) as any,
        id,
        true,
      ),
    ).toBe(10000);
  });
});
