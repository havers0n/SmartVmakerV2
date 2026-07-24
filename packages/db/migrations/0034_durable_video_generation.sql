-- Durable Video Generation Foundation
-- Immutable Video Generation Requests, Attempts, Artifacts, and Queue.

-- ============================================================
-- 1. generation_pipeline.video_generation_requests
-- ============================================================
CREATE TABLE "generation_pipeline"."video_generation_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "run_id" uuid NOT NULL REFERENCES "generation_pipeline"."generation_runs"("id") ON DELETE CASCADE,
  "scene_plan_id" uuid NOT NULL,
  "approved_revision_id" uuid NOT NULL,
  "idempotency_key" text NOT NULL,
  "request_fingerprint" text NOT NULL,
  "targets" jsonb NOT NULL,
  "provider" text NOT NULL,
  "model_id" text NOT NULL,
  "model_catalog_revision" text,
  "settings" jsonb NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "video_generation_requests_run_idempotency_unique" UNIQUE ("run_id", "idempotency_key"),
  CONSTRAINT "video_generation_requests_run_id_scene_plan_unique" UNIQUE ("run_id", "id", "scene_plan_id"),
  CONSTRAINT "video_generation_requests_run_scene_plan_fk"
    FOREIGN KEY ("run_id", "scene_plan_id")
    REFERENCES "generation_pipeline"."scene_plans"("run_id", "id"),
  CONSTRAINT "video_generation_requests_run_revision_fk"
    FOREIGN KEY ("run_id", "approved_revision_id")
    REFERENCES "generation_pipeline"."approved_scenario_revisions"("run_id", "id"),
  CONSTRAINT "video_generation_requests_idempotency_key_check" CHECK (length("idempotency_key") BETWEEN 1 AND 200),
  CONSTRAINT "video_generation_requests_targets_check" CHECK (jsonb_typeof("targets") = 'array' AND jsonb_array_length("targets") > 0),
  CONSTRAINT "video_generation_requests_settings_check" CHECK (jsonb_typeof("settings") = 'object')
);
CREATE INDEX "video_generation_requests_run_created_idx" ON "generation_pipeline"."video_generation_requests" ("run_id", "created_at" DESC);

-- ============================================================
-- 2. generation_pipeline.video_attempts
-- ============================================================
CREATE TABLE "generation_pipeline"."video_attempts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "run_id" uuid NOT NULL REFERENCES "generation_pipeline"."generation_runs"("id") ON DELETE CASCADE,
  "request_id" uuid NOT NULL,
  "scene_plan_id" uuid NOT NULL,
  "scene_index" integer NOT NULL,
  "attempt_number" integer NOT NULL,
  "first_image_artifact_id" uuid NOT NULL,
  "last_image_artifact_id" uuid NOT NULL,
  "status" text NOT NULL DEFAULT 'queued',
  "prompt" text NOT NULL,
  "provider" text NOT NULL,
  "model_id" text NOT NULL,
  "settings" jsonb NOT NULL,
  "external_job_id" text,
  "external_output_ref" text,
  "failure_code" text,
  "failure_summary" text,
  "internal_diagnostics" jsonb,
  "queued_at" timestamptz NOT NULL DEFAULT now(),
  "submitted_at" timestamptz,
  "last_polled_at" timestamptz,
  "download_started_at" timestamptz,
  "completed_at" timestamptz,
  CONSTRAINT "video_attempts_plan_scene_number_unique" UNIQUE ("scene_plan_id", "scene_index", "attempt_number"),
  CONSTRAINT "video_attempts_run_scene_plan_fk"
    FOREIGN KEY ("run_id", "scene_plan_id")
    REFERENCES "generation_pipeline"."scene_plans"("run_id", "id"),
  CONSTRAINT "video_attempts_run_request_scene_plan_fk"
    FOREIGN KEY ("run_id", "request_id", "scene_plan_id")
    REFERENCES "generation_pipeline"."video_generation_requests"("run_id", "id", "scene_plan_id"),
  CONSTRAINT "video_attempts_first_image_artifact_fk"
    FOREIGN KEY ("first_image_artifact_id")
    REFERENCES "generation_pipeline"."image_artifacts"("id"),
  CONSTRAINT "video_attempts_last_image_artifact_fk"
    FOREIGN KEY ("last_image_artifact_id")
    REFERENCES "generation_pipeline"."image_artifacts"("id"),
  CONSTRAINT "video_attempts_scene_index_check" CHECK ("scene_index" >= 0),
  CONSTRAINT "video_attempts_attempt_number_check" CHECK ("attempt_number" > 0),
  CONSTRAINT "video_attempts_status_check" CHECK ("status" IN ('queued', 'submitting', 'provider_pending', 'downloading', 'succeeded', 'failed'))
);
CREATE INDEX "video_attempts_run_status_idx" ON "generation_pipeline"."video_attempts" ("run_id", "status");
CREATE INDEX "video_attempts_request_idx" ON "generation_pipeline"."video_attempts" ("request_id");
CREATE INDEX "video_attempts_plan_scene_idx" ON "generation_pipeline"."video_attempts" ("scene_plan_id", "scene_index");

