import type { ImageGenerationStatusResponse } from "@scrimspec/shared-types";

export type ImageSlotState =
  | "not_generated"
  | "queued"
  | "running"
  | "regenerating"
  | "succeeded"
  | "failed"
  | "latest_retry_failed";

export type ImageSlot = {
  scenePlanId: string;
  sceneIndex: number;
  frameRole: "first" | "last";
  attempts: Array<ImageGenerationStatusResponse["attempts"][number]>;
  latestAttempt?: ImageGenerationStatusResponse["attempts"][number];
  latestSuccessfulAttempt?: ImageGenerationStatusResponse["attempts"][number];
  latestSuccessfulArtifact?: NonNullable<
    ImageGenerationStatusResponse["attempts"][number]["artifact"]
  >;
  displayArtifact?: NonNullable<
    ImageGenerationStatusResponse["attempts"][number]["artifact"]
  >;
  state: ImageSlotState;
  canRetry: boolean;
};

export function deriveImageSlots(
  status: ImageGenerationStatusResponse,
  scenePlanId: string,
): ImageSlot[] {
  const plan = status.scenePlans.find((value) => value.id === scenePlanId);
  if (!plan) return [];
  return plan.scenes.flatMap((scene) =>
    plan.requiredFrames.map((frameRole) => {
      const attempts = status.attempts
        .filter(
          (attempt) =>
            attempt.scenePlanId === plan.id &&
            attempt.sceneIndex === scene.sceneIndex &&
            attempt.frameRole === frameRole,
        )
        .sort((a, b) => a.attemptNumber - b.attemptNumber);
      const latestAttempt = attempts.at(-1);
      const latestSuccessfulAttempt = [...attempts]
        .reverse()
        .find((attempt) => attempt.status === "succeeded" && attempt.artifact);
      const latestSuccessfulArtifact =
        latestSuccessfulAttempt?.artifact ?? undefined;
      const base = {
        scenePlanId: plan.id,
        sceneIndex: scene.sceneIndex,
        frameRole,
        attempts,
        latestAttempt,
        latestSuccessfulAttempt,
        latestSuccessfulArtifact,
        canRetry: latestAttempt?.status === "failed",
      };
      if (!latestAttempt) return { ...base, state: "not_generated" as const };
      if (latestAttempt.status === "queued")
        return { ...base, state: "queued" as const };
      if (latestAttempt.status === "running")
        return {
          ...base,
          displayArtifact: latestSuccessfulArtifact,
          state: latestSuccessfulArtifact
            ? ("regenerating" as const)
            : ("running" as const),
        };
      if (latestAttempt.status === "succeeded")
        return {
          ...base,
          displayArtifact: latestAttempt.artifact ?? undefined,
          state: "succeeded" as const,
        };
      return {
        ...base,
        displayArtifact: latestSuccessfulArtifact,
        state: latestSuccessfulArtifact
          ? ("latest_retry_failed" as const)
          : ("failed" as const),
      };
    }),
  );
}

export function imageStatusLabel(state: ImageSlotState) {
  return {
    not_generated: "Not generated",
    queued: "Queued",
    running: "Generating",
    regenerating: "Regenerating",
    succeeded: "Ready",
    failed: "Failed",
    latest_retry_failed: "Latest retry failed",
  }[state];
}

export function hasActiveImageAttempts(
  status: ImageGenerationStatusResponse,
  scenePlanId: string,
) {
  return status.attempts.some(
    (attempt) =>
      attempt.scenePlanId === scenePlanId &&
      (attempt.status === "queued" || attempt.status === "running"),
  );
}

export function imageGenerationPollInterval(
  status: ImageGenerationStatusResponse | undefined,
  scenePlanId: string,
  hidden: boolean,
) {
  if (!status || !hasActiveImageAttempts(status, scenePlanId)) return false;
  return hidden ? 10_000 : 2_000;
}
