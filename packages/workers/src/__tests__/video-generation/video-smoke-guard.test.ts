import { describe, expect, it } from "vitest";
import { checkVideoSmokeGuards } from "../../video-generation/smoke-test";

describe("VideoSmokeGuard", () => {
  const originalEnv = { ...process.env };

  function restoreEnv() {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, originalEnv);
  }

  it("1. blocked when ALLOW_PAID_VIDEO_SMOKE_TEST is not set", () => {
    delete process.env.ALLOW_PAID_VIDEO_SMOKE_TEST;
    delete process.env.VIDEO_SMOKE_ATTEMPT_ID;
    const result = checkVideoSmokeGuards();
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("ALLOW_PAID_VIDEO_SMOKE_TEST");
    restoreEnv();
  });

  it("2. blocked when ALLOW_PAID_VIDEO_SMOKE_TEST is not true", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "false";
    delete process.env.VIDEO_SMOKE_ATTEMPT_ID;
    const result = checkVideoSmokeGuards();
    expect(result.allowed).toBe(false);
    restoreEnv();
  });

  it("3. blocked when VIDEO_SMOKE_ATTEMPT_ID is missing", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "true";
    delete process.env.VIDEO_SMOKE_ATTEMPT_ID;
    const result = checkVideoSmokeGuards();
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("VIDEO_SMOKE_ATTEMPT_ID");
    restoreEnv();
  });

  it("4. blocked when VIDEO_SMOKE_CONFIRM is set to wrong value", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "true";
    process.env.VIDEO_SMOKE_ATTEMPT_ID = "test-attempt-id";
    process.env.VIDEO_SMOKE_CONFIRM = "wrong-value";
    const result = checkVideoSmokeGuards();
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("VIDEO_SMOKE_CONFIRM");
    restoreEnv();
  });

  it("5. allows when all flags are set correctly", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "true";
    process.env.VIDEO_SMOKE_ATTEMPT_ID = "test-attempt-id";
    process.env.VIDEO_SMOKE_CONFIRM = "minimax-paid-call";
    const result = checkVideoSmokeGuards();
    expect(result.allowed).toBe(true);
    restoreEnv();
  });

  it("6. allows when confirmation is not required", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "true";
    process.env.VIDEO_SMOKE_ATTEMPT_ID = "test-attempt-id";
    delete process.env.VIDEO_SMOKE_CONFIRM;
    const result = checkVideoSmokeGuards();
    expect(result.allowed).toBe(true);
    restoreEnv();
  });
});