-- Status lifecycle trigger: queued->submitting->provider_pending->downloading->succeeded
-- Any non-terminal state may transition to failed.
CREATE FUNCTION "generation_pipeline"."enforce_video_attempt_status_transition"()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.status = 'failed' AND OLD.status IN ('succeeded', 'failed') THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'Terminal video attempts are immutable';
  END IF;
  IF NEW.status = 'failed' AND OLD.status NOT IN ('succeeded', 'failed') THEN
    NEW.completed_at := COALESCE(NEW.completed_at, now());
    RETURN NEW;
  END IF;
  IF OLD.status = 'queued' AND NEW.status = 'submitting' THEN
    NEW.submitted_at := COALESCE(NEW.submitted_at, now());
    RETURN NEW;
  END IF;
  IF OLD.status = 'submitting' AND NEW.status = 'provider_pending' THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'provider_pending' AND NEW.status = 'provider_pending' THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'provider_pending' AND NEW.status = 'downloading' THEN
    NEW.download_started_at := COALESCE(NEW.download_started_at, now());
    RETURN NEW;
  END IF;
  IF OLD.status = 'downloading' AND NEW.status = 'succeeded' THEN
    NEW.completed_at := COALESCE(NEW.completed_at, now());
    RETURN NEW;
  END IF;
  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'Invalid video attempt status transition';
END;
$$;

-- Terminal immutability: prevent updates to succeeded/failed attempts
CREATE FUNCTION "generation_pipeline"."reject_terminal_video_attempt_update"()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF OLD.status IN ('succeeded', 'failed') THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'Terminal video attempts are immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "video_attempts_status_transition" BEFORE UPDATE ON "generation_pipeline"."video_attempts"
  FOR EACH ROW EXECUTE FUNCTION "generation_pipeline"."enforce_video_attempt_status_transition"();
CREATE TRIGGER "video_attempts_terminal_immutable" BEFORE UPDATE ON "generation_pipeline"."video_attempts"
  FOR EACH ROW EXECUTE FUNCTION "generation_pipeline"."reject_terminal_video_attempt_update"();

-- ============================================================
-- 3. generation_pipeline.video_artifacts
-- ============================================================
CREATE TABLE "generation_pipeline"."video_artifacts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "attempt_id" uuid NOT NULL UNIQUE REFERENCES "generation_pipeline"."video_attempts"("id") ON DELETE CASCADE,
  "storage_key" text NOT NULL,
  "mime_type" text NOT NULL,
  "byte_size" bigint NOT NULL,
  "duration_ms" integer NOT NULL,
  "width" integer NOT NULL,
  "height" integer NOT NULL,
  "checksum" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "video_artifacts_mime_type_check" CHECK ("mime_type" = 'video/mp4'),
  CONSTRAINT "video_artifacts_byte_size_check" CHECK ("byte_size" > 0),
  CONSTRAINT "video_artifacts_duration_ms_check" CHECK ("duration_ms" > 0),
  CONSTRAINT "video_artifacts_width_check" CHECK ("width" > 0),
  CONSTRAINT "video_artifacts_height_check" CHECK ("height" > 0),
  CONSTRAINT "video_artifacts_checksum_check" CHECK ("checksum" ~* '^[0-9a-f]{64}$')
);
CREATE INDEX "video_artifacts_attempt_idx" ON "generation_pipeline"."video_artifacts" ("attempt_id");

-- Immutable
CREATE FUNCTION "generation_pipeline"."reject_video_artifact_update"()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'Video artifacts are immutable';
END;
$$;
CREATE TRIGGER "video_artifacts_immutable" BEFORE UPDATE ON "generation_pipeline"."video_artifacts"
  FOR EACH ROW EXECUTE FUNCTION "generation_pipeline"."reject_video_artifact_update"();

