import { randomUUID } from "node:crypto";
import "dotenv/config";
import { afterAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { getPgClient } from "@scrimspec/db";
import { db } from "@/shared/lib/db";
import {
  videoAttempts,
  videoGenerationJobQueue,
  videoArtifacts,
  imageArtifacts,
  scenarioArtifacts,
  scenarioGenerationAttempts,
} from "@/shared/lib/schema";
import { createGenerationRun, createVideoProject } from "./generation-runs";
import { approveScenarioCandidate } from "./scenario-approval";
import { enqueueImageGeneration } from "./image-generation";
import {
  enqueueVideoGeneration,
  deriveVideoGenerationRequestStatus,
  getVideoGenerationStatus,
  retryVideoAttempt,
  VideoGenerationError,
} from "./video-generation";
import { checkForbiddenKeys } from "@scrimspec/shared-types";
import type {
  VideoProviderAdapter,
  VideoProbeAdapter,
  VideoStorageAdapter,
  VideoProbeResult,
} from "@scrimspec/hwar-core";
import {
  claimVideoGenerationJob,
  processVideoGenerationStep,
} from "@scrimspec/hwar-core";

const owner = randomUUID();

function expectNoForbiddenKeys(payload: unknown) {
  const violations = checkForbiddenKeys(payload);
  expect(violations).toEqual([]);
}

const candidates = [
  {
    title: "TestCandidate",
    description: "Test scenario for video generation",
    aesScore: 80,
    hookStrength: 70,
    emotionalCurve: ["tension"],
    scenes: [
      {
        phase: "HOOK",
        duration: 5,
        description: "Opening scene with dramatic entrance",
      },
      {
        phase: "BODY",
        duration: 10,
        description: "Action unfolds with camera tracking",
      },
    ],
    productionPlan: {
      sceneCount: 2,
      sceneDurations: [5, 10],
      cameraMovement: "dynamic" as const,
      framingChanges: true,
      cuts: false,
      slowMotion: false,
    },
  },
];

const MINIMAL_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02,
  0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44,
  0x41, 0x54, 0x08, 0xd7, 0x63, 0x60, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0xe5,
  0x27, 0xde, 0xfc, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
  0x60, 0x82,
]);

const MINIMAL_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00,
  0x00, 0x00, 0x01, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00,
  0x00, 0x08, 0x66, 0x72, 0x65, 0x65,
]);

const VIDEO_CHECKSUM = "b" + "0".repeat(63);

function createFakeVideoProvider(): VideoProviderAdapter {
  return {
    submit: async (input) => ({
      externalJobId: `ext-${input.attemptId}`,
      providerRequestId: randomUUID(),
    }),
    poll: async ({ externalJobId }) => ({
      status: "succeeded",
      outputRef: `out-${externalJobId}`,
    }),
    download: async () => ({
      buffer: MINIMAL_MP4,
      sourceMimeType: "video/mp4",
    }),
  };
}

function createFakeVideoProbe(): VideoProbeAdapter {
  return {
    probe: async (buffer: Buffer): Promise<VideoProbeResult> => ({
      mimeType: "video/mp4",
      durationMs: 5000,
      width: 1920,
      height: 1080,
      byteSize: buffer.length,
      checksum: VIDEO_CHECKSUM,
    }),
  };
}

function createFakeVideoStorage(): VideoStorageAdapter {
  return {
    put: async () => ({ key: `video-${randomUUID()}` }),
    delete: async () => {},
  };
}

function createFakeImageProvider() {
  return {
    generate: async () => ({ buffer: MINIMAL_PNG }),
  };
}

function createFakeImageStorage() {
  return {
    put: async () => ({ key: `image-${randomUUID()}` }),
    delete: async () => {},
  };
}

describe("deriveVideoGenerationRequestStatus", () => {
  it("returns queued for empty attempts", () => {
    expect(deriveVideoGenerationRequestStatus([])).toBe("queued");
  });
  it("returns queued when all attempts are queued", () => {
    expect(
      deriveVideoGenerationRequestStatus([
        { status: "queued" },
        { status: "queued" },
      ]),
    ).toBe("queued");
  });
  it("returns processing when any is submitting", () => {
    expect(
      deriveVideoGenerationRequestStatus([
        { status: "queued" },
        { status: "submitting" },
      ]),
    ).toBe("processing");
  });
  it("returns processing when any is provider_pending", () => {
    expect(
      deriveVideoGenerationRequestStatus([{ status: "provider_pending" }]),
    ).toBe("processing");
  });
  it("returns processing when any is downloading", () => {
    expect(
      deriveVideoGenerationRequestStatus([
        { status: "queued" },
        { status: "downloading" },
      ]),
    ).toBe("processing");
  });
  it("returns completed when all succeeded", () => {
    expect(
      deriveVideoGenerationRequestStatus([
        { status: "succeeded" },
        { status: "succeeded" },
      ]),
    ).toBe("completed");
  });
  it("returns failed when all failed", () => {
    expect(deriveVideoGenerationRequestStatus([{ status: "failed" }])).toBe(
      "failed",
    );
  });
  it("returns partially_failed for mixed terminal", () => {
    expect(
      deriveVideoGenerationRequestStatus([
        { status: "succeeded" },
        { status: "failed" },
      ]),
    ).toBe("partially_failed");
  });
});

