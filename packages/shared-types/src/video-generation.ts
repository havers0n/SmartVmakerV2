import { z } from "zod";

const uuid = z.string().uuid();

export const VIDEO_GENERATION_TARGET_MAX = 20;

export const videoGenerationTargetSchema = z.object({
  sceneIndex: z.number().int().min(0),
  firstImageArtifactId: uuid,
  lastImageArtifactId: uuid,
});
export type VideoGenerationTarget = z.infer<typeof videoGenerationTargetSchema>;

export const enqueueVideoGenerationInputSchema = z.object({
  approvedRevisionId: uuid,
  scenePlanId: uuid,
  targets: z
    .array(videoGenerationTargetSchema)
    .min(1)
    .max(VIDEO_GENERATION_TARGET_MAX)
    .refine(
      (targets) => {
        const indices = targets.map((t) => t.sceneIndex);
        return new Set(indices).size === indices.length;
      },
      { message: "Duplicate sceneIndex targets are not allowed" },
    ),
});
export type EnqueueVideoGenerationInput = z.infer<
  typeof enqueueVideoGenerationInputSchema
>;

export const videoAttemptStatusSchema = z.enum([
  "queued",
  "submitting",
  "provider_pending",
  "downloading",
  "succeeded",
  "failed",
]);
export type VideoAttemptStatus = z.infer<typeof videoAttemptStatusSchema>;

export const videoGenerationRequestStatusSchema = z.enum([
  "queued",
  "processing",
  "completed",
  "partially_failed",
  "failed",
]);
export type VideoGenerationRequestStatus = z.infer<
  typeof videoGenerationRequestStatusSchema
>;

export const publicVideoArtifactSchema = z.object({
  id: uuid,
  attemptId: uuid,
  mimeType: z.literal("video/mp4"),
  byteSize: z.number().int().positive(),
  durationMs: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  checksum: z.string(),
  createdAt: z.string(),
  previewAvailable: z.boolean(),
});
export type PublicVideoArtifact = z.infer<typeof publicVideoArtifactSchema>;

export const publicVideoAttemptSchema = z.object({
  id: uuid,
  runId: uuid,
  requestId: uuid,
  scenePlanId: uuid,
  sceneIndex: z.number().int().min(0),
  attemptNumber: z.number().int().positive(),
  firstImageArtifactId: uuid,
  lastImageArtifactId: uuid,
  status: videoAttemptStatusSchema,
  provider: z.string(),
  modelId: z.string(),
  failureCode: z.string().nullable(),
  failureSummary: z.string().nullable(),
  queuedAt: z.string(),
  submittedAt: z.string().nullable(),
  lastPolledAt: z.string().nullable(),
  downloadStartedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
});
export type PublicVideoAttempt = z.infer<typeof publicVideoAttemptSchema>;

export const publicVideoGenerationRequestSchema = z.object({
  id: uuid,
  runId: uuid,
  scenePlanId: uuid,
  approvedRevisionId: uuid,
  targets: z.array(videoGenerationTargetSchema),
  provider: z.string(),
  modelId: z.string(),
  status: videoGenerationRequestStatusSchema,
  createdAt: z.string(),
});
export type PublicVideoGenerationRequest = z.infer<
  typeof publicVideoGenerationRequestSchema
>;

export const enqueueVideoGenerationResponseSchema = z.object({
  request: publicVideoGenerationRequestSchema,
  attempts: z.array(publicVideoAttemptSchema),
  idempotentReplay: z.boolean(),
});
export type EnqueueVideoGenerationResponse = z.infer<
  typeof enqueueVideoGenerationResponseSchema
>;

export const videoGenerationStatusResponseSchema = z.object({
  currentApprovedRevisionId: z.string().nullable(),
  requests: z.array(publicVideoGenerationRequestSchema),
  attempts: z.array(
    publicVideoAttemptSchema.extend({
      artifact: publicVideoArtifactSchema.nullable(),
    }),
  ),
});
export type VideoGenerationStatusResponse = z.infer<
  typeof videoGenerationStatusResponseSchema
>;

export const retryVideoAttemptResponseSchema = z.object({
  request: publicVideoGenerationRequestSchema,
  attempt: publicVideoAttemptSchema,
});
export type RetryVideoAttemptResponse = z.infer<
  typeof retryVideoAttemptResponseSchema
>;

export const FORBIDDEN_PUBLIC_VIDEO_KEYS = [
  "prompt",
  "settings",
  "externalJobId",
  "externalOutputRef",
  "storageKey",
  "internalDiagnostics",
  "idempotencyKey",
  "requestFingerprint",
  "lockedBy",
  "lockedAt",
  "queueStatus",
  "lastError",
  "providerRequestId",
  "modelCatalogRevision",
] as const;

export function checkForbiddenKeys(obj: unknown, path = "root"): string[] {
  const violations: string[] = [];
  if (obj === null || obj === undefined) return violations;
  if (typeof obj !== "object") return violations;

  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      violations.push(...checkForbiddenKeys(obj[i], `${path}[${i}]`));
    }
    return violations;
  }

  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if ((FORBIDDEN_PUBLIC_VIDEO_KEYS as readonly string[]).includes(key)) {
      violations.push(`${path}.${key}`);
    }
    const value = record[key];
    if (value !== null && typeof value === "object") {
      violations.push(...checkForbiddenKeys(value, `${path}.${key}`));
    }
  }
  return violations;
}
