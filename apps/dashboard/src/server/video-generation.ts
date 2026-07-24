import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { enqueueVideoGenerationInputSchema } from "@scrimspec/shared-types";
import { compileVideoPrompt } from "@scrimspec/hwar-core";
import { db } from "@/shared/lib/db";
import {
  approvedScenarioRevisions,
  currentApprovedScenarioRevisions,
  scenePlans,
  videoAttempts,
  videoArtifacts,
  videoGenerationJobQueue,
  videoGenerationRequests,
} from "@/shared/lib/schema";
import { GenerationFoundationError } from "./generation-runs";

const idempotencyKeySchema = z.string().trim().min(1).max(200);

const PROMPT_COMPILER_VERSION = "video-prompt-compiler:v1";
const SETTINGS_VERSION = "1";

const SUPPORTED_VIDEO_PROVIDERS = ["minimax"] as const;

const START_END_COMPATIBLE_MODELS = ["minimax-halu-video"] as const;

export class VideoGenerationError extends Error {
  constructor(
    readonly code:
      | "IDEMPOTENCY_KEY_REUSED"
      | "APPROVED_REVISION_NOT_FOUND"
      | "APPROVED_REVISION_NOT_CURRENT"
      | "TARGET_SCENE_INDEX_OUT_OF_RANGE"
      | "TARGET_FIRST_IMAGE_ARTIFACT_NOT_FOUND"
      | "TARGET_LAST_IMAGE_ARTIFACT_NOT_FOUND"
      | "TARGET_IMAGE_ARTIFACT_CROSS_OWNER"
      | "TARGET_IMAGE_ARTIFACT_CROSS_SCENE"
      | "TARGET_IMAGE_ARTIFACT_CROSS_SCENE_PLAN"
      | "TARGET_IMAGE_ARTIFACT_CROSS_RUN"
      | "TARGET_IMAGE_ATTEMPT_NOT_SUCCEEDED"
      | "TARGET_IMAGE_ATTEMPT_FIRST_ROLE_MISMATCH"
      | "TARGET_IMAGE_ATTEMPT_LAST_ROLE_MISMATCH"
      | "DUPLICATE_SCENE_INDEX_TARGETS"
      | "ATTEMPT_NOT_FAILED"
      | "VIDEO_PROVIDER_MISSING"
      | "VIDEO_MODEL_MISSING"
      | "VIDEO_PROVIDER_UNSUPPORTED"
      | "VIDEO_MODEL_UNSUPPORTED",
    readonly status: 404 | 409 | 400,
    message: string,
  ) {
    super(message);
    this.name = "VideoGenerationError";
  }
}

