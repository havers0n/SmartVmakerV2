import { describe, expect, it, afterEach } from "vitest";
import { preflightVideoSmoke } from "../../video-generation/smoke-test-config";
const AID = "550e8400-e29b-41d4-a716-446655440000";
const orig = { ...process.env };
function rest() {
  for (const k of Object.keys(process.env)) {
    if (!(k in orig)) delete process.env[k];
  }
  Object.assign(process.env, orig);
}
describe("preflightVideoSmoke", () => {
  afterEach(rest);
  it("1. fails ALLOW missing", () => {
    delete process.env.ALLOW_PAID_VIDEO_SMOKE_TEST;
    expect(preflightVideoSmoke().ok).toBe(false);
  });
  it("2. fails ATTEMPT not UUID", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "true";
    process.env.VIDEO_SMOKE_ATTEMPT_ID = "bad";
    expect(preflightVideoSmoke().ok).toBe(false);
  });
  it("3. fails CONFIRM wrong", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "true";
    process.env.VIDEO_SMOKE_ATTEMPT_ID = AID;
    process.env.VIDEO_SMOKE_CONFIRM = "no";
    expect(preflightVideoSmoke().ok).toBe(false);
  });
  it("4. fails DRIZZLE missing", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "true";
    process.env.VIDEO_SMOKE_ATTEMPT_ID = AID;
    process.env.VIDEO_SMOKE_CONFIRM = "minimax-paid-call";
    delete process.env.DRIZZLE_DATABASE_URL;
    delete process.env.DATABASE_URL;
    expect(preflightVideoSmoke().ok).toBe(false);
  });
  it("5. fails MINIMAX_API_KEY", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "true";
    process.env.VIDEO_SMOKE_ATTEMPT_ID = AID;
    process.env.VIDEO_SMOKE_CONFIRM = "minimax-paid-call";
    process.env.DRIZZLE_DATABASE_URL = "x";
    delete process.env.MINIMAX_API_KEY;
    expect(preflightVideoSmoke().ok).toBe(false);
  });
  it("6. fails MINIMAX_BASE_URL", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "true";
    process.env.VIDEO_SMOKE_ATTEMPT_ID = AID;
    process.env.VIDEO_SMOKE_CONFIRM = "minimax-paid-call";
    process.env.DRIZZLE_DATABASE_URL = "x";
    process.env.MINIMAX_API_KEY = "x";
    delete process.env.MINIMAX_BASE_URL;
    expect(preflightVideoSmoke().ok).toBe(false);
  });
  it("7. fails R2 missing", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "true";
    process.env.VIDEO_SMOKE_ATTEMPT_ID = AID;
    process.env.VIDEO_SMOKE_CONFIRM = "minimax-paid-call";
    process.env.DRIZZLE_DATABASE_URL = "x";
    process.env.MINIMAX_API_KEY = "x";
    process.env.MINIMAX_BASE_URL = "x";
    delete process.env.R2_ACCOUNT_ID;
    delete process.env.R2_ACCESS_KEY_ID;
    delete process.env.R2_SECRET_ACCESS_KEY;
    const r = preflightVideoSmoke();
    expect(r.ok).toBe(false);
  });
  it("8. passes all config", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "true";
    process.env.VIDEO_SMOKE_ATTEMPT_ID = AID;
    process.env.VIDEO_SMOKE_CONFIRM = "minimax-paid-call";
    process.env.DRIZZLE_DATABASE_URL = "x";
    process.env.MINIMAX_API_KEY = "x";
    process.env.MINIMAX_BASE_URL = "x";
    process.env.R2_ACCOUNT_ID = "x";
    process.env.R2_ACCESS_KEY_ID = "x";
    process.env.R2_SECRET_ACCESS_KEY = "x";
    expect(preflightVideoSmoke().ok).toBe(true);
  });
  it("9. no secrets in output", () => {
    process.env.ALLOW_PAID_VIDEO_SMOKE_TEST = "true";
    process.env.VIDEO_SMOKE_ATTEMPT_ID = AID;
    process.env.VIDEO_SMOKE_CONFIRM = "minimax-paid-call";
    process.env.DRIZZLE_DATABASE_URL = "x";
    process.env.MINIMAX_API_KEY = "sk-secret";
    process.env.MINIMAX_BASE_URL = "x";
    process.env.R2_ACCOUNT_ID = "x";
    process.env.R2_ACCESS_KEY_ID = "x";
    process.env.R2_SECRET_ACCESS_KEY = "x";
    expect(preflightVideoSmoke().missing.join()).not.toContain("sk-secret");
  });
});