describe.sequential("video-generation integration", () => {
  let projectId: string;
  let runId: string;
  let revisionId: string;
  let scenePlanId: string;
  let firstImageArtifactId: string;
  let lastImageArtifactId: string;

  afterAll(async () => {
    await getPgClient().end();
  });

  it("creates project and run with video model config", async () => {
    const project = await createVideoProject(owner, {
      title: `VideoGen ${randomUUID()}`,
      idea: "Video generation test",
    });
    projectId = project.id;
    expect(projectId).toBeTruthy();

    const run = await createGenerationRun(owner, projectId, {
      overrides: {
        models: {
          video: { provider: "minimax", modelId: "minimax-halu-video" },
        },
      },
    });
    runId = run.id;
    expect(runId).toBeTruthy();
  });

  it("creates scenario, approves, and generates first/last image artifacts", async () => {
    const scenarioId = randomUUID();
    await db.insert(scenarioGenerationAttempts).values({
      id: scenarioId,
      runId,
      attemptNumber: 1,
      status: "running",
      provider: "minimax",
      modelId: "minimax-m2",
      correlationId: randomUUID(),
      idempotencyKey: `attempt:${randomUUID()}`,
      startedAt: new Date().toISOString(),
    });

    const scenarioArtifactId = randomUUID();
    await db.insert(scenarioArtifacts).values({
      id: scenarioArtifactId,
      runId,
      attemptId: scenarioId,
      artifactType: "scenario_candidates",
      payload: candidates,
      validationMetadata: {},
    });

    const approvalResult = await approveScenarioCandidate(
      owner,
      projectId,
      runId,
      {
        scenarioArtifactId,
        sourceCandidateIndex: 0,
      },
      "approve-key-vid-1",
    );
    revisionId = approvalResult.revision.id;

    const imageResult = await enqueueImageGeneration(
      owner,
      projectId,
      runId,
      { approvedRevisionId: revisionId },
      `image-enqueue-vid-${randomUUID()}`,
    );

    scenePlanId = imageResult.request.scenePlanId;

    const firstAttempt = imageResult.attempts.find(
      (a: any) => a.sceneIndex === 0 && a.frameRole === "first",
    );
    const lastAttempt = imageResult.attempts.find(
      (a: any) => a.sceneIndex === 0 && a.frameRole === "last",
    );
    expect(firstAttempt).toBeTruthy();
    expect(lastAttempt).toBeTruthy();

    const {
      claimImageGenerationJob: claimImageJob,
      processImageGenerationAttempt: processImageJob,
    } = await import("@scrimspec/hwar-core");

    const imageWorkerId = randomUUID();
    const fakeImgProvider = createFakeImageProvider();
    const fakeImgStorage = createFakeImageStorage();

    const firstJob = await claimImageJob(db, null, imageWorkerId);
    expect(firstJob).toBeTruthy();
    await processImageJob(
      { db, schema: {} },
      firstJob!,
      imageWorkerId,
      fakeImgProvider,
      fakeImgStorage,
    );

    const lastJob = await claimImageJob(db, null, imageWorkerId);
    expect(lastJob).toBeTruthy();
    await processImageJob(
      { db, schema: {} },
      lastJob!,
      imageWorkerId,
      fakeImgProvider,
      fakeImgStorage,
    );

    const firstArtifacts = await db
      .select()
      .from(imageArtifacts)
      .where(eq(imageArtifacts.attemptId, firstAttempt!.id));
    expect(firstArtifacts.length).toBe(1);
    firstImageArtifactId = firstArtifacts[0].id;

    const lastArtifacts = await db
      .select()
      .from(imageArtifacts)
      .where(eq(imageArtifacts.attemptId, lastAttempt!.id));
    expect(lastArtifacts.length).toBe(1);
    lastImageArtifactId = lastArtifacts[0].id;
  });

  describe("enqueue", () => {
    it("creates video generation request with attempts and jobs", async () => {
      const result = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        `video-enqueue-${randomUUID()}`,
      );

      expect(result.idempotentReplay).toBe(false);
      expect(result.request.provider).toBe("minimax");
      expect(result.request.modelId).toBe("minimax-halu-video");
      expect(result.request.status).toBe("queued");
      expect(result.attempts.length).toBe(1);
      expect(result.attempts[0].sceneIndex).toBe(0);
      expect(result.attempts[0].firstImageArtifactId).toBe(
        firstImageArtifactId,
      );
      expect(result.attempts[0].lastImageArtifactId).toBe(lastImageArtifactId);
      expect(result.attempts[0].status).toBe("queued");
      expectNoForbiddenKeys(result);

      const jobs = await db
        .select()
        .from(videoGenerationJobQueue)
        .where(eq(videoGenerationJobQueue.attemptId, result.attempts[0].id));
      expect(jobs.length).toBe(1);
      expect(jobs[0].status).toBe("queued");
    });

    it("replays idempotent enqueue", async () => {
      const key = `video-enqueue-replay-${randomUUID()}`;
      const first = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      expect(first.idempotentReplay).toBe(false);

      const second = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      expect(second.idempotentReplay).toBe(true);
      expectNoForbiddenKeys(second);
    });

    it("rejects idempotency key with different payload", async () => {
      const key = `video-enqueue-conflict-${randomUUID()}`;
      await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      await expect(
        enqueueVideoGeneration(
          owner,
          projectId,
          runId,
          {
            approvedRevisionId: revisionId,
            scenePlanId,
            targets: [
              { sceneIndex: 1, firstImageArtifactId, lastImageArtifactId },
            ],
          },
          key,
        ),
      ).rejects.toThrow(VideoGenerationError);
    });
  });

  describe("status", () => {
    it("returns status with requests and attempts", async () => {
      const status = await getVideoGenerationStatus(owner, projectId, runId);
      expect(status.currentApprovedRevisionId).toBe(revisionId);
      expect(status.requests.length).toBeGreaterThan(0);
      expect(status.attempts.length).toBeGreaterThan(0);
      expectNoForbiddenKeys(status);
    });
  });

  describe("claim and step processing", () => {
    it("claims and processes submit->poll->download->store lifecycle", async () => {
      const enqueueKey = `video-lifecycle-${randomUUID()}`;
      await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        enqueueKey,
      );

      const workerId = randomUUID();
      const fakeProvider = createFakeVideoProvider();
      const fakeProbe = createFakeVideoProbe();
      const fakeStorage = createFakeVideoStorage();

      const job = await claimVideoGenerationJob(db, null, workerId);
      expect(job).toBeTruthy();
      expect(job!.firstImageArtifactId).toBe(firstImageArtifactId);
      expect(job!.lastImageArtifactId).toBe(lastImageArtifactId);

      const submitResult = await processVideoGenerationStep(
        { db },
        job!,
        workerId,
        fakeProvider,
        fakeProbe,
        fakeStorage,
      );
      expect(submitResult.status).toBe("requeued");

      const [attemptAfterSubmit] = await db
        .select()
        .from(videoAttempts)
        .where(eq(videoAttempts.id, job!.attemptId));
      expect(attemptAfterSubmit.status).toBe("provider_pending");
      expect(attemptAfterSubmit.externalJobId).toBeTruthy();

      await db
        .update(videoGenerationJobQueue)
        .set({ availableAt: new Date().toISOString() })
        .where(eq(videoGenerationJobQueue.attemptId, job!.attemptId));

      const pollJob = await claimVideoGenerationJob(db, null, workerId);
      expect(pollJob).toBeTruthy();
      const pollResult = await processVideoGenerationStep(
        { db },
        pollJob!,
        workerId,
        fakeProvider,
        fakeProbe,
        fakeStorage,
      );
      expect(pollResult.status).toBe("requeued");

      const downloadJob = await claimVideoGenerationJob(db, null, workerId);
      expect(downloadJob).toBeTruthy();
      const downloadResult = await processVideoGenerationStep(
        { db },
        downloadJob!,
        workerId,
        fakeProvider,
        fakeProbe,
        fakeStorage,
      );
      expect(downloadResult.status).toBe("succeeded");

      const artifacts = await db
        .select()
        .from(videoArtifacts)
        .where(eq(videoArtifacts.attemptId, job!.attemptId));
      expect(artifacts.length).toBe(1);
      expect(artifacts[0].mimeType).toBe("video/mp4");
    });

    it("marks ambiguous submit failure as PROVIDER_SUBMISSION_AMBIGUOUS", async () => {
      const enqueueKey = `video-ambig-${randomUUID()}`;
      await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        enqueueKey,
      );

      const workerId = randomUUID();
      const throwingProvider: VideoProviderAdapter = {
        submit: async () => {
          throw new Error("Network error");
        },
        poll: async () => ({
          status: "failed",
          failureCode: "X",
          failureSummary: "X",
        }),
        download: async () => ({
          buffer: Buffer.alloc(0),
          sourceMimeType: "video/mp4",
        }),
      };
      const fakeProbe = createFakeVideoProbe();
      const fakeStorage = createFakeVideoStorage();

      const job = await claimVideoGenerationJob(db, null, workerId);
      expect(job).toBeTruthy();

      const result = await processVideoGenerationStep(
        { db },
        job!,
        workerId,
        throwingProvider,
        fakeProbe,
        fakeStorage,
      );
      expect(result.status).toBe("failed");
      expect(result.failureCode).toBe("PROVIDER_SUBMISSION_AMBIGUOUS");
    });

    it("storage failure does not create artifact and performs cleanup", async () => {
      const enqueueKey = `video-storfail-${randomUUID()}`;
      await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        enqueueKey,
      );

      const workerId = randomUUID();
      const fakeProvider = createFakeVideoProvider();
      const fakeProbe = createFakeVideoProbe();
      const deletedKeys: string[] = [];
      const failingStorage: VideoStorageAdapter = {
        put: async () => {
          throw new Error("Storage down");
        },
        delete: async (key) => {
          deletedKeys.push(key);
        },
      };

      const job = await claimVideoGenerationJob(db, null, workerId);
      expect(job).toBeTruthy();
      await processVideoGenerationStep(
        { db },
        job!,
        workerId,
        fakeProvider,
        fakeProbe,
        failingStorage,
      );

      await db
        .update(videoGenerationJobQueue)
        .set({ availableAt: new Date().toISOString() })
        .where(eq(videoGenerationJobQueue.attemptId, job!.attemptId));

      const pollJob = await claimVideoGenerationJob(db, null, workerId);
      expect(pollJob).toBeTruthy();
      await processVideoGenerationStep(
        { db },
        pollJob!,
        workerId,
        fakeProvider,
        fakeProbe,
        failingStorage,
      );

      const downloadJob = await claimVideoGenerationJob(db, null, workerId);
      expect(downloadJob).toBeTruthy();
      const downloadResult = await processVideoGenerationStep(
        { db },
        downloadJob!,
        workerId,
        fakeProvider,
        fakeProbe,
        failingStorage,
      );
      expect(downloadResult.status).toBe("failed");
      expect(downloadResult.failureCode).toBe("STORAGE_FAILURE");

      const artifacts = await db
        .select()
        .from(videoArtifacts)
        .where(eq(videoArtifacts.attemptId, job!.attemptId));
      expect(artifacts.length).toBe(0);
    });

    it("poll failure marks attempt failed and does not call download", async () => {
      const enqueueKey = `video-pollfail-${randomUUID()}`;
      await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        enqueueKey,
      );

      const workerId = randomUUID();
      let downloadCalled = false;
      const failingPollProvider: VideoProviderAdapter = {
        submit: async (input) => ({ externalJobId: `ext-${input.attemptId}` }),
        poll: async () => {
          return {
            status: "failed",
            failureCode: "PROVIDER_REJECTED",
            failureSummary: "Provider rejected",
          };
        },
        download: async () => {
          downloadCalled = true;
          return { buffer: Buffer.alloc(0), sourceMimeType: "video/mp4" };
        },
      };
      const probe = createFakeVideoProbe();
      const storage = createFakeVideoStorage();

      const job = await claimVideoGenerationJob(db, null, workerId);
      expect(job).toBeTruthy();
      await processVideoGenerationStep(
        { db },
        job!,
        workerId,
        failingPollProvider,
        probe,
        storage,
      );

      await db
        .update(videoGenerationJobQueue)
        .set({ availableAt: new Date().toISOString() })
        .where(eq(videoGenerationJobQueue.attemptId, job!.attemptId));

      const pollJob = await claimVideoGenerationJob(db, null, workerId);
      expect(pollJob).toBeTruthy();
      const result = await processVideoGenerationStep(
        { db },
        pollJob!,
        workerId,
        failingPollProvider,
        probe,
        storage,
      );
      expect(result.status).toBe("failed");
      expect(downloadCalled).toBe(false);

      const attempt = await db
        .select()
        .from(videoAttempts)
        .where(eq(videoAttempts.id, job!.attemptId))
        .limit(1);
      expect(attempt[0].status).toBe("failed");
    });

    it("pending poll requeues and updates lastPolledAt", async () => {
      const enqueueKey = `video-pollpend-${randomUUID()}`;
      await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        enqueueKey,
      );

      const workerId = randomUUID();
      const pendingProvider: VideoProviderAdapter = {
        submit: async (input) => ({ externalJobId: `ext-${input.attemptId}` }),
        poll: async () => ({ status: "pending", retryAfterMs: 5000 }),
        download: async () => ({
          buffer: Buffer.alloc(0),
          sourceMimeType: "video/mp4",
        }),
      };
      const probe = createFakeVideoProbe();
      const storage = createFakeVideoStorage();

      const job = await claimVideoGenerationJob(db, null, workerId);
      await processVideoGenerationStep(
        { db },
        job!,
        workerId,
        pendingProvider,
        probe,
        storage,
      );

      await db
        .update(videoGenerationJobQueue)
        .set({ availableAt: new Date().toISOString() })
        .where(eq(videoGenerationJobQueue.attemptId, job!.attemptId));

      const pollJob = await claimVideoGenerationJob(db, null, workerId);
      const result = await processVideoGenerationStep(
        { db },
        pollJob!,
        workerId,
        pendingProvider,
        probe,
        storage,
      );
      expect(result.status).toBe("requeued");

      const attempt = await db
        .select()
        .from(videoAttempts)
        .where(eq(videoAttempts.id, job!.attemptId))
        .limit(1);
      expect(attempt[0].status).toBe("provider_pending");
      expect(attempt[0].lastPolledAt).toBeTruthy();
    });

    it("invalid video (probe rejection) does not create artifact or call storage.put", async () => {
      const enqueueKey = `video-invalid-${randomUUID()}`;
      await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        enqueueKey,
      );

      const workerId = randomUUID();
      let storagePutCalled = false;
      const provider = createFakeVideoProvider();
      const failingProbe: VideoProbeAdapter = {
        probe: async () => {
          throw new Error("Invalid MP4 data");
        },
      };
      const storage: VideoStorageAdapter = {
        put: async () => {
          storagePutCalled = true;
          return { key: "x" };
        },
        delete: async () => {},
      };

      const job = await claimVideoGenerationJob(db, null, workerId);
      await processVideoGenerationStep(
        { db },
        job!,
        workerId,
        provider,
        failingProbe,
        storage,
      );

      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET available_at = NOW()`,
      );
      const pollJob = await claimVideoGenerationJob(db, null, workerId);
      await processVideoGenerationStep(
        { db },
        pollJob!,
        workerId,
        provider,
        failingProbe,
        storage,
      );

      const dJob = await claimVideoGenerationJob(db, null, workerId);
      expect(dJob).toBeTruthy();
      const result = await processVideoGenerationStep(
        { db },
        dJob!,
        workerId,
        provider,
        failingProbe,
        storage,
      );
      expect(result.status).toBe("failed");
      expect(storagePutCalled).toBe(false);

      const artifacts = await db
        .select()
        .from(videoArtifacts)
        .where(eq(videoArtifacts.attemptId, job!.attemptId));
      expect(artifacts.length).toBe(0);
    });
  });

  describe("retry", () => {
    it("retries a failed attempt and preserves frozen artifact IDs", async () => {
      const enqKey = `video-retry-enq-${randomUUID()}`;
      const enqueueResult = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        enqKey,
      );
      const originalAttemptNumber = enqueueResult.attempts[0].attemptNumber;
      const attemptId = enqueueResult.attempts[0].id;

      await db
        .update(videoAttempts)
        .set({
          status: "failed",
          failureCode: "TEST_FAILURE",
          completedAt: new Date().toISOString(),
        })
        .where(eq(videoAttempts.id, attemptId));

      const retryResult = await retryVideoAttempt(
        owner,
        projectId,
        runId,
        attemptId,
        `retry-key-vid-${randomUUID()}`,
      );
      expect(retryResult.attempt.attemptNumber).toBe(originalAttemptNumber + 1);
      expect(retryResult.attempt.firstImageArtifactId).toBe(
        firstImageArtifactId,
      );
      expect(retryResult.attempt.lastImageArtifactId).toBe(lastImageArtifactId);
      expectNoForbiddenKeys(retryResult);
    });

    it("idempotent retry replay", async () => {
      const enqKey = `video-retry-idem-${randomUUID()}`;
      const enqueueResult = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        enqKey,
      );
      const attemptId = enqueueResult.attempts[0].id;

      await db
        .update(videoAttempts)
        .set({
          status: "failed",
          failureCode: "TEST_FAILURE_2",
          completedAt: new Date().toISOString(),
        })
        .where(eq(videoAttempts.id, attemptId));

      const retryKey = `retry-idem-key-${randomUUID()}`;
      const first = await retryVideoAttempt(
        owner,
        projectId,
        runId,
        attemptId,
        retryKey,
      );
      const second = await retryVideoAttempt(
        owner,
        projectId,
        runId,
        attemptId,
        retryKey,
      );
      expect(second.attempt.id).toBe(first.attempt.id);
    });
  });

  describe("stale recovery A-H", () => {
    const STALE_MS = 1000;

    async function doRecovery() {
      const { recoverStaleVideoJobs } = await import(
        "../../../../packages/workers/src/video-generation/recovery.js"
      );
      return recoverStaleVideoJobs({
        db: { execute: (q: any) => db.execute(q) },
        staleThresholdMs: STALE_MS,
      });
    }

    it("Case A: processing Job + queued Attempt → Job queued, lock cleared", async () => {
      const key = `ra-${randomUUID()}`;
      const res = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      const attId = res.attempts[0].id;
      const job = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`attempt_id = ${attId}`)
          .limit(1)
      )[0];
      const w = randomUUID();
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'processing', locked_at = NOW() - INTERVAL '1 hour', locked_by = ${w} WHERE id = ${job.id}`,
      );

      const r = await doRecovery();
      expect(r.caseARecovered).toBeGreaterThanOrEqual(1);

      const j2 = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`id = ${job.id}`)
          .limit(1)
      )[0];
      expect(j2.status).toBe("queued");
      expect(j2.lockedAt).toBeNull();
      expect(j2.lockedBy).toBeNull();
      // Cleanup: mark job terminal so it doesn't contaminate later tests
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'completed', locked_at = NULL, locked_by = NULL WHERE id = ${job.id}`,
      );
    });

    it("Case B: processing Job + submitting Attempt without externalJobId → ambiguous failure", async () => {
      const key = `rb-${randomUUID()}`;
      const res = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      const attId = res.attempts[0].id;
      const job = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`attempt_id = ${attId}`)
          .limit(1)
      )[0];
      const w = randomUUID();
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'processing', locked_at = NOW() - INTERVAL '1 hour', locked_by = ${w} WHERE id = ${job.id}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'submitting' WHERE id = ${attId}`,
      );

      const r = await doRecovery();
      expect(r.caseBRecovered).toBeGreaterThanOrEqual(1);

      const att = (
        await db
          .select()
          .from(videoAttempts)
          .where(sql`id = ${attId}`)
          .limit(1)
      )[0];
      expect(att.status).toBe("failed");
      expect(att.failureCode).toBe("PROVIDER_SUBMISSION_AMBIGUOUS");
      const j2 = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`id = ${job.id}`)
          .limit(1)
      )[0];
      expect(j2.status).toBe("failed");
    });

    it("Case C: processing Job + provider_pending Attempt with externalJobId → Job queued", async () => {
      const key = `rc-${randomUUID()}`;
      const res = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      const attId = res.attempts[0].id;
      const job = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`attempt_id = ${attId}`)
          .limit(1)
      )[0];
      const w = randomUUID();
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'processing', locked_at = NOW() - INTERVAL '1 hour', locked_by = ${w} WHERE id = ${job.id}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'submitting' WHERE id = ${attId}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'provider_pending', external_job_id = 'ext-abc' WHERE id = ${attId}`,
      );

      const r = await doRecovery();
      expect(r.caseCRecovered).toBeGreaterThanOrEqual(1);

      const j2 = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`id = ${job.id}`)
          .limit(1)
      )[0];
      expect(j2.status).toBe("queued");
      const att = (
        await db
          .select()
          .from(videoAttempts)
          .where(sql`id = ${attId}`)
          .limit(1)
      )[0];
      expect(att.status).toBe("provider_pending");
      expect(att.externalJobId).toBe("ext-abc");
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'completed', locked_at = NULL, locked_by = NULL WHERE id = ${job.id}`,
      );
    });

    it("Case D: processing Job + downloading Attempt with externalOutputRef → Job queued", async () => {
      const key = `rd-${randomUUID()}`;
      const res = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      const attId = res.attempts[0].id;
      const job = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`attempt_id = ${attId}`)
          .limit(1)
      )[0];
      const w = randomUUID();
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'processing', locked_at = NOW() - INTERVAL '1 hour', locked_by = ${w} WHERE id = ${job.id}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'submitting' WHERE id = ${attId}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'provider_pending', external_job_id = 'ext-d' WHERE id = ${attId}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'downloading', external_output_ref = 'out-xyz' WHERE id = ${attId}`,
      );

      const r = await doRecovery();
      expect(r.caseDRecovered).toBeGreaterThanOrEqual(1);

      const j2 = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`id = ${job.id}`)
          .limit(1)
      )[0];
      expect(j2.status).toBe("queued");
      const att = (
        await db
          .select()
          .from(videoAttempts)
          .where(sql`id = ${attId}`)
          .limit(1)
      )[0];
      expect(att.status).toBe("downloading");
      expect(att.externalOutputRef).toBe("out-xyz");
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'completed', locked_at = NULL, locked_by = NULL WHERE id = ${job.id}`,
      );
    });

    it("Case E: processing Job + succeeded Attempt → Job completed", async () => {
      const key = `re-${randomUUID()}`;
      const res = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      const attId = res.attempts[0].id;
      const job = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`attempt_id = ${attId}`)
          .limit(1)
      )[0];
      const w = randomUUID();
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'processing', locked_at = NOW() - INTERVAL '1 hour', locked_by = ${w} WHERE id = ${job.id}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'submitting' WHERE id = ${attId}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'provider_pending', external_job_id = 'ext-e' WHERE id = ${attId}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'downloading', external_output_ref = 'out-e' WHERE id = ${attId}`,
      );
      await db.transaction(async (tx: any) => {
        await tx.execute(
          sql`UPDATE generation_pipeline.video_attempts SET status = 'succeeded' WHERE id = ${attId}`,
        );
        await tx.execute(
          sql`INSERT INTO generation_pipeline.video_artifacts (id, attempt_id, storage_key, mime_type, byte_size, duration_ms, width, height, checksum) VALUES (${randomUUID()}, ${attId}, 'k-e', 'video/mp4', 1000, 5000, 1920, 1080, ${VIDEO_CHECKSUM})`,
        );
      });

      const r = await doRecovery();
      expect(r.caseERecovered).toBeGreaterThanOrEqual(1);

      const j2 = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`id = ${job.id}`)
          .limit(1)
      )[0];
      expect(j2.status).toBe("completed");
    });

    it("Case F: processing Job + failed Attempt → Job failed", async () => {
      const key = `rf-${randomUUID()}`;
      const res = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      const attId = res.attempts[0].id;
      const job = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`attempt_id = ${attId}`)
          .limit(1)
      )[0];
      const w = randomUUID();
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'processing', locked_at = NOW() - INTERVAL '1 hour', locked_by = ${w} WHERE id = ${job.id}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'failed', failure_code = 'TEST' WHERE id = ${attId}`,
      );

      const r = await doRecovery();
      // Failed attempt falls under Case E (terminal reconciliation), not Case F
      expect(r.caseERecovered).toBeGreaterThanOrEqual(1);

      const j2 = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`id = ${job.id}`)
          .limit(1)
      )[0];
      expect(j2.status).toBe("failed");
    });

    it("Case G: provider_pending without externalJobId → INCONSISTENT_STATE", async () => {
      const key = `rg-${randomUUID()}`;
      const res = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      const attId = res.attempts[0].id;
      const job = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`attempt_id = ${attId}`)
          .limit(1)
      )[0];
      const w = randomUUID();
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'processing', locked_at = NOW() - INTERVAL '1 hour', locked_by = ${w} WHERE id = ${job.id}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'submitting' WHERE id = ${attId}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'provider_pending' WHERE id = ${attId}`,
      );

      const r = await doRecovery();
      expect(r.caseFRecovered).toBeGreaterThanOrEqual(1);

      const att = (
        await db
          .select()
          .from(videoAttempts)
          .where(sql`id = ${attId}`)
          .limit(1)
      )[0];
      expect(att.status).toBe("failed");
      expect(att.failureCode).toBe("INCONSISTENT_STATE");
    });

    it("Case H: downloading without externalOutputRef → INCONSISTENT_STATE", async () => {
      const key = `rh-${randomUUID()}`;
      const res = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      const attId = res.attempts[0].id;
      const job = (
        await db
          .select()
          .from(videoGenerationJobQueue)
          .where(sql`attempt_id = ${attId}`)
          .limit(1)
      )[0];
      const w = randomUUID();
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'processing', locked_at = NOW() - INTERVAL '1 hour', locked_by = ${w} WHERE id = ${job.id}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'submitting' WHERE id = ${attId}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'provider_pending', external_job_id = 'ext-h' WHERE id = ${attId}`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'downloading' WHERE id = ${attId}`,
      );

      const r = await doRecovery();
      expect(r.caseFRecovered).toBeGreaterThanOrEqual(1);

      const att = (
        await db
          .select()
          .from(videoAttempts)
          .where(sql`id = ${attId}`)
          .limit(1)
      )[0];
      expect(att.status).toBe("failed");
      expect(att.failureCode).toBe("INCONSISTENT_STATE");
    });

    it("cleanup: mark all remaining non-terminal jobs as completed", async () => {
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'completed', locked_at = NULL, locked_by = NULL WHERE status IN ('queued', 'processing')`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'failed', failure_code = 'TEST_CLEANUP', completed_at = NOW() WHERE status IN ('queued', 'submitting', 'provider_pending', 'downloading')`,
      );
    });
  });

  describe("source image validation", () => {
    it("rejects wrong first-frame role", async () => {
      await expect(
        enqueueVideoGeneration(
          owner,
          projectId,
          runId,
          {
            approvedRevisionId: revisionId,
            scenePlanId,
            targets: [
              {
                sceneIndex: 0,
                firstImageArtifactId: lastImageArtifactId,
                lastImageArtifactId: lastImageArtifactId,
              },
            ],
          },
          `sv-wf-${randomUUID()}`,
        ),
      ).rejects.toThrow(VideoGenerationError);
    });

    it("rejects wrong last-frame role", async () => {
      await expect(
        enqueueVideoGeneration(
          owner,
          projectId,
          runId,
          {
            approvedRevisionId: revisionId,
            scenePlanId,
            targets: [
              {
                sceneIndex: 0,
                firstImageArtifactId: firstImageArtifactId,
                lastImageArtifactId: firstImageArtifactId,
              },
            ],
          },
          `sv-wl-${randomUUID()}`,
        ),
      ).rejects.toThrow(VideoGenerationError);
    });

    it("rejects missing first artifact", async () => {
      await expect(
        enqueueVideoGeneration(
          owner,
          projectId,
          runId,
          {
            approvedRevisionId: revisionId,
            scenePlanId,
            targets: [
              {
                sceneIndex: 0,
                firstImageArtifactId: randomUUID(),
                lastImageArtifactId: lastImageArtifactId,
              },
            ],
          },
          `sv-mf-${randomUUID()}`,
        ),
      ).rejects.toThrow(VideoGenerationError);
    });

    it("rejects missing last artifact", async () => {
      await expect(
        enqueueVideoGeneration(
          owner,
          projectId,
          runId,
          {
            approvedRevisionId: revisionId,
            scenePlanId,
            targets: [
              {
                sceneIndex: 0,
                firstImageArtifactId: firstImageArtifactId,
                lastImageArtifactId: randomUUID(),
              },
            ],
          },
          `sv-ml-${randomUUID()}`,
        ),
      ).rejects.toThrow(VideoGenerationError);
    });

    it("rejects duplicate sceneIndex targets", async () => {
      await expect(
        enqueueVideoGeneration(
          owner,
          projectId,
          runId,
          {
            approvedRevisionId: revisionId,
            scenePlanId,
            targets: [
              { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
              { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
            ],
          },
          `sv-dup-${randomUUID()}`,
        ),
      ).rejects.toThrow();
    });

    it("rollback: rejected enqueue creates zero requests", async () => {
      const before = (
        await db.execute(
          sql`SELECT count(*) as c FROM generation_pipeline.video_generation_requests`,
        )
      ).rows[0] as any;
      const key = `sv-rb-${randomUUID()}`;
      try {
        await enqueueVideoGeneration(
          owner,
          projectId,
          runId,
          {
            approvedRevisionId: revisionId,
            scenePlanId,
            targets: [
              {
                sceneIndex: 0,
                firstImageArtifactId: randomUUID(),
                lastImageArtifactId: lastImageArtifactId,
              },
            ],
          },
          key,
        );
      } catch {}
      const after = (
        await db.execute(
          sql`SELECT count(*) as c FROM generation_pipeline.video_generation_requests`,
        )
      ).rows[0] as any;
      expect(Number(after.c)).toBe(Number(before.c));
    });
  });

  describe("claim concurrency", () => {
    it("two workers cannot claim the same job (SKIP LOCKED)", async () => {
      const key = `cc1-${randomUUID()}`;
      await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      const key2 = `cc2-${randomUUID()}`;
      await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key2,
      );

      const [j1, j2] = await Promise.all([
        claimVideoGenerationJob(db, null, randomUUID()),
        claimVideoGenerationJob(db, null, randomUUID()),
      ]);
      if (j1 && j2) expect(j1.attemptId).not.toBe(j2.attemptId);
    });

    it("future availableAt job is not claimable", async () => {
      const key = `ccf-${randomUUID()}`;
      await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET available_at = NOW() + INTERVAL '1 hour' WHERE status = 'queued'`,
      );
      const j = await claimVideoGenerationJob(db, null, randomUUID());
      expect(j).toBeNull();
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET available_at = NOW() WHERE status = 'queued'`,
      );
    });

    it("terminal attempt job is not claimed", async () => {
      const key = `cct-${randomUUID()}`;
      const res = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'failed', failure_code = 'TEST', completed_at = NOW() WHERE id = ${res.attempts[0].id}`,
      );
      // Also clear any stale queued jobs from previous tests
      await db.execute(
        sql`DELETE FROM jobs.video_generation_job_queue WHERE status = 'queued' AND attempt_id != ${res.attempts[0].id}`,
      );
      // The job for our attempt is still 'queued' but attempt is 'failed' - should not be claimed
      const j = await claimVideoGenerationJob(db, null, randomUUID());
      // Either null (nothing to claim) or not our failed attempt
      if (j) expect(j.attemptId).not.toBe(res.attempts[0].id);
    });

    it("wrong lockedBy cannot finalize", async () => {
      const key = `ccw-${randomUUID()}`;
      await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        key,
      );
      const w = randomUUID();
      const job = await claimVideoGenerationJob(db, null, w);
      expect(job).toBeTruthy();
      await db.transaction(async (tx: any) => {
        const r = await tx.execute(
          sql`UPDATE jobs.video_generation_job_queue SET status = 'completed' WHERE id = ${job!.queueJobId} AND status = 'processing' AND locked_by = ${randomUUID()}`,
        );
        expect(r.rowCount).toBe(0);
      });
    });

    it("cleanup: mark remaining non-terminal jobs as completed", async () => {
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'completed', locked_at = NULL, locked_by = NULL WHERE status IN ('queued', 'processing')`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'failed', failure_code = 'TEST_CLEANUP', completed_at = NOW() WHERE status IN ('queued', 'submitting', 'provider_pending', 'downloading')`,
      );
    });
  });

  describe("retry concurrency", () => {
    it("concurrent retries with same key return same attempt", async () => {
      const ek = `rce-${randomUUID()}`;
      const enq = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        ek,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'failed', failure_code = 'TEST', completed_at = NOW() WHERE id = ${enq.attempts[0].id}`,
      );
      const rk = `rck-${randomUUID()}`;
      const [r1, r2] = await Promise.all([
        retryVideoAttempt(owner, projectId, runId, enq.attempts[0].id, rk),
        retryVideoAttempt(owner, projectId, runId, enq.attempts[0].id, rk),
      ]);
      expect(r1.attempt.id).toBe(r2.attempt.id);
    });

    it("different keys produce distinct attempt numbers", async () => {
      const ek = `rce2-${randomUUID()}`;
      const enq = await enqueueVideoGeneration(
        owner,
        projectId,
        runId,
        {
          approvedRevisionId: revisionId,
          scenePlanId,
          targets: [
            { sceneIndex: 0, firstImageArtifactId, lastImageArtifactId },
          ],
        },
        ek,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'failed', failure_code = 'TEST', completed_at = NOW() WHERE id = ${enq.attempts[0].id}`,
      );
      const [r1, r2] = await Promise.all([
        retryVideoAttempt(
          owner,
          projectId,
          runId,
          enq.attempts[0].id,
          `rck3a-${randomUUID()}`,
        ),
        retryVideoAttempt(
          owner,
          projectId,
          runId,
          enq.attempts[0].id,
          `rck3b-${randomUUID()}`,
        ),
      ]);
      expect(
        new Set([r1.attempt.attemptNumber, r2.attempt.attemptNumber]).size,
      ).toBe(2);
    });

    it("cleanup: mark remaining non-terminal jobs as completed", async () => {
      await db.execute(
        sql`UPDATE jobs.video_generation_job_queue SET status = 'completed', locked_at = NULL, locked_by = NULL WHERE status IN ('queued', 'processing')`,
      );
      await db.execute(
        sql`UPDATE generation_pipeline.video_attempts SET status = 'failed', failure_code = 'TEST_CLEANUP', completed_at = NOW() WHERE status IN ('queued', 'submitting', 'provider_pending', 'downloading')`,
      );
    });
  });

  it("freezes MiniMax production video settings at 6 seconds", async () => {
    const enq = await enqueueVideoGeneration(
      owner,
      projectId,
      runId,
      {
        approvedRevisionId: revisionId,
        scenePlanId,
        targets: [{ sceneIndex: 0, firstImageArtifactId, lastImageArtifactId }],
      },
      `prod-freeze-${randomUUID()}`,
    );

    const [attempt] = await db
      .select()
      .from(videoAttempts)
      .where(eq(videoAttempts.id, enq.attempts[0].id));

    expect(attempt.provider).toBe("minimax");
    expect(attempt.modelId).toBe("minimax-halu-video");
    const settings = attempt.settings as Record<string, unknown>;
    expect(settings.durationSecondsPerScene).toBe(6);
    const res = settings.resolution as string;
    expect(["768P", "1080P"]).toContain(res);
  });

  it("retry preserves frozen production video settings", async () => {
    const enq = await enqueueVideoGeneration(
      owner,
      projectId,
      runId,
      {
        approvedRevisionId: revisionId,
        scenePlanId,
        targets: [{ sceneIndex: 0, firstImageArtifactId, lastImageArtifactId }],
      },
      `prod-retry-${randomUUID()}`,
    );

    const originalId = enq.attempts[0].id;

    await db
      .update(videoAttempts)
      .set({
        status: "failed",
        failureCode: "TEST_FAILURE",
        completedAt: new Date().toISOString(),
      })
      .where(eq(videoAttempts.id, originalId));

    const retry = await retryVideoAttempt(
      owner,
      projectId,
      runId,
      originalId,
      `prod-retry-key-${randomUUID()}`,
    );

    const [stored] = await db
      .select()
      .from(videoAttempts)
      .where(eq(videoAttempts.id, retry.attempt.id));

    expect(stored.firstImageArtifactId).toBe(firstImageArtifactId);
    expect(stored.lastImageArtifactId).toBe(lastImageArtifactId);
    expect(stored.provider).toBe("minimax");
    expect(stored.modelId).toBe("minimax-halu-video");
    const s = stored.settings as Record<string, unknown>;
    expect(s.durationSecondsPerScene).toBe(6);
    const res = s.resolution as string;
    expect(["768P", "1080P"]).toContain(res);
  });
});
