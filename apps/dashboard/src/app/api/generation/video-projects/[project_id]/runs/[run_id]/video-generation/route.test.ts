import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  enqueue: vi.fn(),
  getStatus: vi.fn(),
  getUser: vi.fn(),
}));
vi.mock("@/server/video-generation", () => ({
  enqueueVideoGeneration: mocks.enqueue,
  getVideoGenerationStatus: mocks.getStatus,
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
import { GET, POST } from "./route";
import { VideoGenerationError } from "@/server/video-generation";
import { GenerationFoundationError } from "@/server/generation-runs";

const projectId = crypto.randomUUID();
const runId = crypto.randomUUID();

function request(
  method: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  return new NextRequest("http://test", {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function params(
  overrides: Partial<{ project_id: string; run_id: string }> = {},
) {
  return {
    project_id: overrides.project_id ?? projectId,
    run_id: overrides.run_id ?? runId,
  };
}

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
  status: "queued",
  createdAt: new Date().toISOString(),
};
const safeAttempt = {
  id: crypto.randomUUID(),
  runId,
  requestId: safeRequest.id,
  scenePlanId: safeRequest.scenePlanId,
  sceneIndex: 0,
  attemptNumber: 1,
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

const validBody = {
  approvedRevisionId: crypto.randomUUID(),
  scenePlanId: crypto.randomUUID(),
  targets: [
    {
      sceneIndex: 0,
      firstImageArtifactId: crypto.randomUUID(),
      lastImageArtifactId: crypto.randomUUID(),
    },
  ],
};

describe("POST /video-generation", () => {
  beforeEach(() => {
    mocks.enqueue.mockReset();
    mocks.getUser.mockReturnValue(crypto.randomUUID());
  });

  it("rejects unauthenticated request", async () => {
    mocks.getUser.mockReturnValue(null);
    const res = await POST(
      request("POST", validBody, { "Idempotency-Key": "key-1" }),
      {
        params: Promise.resolve(params()),
      },
    );
    expect(res.status).toBe(401);
  });

  it("rejects missing Idempotency-Key header", async () => {
    const res = await POST(request("POST", validBody), {
      params: Promise.resolve(params()),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("MISSING_IDEMPOTENCY_KEY");
  });

  it("rejects invalid body via ZodError from service", async () => {
    mocks.enqueue.mockRejectedValue(
      new z.ZodError([
        {
          code: z.ZodIssueCode.invalid_type,
          expected: "string",
          received: "undefined",
          path: ["approvedRevisionId"],
          message: "Required",
        },
      ]),
    );
    const res = await POST(
      request("POST", {}, { "Idempotency-Key": "key-4" }),
      {
        params: Promise.resolve(params()),
      },
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("VALIDATION_ERROR");
  });

  it("maps ownership failure to 404 without disclosing foreign resources", async () => {
    mocks.enqueue.mockRejectedValue(
      new GenerationFoundationError(404, "Generation run not found"),
    );
    const res = await POST(
      request("POST", validBody, { "Idempotency-Key": "key-5" }),
      {
        params: Promise.resolve(params()),
      },
    );
    expect(res.status).toBe(404);
  });

  it("maps VideoGenerationError to intended safe HTTP status", async () => {
    mocks.enqueue.mockRejectedValue(
      new VideoGenerationError(
        "VIDEO_PROVIDER_UNSUPPORTED",
        400,
        "Video provider is not supported",
      ),
    );
    const res = await POST(
      request("POST", validBody, { "Idempotency-Key": "key-6" }),
      {
        params: Promise.resolve(params()),
      },
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("VIDEO_PROVIDER_UNSUPPORTED");
  });

  it("successful POST returns 201 with only safe public fields", async () => {
    mocks.enqueue.mockResolvedValue({
      request: safeRequest,
      attempts: [safeAttempt],
      idempotentReplay: false,
    });
    const res = await POST(
      request("POST", validBody, { "Idempotency-Key": "key-7" }),
      {
        params: Promise.resolve(params()),
      },
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    assertNoForbiddenKeys(body);
    expect(body.request.status).toBe("queued");
  });

  it("idempotent replay returns 200", async () => {
    mocks.enqueue.mockResolvedValue({
      request: safeRequest,
      attempts: [safeAttempt],
      idempotentReplay: true,
    });
    const res = await POST(
      request("POST", validBody, { "Idempotency-Key": "key-8" }),
      {
        params: Promise.resolve(params()),
      },
    );
    expect(res.status).toBe(200);
  });
});

describe("GET /video-generation", () => {
  beforeEach(() => {
    mocks.getStatus.mockReset();
    mocks.getUser.mockReturnValue(crypto.randomUUID());
  });

  it("rejects unauthenticated request", async () => {
    mocks.getUser.mockReturnValue(null);
    const res = await GET(request("GET"), {
      params: Promise.resolve(params()),
    });
    expect(res.status).toBe(401);
  });

  it("maps ownership failure to 404", async () => {
    mocks.getStatus.mockRejectedValue(
      new GenerationFoundationError(404, "Generation run not found"),
    );
    const res = await GET(request("GET"), {
      params: Promise.resolve(params()),
    });
    expect(res.status).toBe(404);
  });

  it("returns canonical safe status shape", async () => {
    mocks.getStatus.mockResolvedValue({
      currentApprovedRevisionId: crypto.randomUUID(),
      requests: [safeRequest],
      attempts: [{ ...safeAttempt, artifact: null }],
    });
    const res = await GET(request("GET"), {
      params: Promise.resolve(params()),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty("currentApprovedRevisionId");
    expect(body).toHaveProperty("requests");
    expect(body).toHaveProperty("attempts");
    expect(body).not.toHaveProperty("scenePlans");
    expect(body).not.toHaveProperty("artifacts");
    assertNoForbiddenKeys(body);
  });

  it("maps internal errors to 500", async () => {
    mocks.getStatus.mockRejectedValue(new Error("DB down"));
    const res = await GET(request("GET"), {
      params: Promise.resolve(params()),
    });
    expect(res.status).toBe(500);
  });
});
