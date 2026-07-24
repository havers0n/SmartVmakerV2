import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  retry: vi.fn(),
  getUser: vi.fn(),
}));
vi.mock("@/server/video-generation", () => ({
  retryVideoAttempt: mocks.retry,
  VideoGenerationError: class VideoGenerationError extends Error {
    status: number;
    code: string;
    constructor(code: string, status: number, message: string) {
      super(message);
      this.code = code;
      this.status = status;
    }
  },
}));
vi.mock("@/shared/lib/auth", () => ({
  getTrustedUserId: mocks.getUser,
  unauthorizedResponse: () => new Response("Unauthorized", { status: 401 }),
}));
vi.mock("@/server/generation-runs", () => ({
  GenerationFoundationError: class GenerationFoundationError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
}));
import { POST } from "./route";
import { VideoGenerationError } from "@/server/video-generation";
import { GenerationFoundationError } from "@/server/generation-runs";

const projectId = crypto.randomUUID();
const runId = crypto.randomUUID();
const attemptId = crypto.randomUUID();

const safeRequest = {
  id: crypto.randomUUID(),
  runId,
  scenePlanId: crypto.randomUUID(),
  approvedRevisionId: crypto.randomUUID(),
  targets: [
    {
      sceneIndex: 0,
      firstImageArtifactId: crypto.randomUUID(),
      lastImageArtifactId: crypto.randomUUID(),
    },
  ],
  provider: "minimax",
  modelId: "minimax-halu-video",
  status: "queued" as const,
  createdAt: new Date().toISOString(),
};
const safeAttempt = {
  id: crypto.randomUUID(),
  runId,
  requestId: safeRequest.id,
  scenePlanId: safeRequest.scenePlanId,
  sceneIndex: 0,
  attemptNumber: 2,
  firstImageArtifactId: safeRequest.targets[0].firstImageArtifactId,
  lastImageArtifactId: safeRequest.targets[0].lastImageArtifactId,
  status: "queued" as const,
  provider: "minimax",
  modelId: "minimax-halu-video",
  failureCode: null,
  failureSummary: null,
  queuedAt: new Date().toISOString(),
  submittedAt: null,
  lastPolledAt: null,
  downloadStartedAt: null,
  completedAt: null,
};

const FORBIDDEN_KEYS = [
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
];

function assertNoForbiddenKeys(obj: unknown, path = "root"): void {
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => assertNoForbiddenKeys(v, `${path}[${i}]`));
    return;
  }
  if (!obj || typeof obj !== "object") return;
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    expect(FORBIDDEN_KEYS).not.toContain(key);
    assertNoForbiddenKeys(
      (obj as Record<string, unknown>)[key],
      `${path}.${key}`,
    );
  }
}

function request(headers?: Record<string, string>) {
  return new NextRequest("http://test", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function params(
  overrides: Partial<{
    project_id: string;
    run_id: string;
    attempt_id: string;
  }> = {},
) {
  return {
    project_id: overrides.project_id ?? projectId,
    run_id: overrides.run_id ?? runId,
    attempt_id: overrides.attempt_id ?? attemptId,
  };
}

describe("POST /retry", () => {
  beforeEach(() => {
    mocks.retry.mockReset();
    mocks.getUser.mockReturnValue(crypto.randomUUID());
  });

  it("rejects unauthenticated request", async () => {
    mocks.getUser.mockReturnValue(null);
    const res = await POST(request({ "Idempotency-Key": "retry-1" }), {
      params: Promise.resolve(params()),
    });
    expect(res.status).toBe(401);
  });

  it("rejects missing Idempotency-Key", async () => {
    const res = await POST(request(), { params: Promise.resolve(params()) });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("MISSING_IDEMPOTENCY_KEY");
  });

  it("rejects malformed attemptId via ZodError", async () => {
    mocks.retry.mockRejectedValue(
      new z.ZodError([
        {
          code: z.ZodIssueCode.invalid_string,
          message: "Invalid uuid",
          path: ["attemptId"],
          validation: "uuid",
        },
      ]),
    );
    const res = await POST(request({ "Idempotency-Key": "retry-2" }), {
      params: Promise.resolve(params()),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("VALIDATION_ERROR");
  });

  it("maps non-failed attempt error to safe 400", async () => {
    mocks.retry.mockRejectedValue(
      new VideoGenerationError(
        "ATTEMPT_NOT_FAILED",
        400,
        "Only failed attempts can be retried",
      ),
    );
    const res = await POST(request({ "Idempotency-Key": "retry-4" }), {
      params: Promise.resolve(params()),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("ATTEMPT_NOT_FAILED");
  });

  it("maps foreign attempt to non-disclosing 404", async () => {
    mocks.retry.mockRejectedValue(
      new GenerationFoundationError(404, "Video attempt not found"),
    );
    const res = await POST(request({ "Idempotency-Key": "retry-5" }), {
      params: Promise.resolve(params()),
    });
    expect(res.status).toBe(404);
  });

  it("successful retry returns 201 with safe request and attempt", async () => {
    mocks.retry.mockResolvedValue({
      request: safeRequest,
      attempt: safeAttempt,
    });
    const res = await POST(request({ "Idempotency-Key": "retry-6" }), {
      params: Promise.resolve(params()),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toHaveProperty("request");
    expect(body).toHaveProperty("attempt");
    assertNoForbiddenKeys(body);
  });
});
