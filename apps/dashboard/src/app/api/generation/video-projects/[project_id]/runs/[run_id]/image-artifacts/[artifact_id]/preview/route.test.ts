import { beforeEach, describe, expect, it, vi } from "vitest";
import { imageArtifactPreviewResponseSchema } from "@scrimspec/shared-types";
import type { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ getPreview: vi.fn(), getUser: vi.fn() }));
vi.mock("@/server/image-generation", () => ({
  getImageArtifactPreview: mocks.getPreview,
}));
vi.mock("@/shared/lib/auth", () => ({
  getTrustedUserId: mocks.getUser,
  unauthorizedResponse: () => new Response("Unauthorized", { status: 401 }),
}));
vi.mock("@/server/generation-runs", () => ({
  GenerationFoundationError: class GenerationFoundationError extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  },
}));
import { GET } from "./route";

const ids = () => ({
  project_id: crypto.randomUUID(),
  run_id: crypto.randomUUID(),
  artifact_id: crypto.randomUUID(),
});
describe("image artifact preview route", () => {
  beforeEach(() => {
    mocks.getPreview.mockReset();
    mocks.getUser.mockReturnValue(crypto.randomUUID());
  });
  it("returns only the safe schema and private cache control", async () => {
    const params = ids();
    const safe = {
      url: "https://signed.test/image",
      expiresAt: new Date().toISOString(),
    };
    mocks.getPreview.mockResolvedValue(safe);
    const response = await GET(new Request("http://test") as NextRequest, {
      params: Promise.resolve(params),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("Cache-Control")).toContain("private");
    expect(
      imageArtifactPreviewResponseSchema.parse(await response.json()),
    ).toEqual(safe);
  });
  it("rejects invalid route UUIDs and unauthenticated requests", async () => {
    let response = await GET(new Request("http://test") as NextRequest, {
      params: Promise.resolve({ ...ids(), project_id: "bad" }),
    });
    expect(response.status).toBe(400);
    mocks.getUser.mockReturnValue(null);
    response = await GET(new Request("http://test") as NextRequest, {
      params: Promise.resolve(ids()),
    });
    expect(response.status).toBe(401);
  });
  it("maps signer infrastructure failure to a safe 500", async () => {
    mocks.getPreview.mockRejectedValue(new Error("secret storage failure"));
    const response = await GET(new Request("http://test") as NextRequest, {
      params: Promise.resolve(ids()),
    });
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("secret");
  });
});
