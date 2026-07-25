const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ALLOW_FLAG = "ALLOW_PAID_VIDEO_SMOKE_TEST";
export const ATTEMPT_ID_ENV = "VIDEO_SMOKE_ATTEMPT_ID";
export const CONFIRM_FLAG = "VIDEO_SMOKE_CONFIRM";
export const MAX_DURATION_ENV = "VIDEO_SMOKE_MAX_DURATION_MS";

export const DEFAULT_MAX_DURATION_MS = 30 * 60 * 1000;
export const POLL_INTERVAL_MS = 5000;

export interface VideoSmokeGuardResult {
  allowed: boolean;
  reason?: string;
}

export interface VideoSmokePreflightResult {
  ok: boolean;
  missing: string[];
}

export function checkVideoSmokeGuards(): VideoSmokeGuardResult {
  if (process.env[ALLOW_FLAG] !== "true") {
    return {
      allowed: false,
      reason: `${ALLOW_FLAG} is not set to "true"`,
    };
  }

  const attemptId = process.env[ATTEMPT_ID_ENV];
  if (!attemptId) {
    return {
      allowed: false,
      reason: `${ATTEMPT_ID_ENV} is not set`,
    };
  }

  const confirmValue = process.env[CONFIRM_FLAG];
  if (confirmValue !== undefined && confirmValue !== "minimax-paid-call") {
    return {
      allowed: false,
      reason: `${CONFIRM_FLAG} must be set to "minimax-paid-call" to confirm paid call intent`,
    };
  }

  return { allowed: true };
}

export function preflightVideoSmoke(): VideoSmokePreflightResult {
  const missing: string[] = [];

  if (process.env[ALLOW_FLAG] !== "true") {
    missing.push(ALLOW_FLAG);
  }

  const attemptId = process.env[ATTEMPT_ID_ENV];
  if (!attemptId || !UUID_REGEX.test(attemptId)) {
    missing.push(`${ATTEMPT_ID_ENV} (valid UUID)`);
  }

  if (process.env[CONFIRM_FLAG] !== "minimax-paid-call") {
    missing.push(CONFIRM_FLAG);
  }

  if (!process.env.DRIZZLE_DATABASE_URL && !process.env.DATABASE_URL) {
    missing.push("DRIZZLE_DATABASE_URL (or DATABASE_URL)");
  }

  if (!process.env.MINIMAX_API_KEY) {
    missing.push("MINIMAX_API_KEY");
  }

  if (!process.env.MINIMAX_BASE_URL) {
    missing.push("MINIMAX_BASE_URL");
  }

  if (!process.env.R2_ACCOUNT_ID) {
    missing.push("R2_ACCOUNT_ID");
  }
  if (!process.env.R2_ACCESS_KEY_ID) {
    missing.push("R2_ACCESS_KEY_ID");
  }
  if (!process.env.R2_SECRET_ACCESS_KEY) {
    missing.push("R2_SECRET_ACCESS_KEY");
  }

  return { ok: missing.length === 0, missing };
}