-- ============================================================
-- 4. jobs.video_generation_job_queue
-- ============================================================
CREATE TABLE "jobs"."video_generation_job_queue" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "attempt_id" uuid NOT NULL UNIQUE REFERENCES "generation_pipeline"."video_attempts"("id") ON DELETE CASCADE,
  "status" text NOT NULL DEFAULT 'queued',
  "available_at" timestamptz NOT NULL DEFAULT now(),
  "locked_at" timestamptz,
  "locked_by" uuid,
  "last_error" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "video_generation_job_queue_status_check" CHECK ("status" IN ('queued', 'processing', 'completed', 'failed'))
);
CREATE INDEX "video_generation_job_queue_claim_idx" ON "jobs"."video_generation_job_queue" ("status", "available_at", "created_at");

-- ============================================================
-- Deferred constraint: succeeded Attempt must have exactly one Artifact at COMMIT
-- ============================================================
CREATE FUNCTION "generation_pipeline"."check_succeeded_video_attempt_has_artifact"()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.status = 'succeeded' THEN
    IF NOT EXISTS (SELECT 1 FROM generation_pipeline.video_artifacts WHERE attempt_id = NEW.id) THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'Succeeded video attempt must have exactly one artifact';
    END IF;
  END IF;
  IF OLD IS NOT NULL AND OLD.status = 'succeeded' AND NEW.status = 'succeeded' THEN
    RETURN NEW;
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER "video_attempts_artifact_required"
  AFTER UPDATE OF status ON "generation_pipeline"."video_attempts"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.status = 'succeeded')
  EXECUTE FUNCTION "generation_pipeline"."check_succeeded_video_attempt_has_artifact"();

-- Artifact may only belong to a succeeded Attempt
CREATE FUNCTION "generation_pipeline"."validate_video_artifact_insert"()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE attempt_status text;
BEGIN
  SELECT status INTO attempt_status FROM generation_pipeline.video_attempts WHERE id = NEW.attempt_id;
  IF attempt_status IS DISTINCT FROM 'succeeded' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'Artifact may only be created for a succeeded attempt';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "video_artifacts_validate_succeeded_attempt" BEFORE INSERT ON "generation_pipeline"."video_artifacts"
  FOR EACH ROW EXECUTE FUNCTION "generation_pipeline"."validate_video_artifact_insert"();

-- ============================================================
-- RLS: follow existing generation_pipeline ownership patterns
-- ============================================================
ALTER TABLE "generation_pipeline"."video_generation_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "generation_pipeline"."video_attempts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "generation_pipeline"."video_artifacts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "jobs"."video_generation_job_queue" ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON
  "generation_pipeline"."video_generation_requests",
  "generation_pipeline"."video_attempts",
  "generation_pipeline"."video_artifacts",
  "jobs"."video_generation_job_queue"
  TO authenticated;

CREATE POLICY "video_generation_requests_select_own" ON "generation_pipeline"."video_generation_requests" FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM generation_pipeline.generation_runs run
    JOIN generation_pipeline.video_projects project ON project.id = run.project_id
    WHERE run.id = video_generation_requests.run_id AND project.owner_id = (SELECT auth.uid())
  ));

CREATE POLICY "video_attempts_select_own" ON "generation_pipeline"."video_attempts" FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM generation_pipeline.generation_runs run
    JOIN generation_pipeline.video_projects project ON project.id = run.project_id
    WHERE run.id = video_attempts.run_id AND project.owner_id = (SELECT auth.uid())
  ));

CREATE POLICY "video_artifacts_select_own" ON "generation_pipeline"."video_artifacts" FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM generation_pipeline.video_attempts attempt
    JOIN generation_pipeline.generation_runs run ON run.id = attempt.run_id
    JOIN generation_pipeline.video_projects project ON project.id = run.project_id
    WHERE attempt.id = video_artifacts.attempt_id AND project.owner_id = (SELECT auth.uid())
  ));

CREATE POLICY "video_generation_job_queue_select_own" ON "jobs"."video_generation_job_queue" FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM generation_pipeline.video_attempts attempt
    JOIN generation_pipeline.generation_runs run ON run.id = attempt.run_id
    JOIN generation_pipeline.video_projects project ON project.id = run.project_id
    WHERE attempt.id = video_generation_job_queue.attempt_id AND project.owner_id = (SELECT auth.uid())
  ));