function computeFingerprint(input: {
  runId: string;
  approvedRevisionId: string;
  scenePlanId: string;
  targets: Array<{
    sceneIndex: number;
    firstImageArtifactId: string;
    lastImageArtifactId: string;
  }>;
  provider: string;
  modelId: string;
  modelCatalogRevision: string | null;
  settings: Record<string, unknown>;
  promptCompilerVersion: string;
}): string {
  const canonical = JSON.stringify({
    runId: input.runId,
    approvedRevisionId: input.approvedRevisionId,
    scenePlanId: input.scenePlanId,
    targets: input.targets,
    provider: input.provider,
    modelId: input.modelId,
    modelCatalogRevision: input.modelCatalogRevision,
    settings: input.settings,
    promptCompilerVersion: input.promptCompilerVersion,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function deriveVideoGenerationRequestStatus(
  attempts: Array<{ status: string }>,
): "queued" | "processing" | "completed" | "partially_failed" | "failed" {
  if (attempts.length === 0 || attempts.every((a) => a.status === "queued")) {
    return "queued";
  }

  const activeStatuses = new Set([
    "queued",
    "submitting",
    "provider_pending",
    "downloading",
  ]);

  if (attempts.some((a) => activeStatuses.has(a.status))) {
    return "processing";
  }

  const allSucceeded = attempts.every((a) => a.status === "succeeded");
  const allFailed = attempts.every((a) => a.status === "failed");

  if (allSucceeded) return "completed";
  if (allFailed) return "failed";
  return "partially_failed";
}

function publicRequest(
  row: typeof videoGenerationRequests.$inferSelect,
  status: ReturnType<typeof deriveVideoGenerationRequestStatus>,
) {
  return {
    id: row.id,
    runId: row.runId,
    scenePlanId: row.scenePlanId,
    approvedRevisionId: row.approvedRevisionId,
    targets: row.targets as Array<{
      sceneIndex: number;
      firstImageArtifactId: string;
      lastImageArtifactId: string;
    }>,
    provider: row.provider,
    modelId: row.modelId,
    status,
    createdAt: row.createdAt,
  };
}

function publicAttempt(row: typeof videoAttempts.$inferSelect) {
  return {
    id: row.id,
    runId: row.runId,
    requestId: row.requestId,
    scenePlanId: row.scenePlanId,
    sceneIndex: row.sceneIndex,
    attemptNumber: row.attemptNumber,
    firstImageArtifactId: row.firstImageArtifactId,
    lastImageArtifactId: row.lastImageArtifactId,
    status: row.status as
      | "queued"
      | "submitting"
      | "provider_pending"
      | "downloading"
      | "succeeded"
      | "failed",
    provider: row.provider,
    modelId: row.modelId,
    failureCode: row.failureCode,
    failureSummary: row.failureSummary,
    queuedAt: row.queuedAt,
    submittedAt: row.submittedAt,
    lastPolledAt: row.lastPolledAt,
    downloadStartedAt: row.downloadStartedAt,
    completedAt: row.completedAt,
  };
}

function publicArtifact(row: typeof videoArtifacts.$inferSelect) {
  return {
    id: row.id,
    attemptId: row.attemptId,
    mimeType: row.mimeType as "video/mp4",
    byteSize: row.byteSize,
    durationMs: row.durationMs,
    width: row.width,
    height: row.height,
    checksum: row.checksum,
    createdAt: row.createdAt,
    previewAvailable: true,
  };
}

function normalizeTargets(
  targets: Array<{
    sceneIndex: number;
    firstImageArtifactId: string;
    lastImageArtifactId: string;
  }>,
  sceneCount: number,
): Array<{
  sceneIndex: number;
  firstImageArtifactId: string;
  lastImageArtifactId: string;
}> {
  for (const t of targets) {
    if (t.sceneIndex >= sceneCount) {
      throw new VideoGenerationError(
        "TARGET_SCENE_INDEX_OUT_OF_RANGE",
        400,
        `Scene index ${t.sceneIndex} exceeds scene plan count ${sceneCount}`,
      );
    }
  }

  const seen = new Set<number>();
  for (const t of targets) {
    if (seen.has(t.sceneIndex)) {
      throw new VideoGenerationError(
        "DUPLICATE_SCENE_INDEX_TARGETS",
        400,
        `Duplicate sceneIndex ${t.sceneIndex}`,
      );
    }
    seen.add(t.sceneIndex);
  }

  const result = [...targets];
  result.sort((a, b) => a.sceneIndex - b.sceneIndex);

  return result;
}

async function validateSourceImageArtifacts(
  tx: any,
  runId: string,
  scenePlanId: string,
  targets: Array<{
    sceneIndex: number;
    firstImageArtifactId: string;
    lastImageArtifactId: string;
  }>,
) {
  for (const target of targets) {
    const first = await tx.execute(sql`
      SELECT
        artifact.id AS artifact_id,
        attempt.scene_plan_id,
        attempt.scene_index,
        attempt.frame_role,
        attempt.status AS attempt_status,
        attempt.run_id AS attempt_run_id,
        run.project_id AS run_project_id
      FROM generation_pipeline.image_artifacts artifact
      JOIN generation_pipeline.image_attempts attempt ON attempt.id = artifact.attempt_id
      JOIN generation_pipeline.generation_runs run ON run.id = attempt.run_id
      WHERE artifact.id = ${target.firstImageArtifactId}
    `);
    const firstRow = first.rows[0] as any;
    if (!firstRow) {
      throw new VideoGenerationError(
        "TARGET_FIRST_IMAGE_ARTIFACT_NOT_FOUND",
        404,
        `First image artifact ${target.firstImageArtifactId} not found`,
      );
    }
    if (firstRow.attempt_run_id !== runId) {
      throw new VideoGenerationError(
        "TARGET_IMAGE_ARTIFACT_CROSS_RUN",
        404,
        "First image artifact does not belong to this run",
      );
    }
    if (firstRow.scene_plan_id !== scenePlanId) {
      throw new VideoGenerationError(
        "TARGET_IMAGE_ARTIFACT_CROSS_SCENE_PLAN",
        400,
        "First image artifact belongs to a different scene plan",
      );
    }
    if (firstRow.scene_index !== target.sceneIndex) {
      throw new VideoGenerationError(
        "TARGET_IMAGE_ARTIFACT_CROSS_SCENE",
        400,
        "First image artifact belongs to a different scene",
      );
    }
    if (firstRow.frame_role !== "first") {
      throw new VideoGenerationError(
        "TARGET_IMAGE_ATTEMPT_FIRST_ROLE_MISMATCH",
        400,
        "First image artifact's attempt is not a first frame",
      );
    }
    if (firstRow.attempt_status !== "succeeded") {
      throw new VideoGenerationError(
        "TARGET_IMAGE_ATTEMPT_NOT_SUCCEEDED",
        400,
        "First image artifact's attempt is not succeeded",
      );
    }

    const last = await tx.execute(sql`
      SELECT
        artifact.id AS artifact_id,
        attempt.scene_plan_id,
        attempt.scene_index,
        attempt.frame_role,
        attempt.status AS attempt_status,
        attempt.run_id AS attempt_run_id
      FROM generation_pipeline.image_artifacts artifact
      JOIN generation_pipeline.image_attempts attempt ON attempt.id = artifact.attempt_id
      JOIN generation_pipeline.generation_runs run ON run.id = attempt.run_id
      WHERE artifact.id = ${target.lastImageArtifactId}
    `);
    const lastRow = last.rows[0] as any;
    if (!lastRow) {
      throw new VideoGenerationError(
        "TARGET_LAST_IMAGE_ARTIFACT_NOT_FOUND",
        404,
        `Last image artifact ${target.lastImageArtifactId} not found`,
      );
    }
    if (lastRow.attempt_run_id !== runId) {
      throw new VideoGenerationError(
        "TARGET_IMAGE_ARTIFACT_CROSS_RUN",
        404,
        "Last image artifact does not belong to this run",
      );
    }
    if (lastRow.scene_plan_id !== scenePlanId) {
      throw new VideoGenerationError(
        "TARGET_IMAGE_ARTIFACT_CROSS_SCENE_PLAN",
        400,
        "Last image artifact belongs to a different scene plan",
      );
    }
    if (lastRow.scene_index !== target.sceneIndex) {
      throw new VideoGenerationError(
        "TARGET_IMAGE_ARTIFACT_CROSS_SCENE",
        400,
        "Last image artifact belongs to a different scene",
      );
    }
    if (lastRow.frame_role !== "last") {
      throw new VideoGenerationError(
        "TARGET_IMAGE_ATTEMPT_LAST_ROLE_MISMATCH",
        400,
        "Last image artifact's attempt is not a last frame",
      );
    }
    if (lastRow.attempt_status !== "succeeded") {
      throw new VideoGenerationError(
        "TARGET_IMAGE_ATTEMPT_NOT_SUCCEEDED",
        400,
        "Last image artifact's attempt is not succeeded",
      );
    }
  }
}

export async function enqueueVideoGeneration(
  ownerIdInput: string,
  projectIdInput: string,
  runIdInput: string,
  input: unknown,
  idempotencyKeyInput: string,
) {
  const ownerId = z.string().uuid().parse(ownerIdInput);
  const projectId = z.string().uuid().parse(projectIdInput);
  const runId = z.string().uuid().parse(runIdInput);
  const body = enqueueVideoGenerationInputSchema.parse(input);
  const idempotencyKey = idempotencyKeySchema.parse(idempotencyKeyInput);

  const result = await db.transaction(async (tx) => {
    const locked = await tx.execute(sql<{
      id: string;
      status: string;
      input_snapshot: any;
    }>`
      SELECT run.id, run.input_snapshot, project.status
      FROM generation_pipeline.generation_runs run
      JOIN generation_pipeline.video_projects project ON project.id = run.project_id
      WHERE run.id = ${runId} AND run.project_id = ${projectId} AND project.owner_id = ${ownerId}
      FOR UPDATE OF run
    `);
    const runRow = locked.rows[0];
    if (!runRow)
      throw new GenerationFoundationError(404, "Generation run not found");
    if (runRow.status === "archived")
      throw new GenerationFoundationError(
        409,
        "Archived video projects cannot generate videos",
      );

    const [current] = await tx
      .select()
      .from(currentApprovedScenarioRevisions)
      .where(eq(currentApprovedScenarioRevisions.runId, runId))
      .limit(1);
    if (!current)
      throw new VideoGenerationError(
        "APPROVED_REVISION_NOT_FOUND",
        404,
        "No approved scenario revision exists for this Run",
      );

    const [revision] = await tx
      .select()
      .from(approvedScenarioRevisions)
      .where(
        and(
          eq(approvedScenarioRevisions.id, body.approvedRevisionId),
          eq(approvedScenarioRevisions.runId, runId),
        ),
      )
      .limit(1);
    if (!revision)
      throw new VideoGenerationError(
        "APPROVED_REVISION_NOT_FOUND",
        404,
        "Approved revision not found for this Run",
      );

    if (revision.id !== current.revisionId) {
      throw new VideoGenerationError(
        "APPROVED_REVISION_NOT_CURRENT",
        409,
        "The approved revision is no longer the current revision for this Run",
      );
    }

    const [plan] = await tx
      .select()
      .from(scenePlans)
      .where(
        and(eq(scenePlans.id, body.scenePlanId), eq(scenePlans.runId, runId)),
      )
      .limit(1);
    if (!plan) throw new GenerationFoundationError(404, "Scene plan not found");

    const scenes = plan.scenes as any[];
    const productionPlan = plan.productionPlan as any;

    const targets = normalizeTargets(body.targets, scenes.length);

    await validateSourceImageArtifacts(tx, runId, plan.id, targets);

    const modelSnapshot = (runRow.input_snapshot as any)?.models;
    const provider = modelSnapshot?.video?.provider;
    const modelId = modelSnapshot?.video?.modelId;
    const modelCatalogRevision = null;

    if (!provider) {
      throw new VideoGenerationError(
        "VIDEO_PROVIDER_MISSING",
        400,
        "Video provider is not configured for this Run",
      );
    }
    if (!modelId) {
      throw new VideoGenerationError(
        "VIDEO_MODEL_MISSING",
        400,
        "Video modelId is not configured for this Run",
      );
    }
    if (provider === "unknown") {
      throw new VideoGenerationError(
        "VIDEO_PROVIDER_MISSING",
        400,
        "Video provider has not been selected for this Run",
      );
    }
    if (modelId === "unknown") {
      throw new VideoGenerationError(
        "VIDEO_MODEL_MISSING",
        400,
        "Video modelId has not been selected for this Run",
      );
    }
    if (!(SUPPORTED_VIDEO_PROVIDERS as readonly string[]).includes(provider)) {
      throw new VideoGenerationError(
        "VIDEO_PROVIDER_UNSUPPORTED",
        400,
        `Video provider "${provider}" is not supported for production generation`,
      );
    }
    if (!(START_END_COMPATIBLE_MODELS as readonly string[]).includes(modelId)) {
      throw new VideoGenerationError(
        "VIDEO_MODEL_UNSUPPORTED",
        400,
        `Video model "${modelId}" does not support start-end image-to-video generation`,
      );
    }

    const inputSnapshot = runRow.input_snapshot as any;
    const production = inputSnapshot?.production ?? {};
    const aspectRatio = production?.ratio ?? "16:9";

    const settings = {
      schemaVersion: SETTINGS_VERSION,
      durationSecondsPerScene: production?.targetDurationSeconds
        ? Math.floor(
            production.targetDurationSeconds / Math.max(1, scenes.length),
          )
        : 6,
      aspectRatio,
      mode: "start_end_image_to_video",
      promptCompilerVersion: PROMPT_COMPILER_VERSION,
    };

    const fingerprint = computeFingerprint({
      runId,
      approvedRevisionId: revision.id,
      scenePlanId: plan.id,
      targets,
      provider,
      modelId,
      modelCatalogRevision,
      settings,
      promptCompilerVersion: PROMPT_COMPILER_VERSION,
    });

    const [existingFp] = await tx
      .select()
      .from(videoGenerationRequests)
      .where(
        and(
          eq(videoGenerationRequests.runId, runId),
          eq(videoGenerationRequests.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    if (existingFp) {
      if (existingFp.requestFingerprint !== fingerprint) {
        throw new VideoGenerationError(
          "IDEMPOTENCY_KEY_REUSED",
          409,
          "Idempotency key was already used for a different video generation request",
        );
      }
      const existingAttempts = await tx
        .select()
        .from(videoAttempts)
        .where(eq(videoAttempts.requestId, existingFp.id));

      return {
        request: publicRequest(
          existingFp,
          deriveVideoGenerationRequestStatus(existingAttempts),
        ),
        attempts: existingAttempts.map((a: any) => ({
          ...publicAttempt(a),
          artifact: null as any,
        })),
        idempotentReplay: true,
      };
    }

    const [request] = await tx
      .insert(videoGenerationRequests)
      .values({
        runId,
        scenePlanId: plan.id,
        approvedRevisionId: revision.id,
        idempotencyKey,
        requestFingerprint: fingerprint,
        targets,
        provider,
        modelId,
        modelCatalogRevision,
        settings,
        createdAt: new Date().toISOString(),
      })
      .returning();

    const insertedAttempts: any[] = [];

    for (const target of targets) {
      const [maxRow] = await tx
        .select({
          maxNum: sql<number>`COALESCE(MAX(${videoAttempts.attemptNumber}), 0)`,
        })
        .from(videoAttempts)
        .where(
          and(
            eq(videoAttempts.scenePlanId, plan.id),
            eq(videoAttempts.sceneIndex, target.sceneIndex),
          ),
        );

      const nextNumber = Number(maxRow.maxNum) + 1;
      const scene = scenes[target.sceneIndex] as any;

      const prompt = compileVideoPrompt({
        scene: {
          phase: scene.phase ?? "",
          description: scene.description ?? "",
          cameraCommands: scene.cameraCommands,
        },
        sceneIndex: target.sceneIndex,
        productionPlan,
        settings,
        compilerVersion: PROMPT_COMPILER_VERSION,
      });

      const [attempt] = await tx
        .insert(videoAttempts)
        .values({
          runId,
          requestId: request.id,
          scenePlanId: plan.id,
          sceneIndex: target.sceneIndex,
          attemptNumber: nextNumber,
          firstImageArtifactId: target.firstImageArtifactId,
          lastImageArtifactId: target.lastImageArtifactId,
          status: "queued",
          prompt,
          provider,
          modelId,
          settings,
          queuedAt: new Date().toISOString(),
        })
        .returning();

      await tx.insert(videoGenerationJobQueue).values({
        attemptId: attempt.id,
        status: "queued",
        availableAt: sql`NOW()`,
        createdAt: new Date().toISOString(),
      });

      insertedAttempts.push(attempt);
    }

    return {
      request: publicRequest(request, "queued"),
      attempts: insertedAttempts.map((a: any) => ({
        ...publicAttempt(a),
        artifact: null as any,
      })),
      idempotentReplay: false,
    };
  });

  return result as {
    request: any;
    attempts: any[];
    idempotentReplay: boolean;
  };
}

export async function getVideoGenerationStatus(
  ownerIdInput: string,
  projectIdInput: string,
  runIdInput: string,
) {
  const ownerId = z.string().uuid().parse(ownerIdInput);
  const projectId = z.string().uuid().parse(projectIdInput);
  const runId = z.string().uuid().parse(runIdInput);

  const runCheck = await db.execute(sql<{ id: string }>`
    SELECT run.id FROM generation_pipeline.generation_runs run
    JOIN generation_pipeline.video_projects project ON project.id = run.project_id
    WHERE run.id = ${runId} AND run.project_id = ${projectId} AND project.owner_id = ${ownerId}
  `);
  if (!runCheck.rows[0])
    throw new GenerationFoundationError(404, "Generation run not found");

  const requests = await db
    .select()
    .from(videoGenerationRequests)
    .where(eq(videoGenerationRequests.runId, runId))
    .orderBy(videoGenerationRequests.createdAt);

  const allAttempts = await db
    .select()
    .from(videoAttempts)
    .where(eq(videoAttempts.runId, runId))
    .orderBy(videoAttempts.sceneIndex, videoAttempts.attemptNumber);

  const allArtifacts = await db
    .select()
    .from(videoArtifacts)
    .where(
      sql`attempt_id IN (SELECT id FROM generation_pipeline.video_attempts WHERE run_id = ${runId})`,
    );

  const artifactByAttempt = new Map(
    allArtifacts.map((a: any) => [a.attemptId, a]),
  );

  const [current] = await db
    .select()
    .from(currentApprovedScenarioRevisions)
    .where(eq(currentApprovedScenarioRevisions.runId, runId))
    .limit(1);

  return {
    currentApprovedRevisionId: current?.revisionId ?? null,
    requests: requests.map((request) =>
      publicRequest(
        request,
        deriveVideoGenerationRequestStatus(
          allAttempts.filter((a) => a.requestId === request.id),
        ),
      ),
    ),
    attempts: allAttempts.map((a: any) => ({
      ...publicAttempt(a),
      artifact: artifactByAttempt.has(a.id)
        ? publicArtifact(artifactByAttempt.get(a.id))
        : null,
    })),
  };
}

export async function retryVideoAttempt(
  ownerIdInput: string,
  projectIdInput: string,
  runIdInput: string,
  attemptIdInput: string,
  idempotencyKeyInput: string,
) {
  const ownerId = z.string().uuid().parse(ownerIdInput);
  const projectId = z.string().uuid().parse(projectIdInput);
  const runId = z.string().uuid().parse(runIdInput);
  const attemptId = z.string().uuid().parse(attemptIdInput);
  const idempotencyKey = idempotencyKeySchema.parse(idempotencyKeyInput);

  const result = await db.transaction(async (tx) => {
    const locked = await tx.execute(sql<{ id: string; status: string }>`
      SELECT run.id, project.status FROM generation_pipeline.generation_runs run
      JOIN generation_pipeline.video_projects project ON project.id = run.project_id
      WHERE run.id = ${runId} AND run.project_id = ${projectId} AND project.owner_id = ${ownerId}
      FOR UPDATE OF run
    `);
    const runRow = locked.rows[0];
    if (!runRow)
      throw new GenerationFoundationError(404, "Generation run not found");
    if (runRow.status === "archived")
      throw new GenerationFoundationError(
        409,
        "Archived video projects cannot retry video generation",
      );

    const [oldAttempt] = await tx
      .select()
      .from(videoAttempts)
      .where(
        and(eq(videoAttempts.id, attemptId), eq(videoAttempts.runId, runId)),
      )
      .limit(1);

    if (!oldAttempt)
      throw new GenerationFoundationError(404, "Video attempt not found");
    if (oldAttempt.status !== "failed") {
      throw new VideoGenerationError(
        "ATTEMPT_NOT_FAILED",
        400,
        "Only failed attempts can be retried",
      );
    }

    const planId = oldAttempt.scenePlanId;

    const [plan] = await tx
      .select()
      .from(scenePlans)
      .where(and(eq(scenePlans.id, planId), eq(scenePlans.runId, runId)))
      .limit(1);
    if (!plan) throw new GenerationFoundationError(404, "Scene plan not found");

    const provider = oldAttempt.provider;
    const modelId = oldAttempt.modelId;
    const settings =
      typeof oldAttempt.settings === "string"
        ? JSON.parse(oldAttempt.settings)
        : oldAttempt.settings;

    const fingerprint = computeFingerprint({
      runId,
      approvedRevisionId: plan.revisionId,
      scenePlanId: planId,
      targets: [
        {
          sceneIndex: oldAttempt.sceneIndex,
          firstImageArtifactId: oldAttempt.firstImageArtifactId,
          lastImageArtifactId: oldAttempt.lastImageArtifactId,
        },
      ],
      provider,
      modelId,
      modelCatalogRevision: null,
      settings,
      promptCompilerVersion: PROMPT_COMPILER_VERSION,
    });

    const [existingReq] = await tx
      .select()
      .from(videoGenerationRequests)
      .where(
        and(
          eq(videoGenerationRequests.runId, runId),
          eq(videoGenerationRequests.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    if (existingReq && existingReq.requestFingerprint !== fingerprint) {
      throw new VideoGenerationError(
        "IDEMPOTENCY_KEY_REUSED",
        409,
        "Idempotency key was already used for a different retry request",
      );
    }
    if (existingReq) {
      const [retryAttempt] = await tx
        .select()
        .from(videoAttempts)
        .where(eq(videoAttempts.requestId, existingReq.id))
        .orderBy(videoAttempts.attemptNumber)
        .limit(1);
      if (retryAttempt) {
        return {
          request: publicRequest(
            existingReq,
            deriveVideoGenerationRequestStatus([retryAttempt]),
          ),
          attempt: {
            ...publicAttempt(retryAttempt),
            artifact: null as any,
          },
        };
      }
    }

    const [maxRow] = await tx
      .select({
        maxNum: sql<number>`COALESCE(MAX(${videoAttempts.attemptNumber}), 0)`,
      })
      .from(videoAttempts)
      .where(
        and(
          eq(videoAttempts.scenePlanId, planId),
          eq(videoAttempts.sceneIndex, oldAttempt.sceneIndex),
        ),
      );

    const nextNumber = Number(maxRow.maxNum) + 1;

    const [request] = await tx
      .insert(videoGenerationRequests)
      .values({
        runId,
        scenePlanId: planId,
        approvedRevisionId: plan.revisionId,
        idempotencyKey,
        requestFingerprint: fingerprint,
        targets: [
          {
            sceneIndex: oldAttempt.sceneIndex,
            firstImageArtifactId: oldAttempt.firstImageArtifactId,
            lastImageArtifactId: oldAttempt.lastImageArtifactId,
          },
        ],
        provider,
        modelId,
        modelCatalogRevision: null,
        settings,
        createdAt: new Date().toISOString(),
      })
      .returning();

    const [newAttempt] = await tx
      .insert(videoAttempts)
      .values({
        runId,
        requestId: request.id,
        scenePlanId: planId,
        sceneIndex: oldAttempt.sceneIndex,
        attemptNumber: nextNumber,
        firstImageArtifactId: oldAttempt.firstImageArtifactId,
        lastImageArtifactId: oldAttempt.lastImageArtifactId,
        status: "queued",
        prompt: oldAttempt.prompt,
        provider,
        modelId,
        settings,
        queuedAt: new Date().toISOString(),
      })
      .returning();

    await tx.insert(videoGenerationJobQueue).values({
      attemptId: newAttempt.id,
      status: "queued",
      availableAt: sql`NOW()`,
      createdAt: new Date().toISOString(),
    });

    return {
      request: publicRequest(request, "queued"),
      attempt: {
        ...publicAttempt(newAttempt),
        artifact: null as any,
      },
    };
  });

  return result as { request: any; attempt: any };
}
