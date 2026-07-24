export interface CompileVideoPromptInput {
  scene: { phase: string; description: string; cameraCommands?: string[] };
  sceneIndex: number;
  productionPlan?: {
    cameraMovement?: string;
    sceneCount?: number;
    sceneDurations?: number[];
    framingChanges?: string;
    slowMotion?: string | boolean;
  } | null;
  settings: {
    durationSecondsPerScene?: number;
    aspectRatio?: string;
    mode?: string;
  };
  compilerVersion: string;
}

function cleanDescription(raw: string): string {
  if (!raw) return "";
  let cleaned = raw
    .replace(/^scene\s*\d+(?:\/\d+)?\s*[:\-]\s*/i, "")
    .replace(/\bframe\s*\d+(?:\/\d+)?\s*[:\-]?\s*/gi, "")
    .replace(/\b(opening|closing|final)\s*frame\s*[:\-]?\s*/gi, "")
    .replace(/\bphase\s*[:\-]\s*\w+\b/gi, "")
    .replace(/text on screen:[^.]+/gi, "")
    .trim();
  if (!cleaned) cleaned = raw.trim();
  return cleaned;
}

export function compileVideoPrompt(input: CompileVideoPromptInput): string {
  const { scene, sceneIndex, productionPlan, settings } = input;
  const visual = cleanDescription(scene.description);
  const phase = scene.phase ?? "";
  const duration = settings.durationSecondsPerScene ?? 0;
  const cameraMovement =
    productionPlan?.cameraMovement ?? "smooth cinematic motion";
  const framingChanges = productionPlan?.framingChanges ?? "";
  const slowMotion = productionPlan?.slowMotion
    ? String(productionPlan.slowMotion)
    : "";

  const parts: string[] = [];

  parts.push(`Scene ${sceneIndex + 1}: ${visual}`);

  if (phase) {
    parts.push(`Objective: ${phase}.`);
  }

  parts.push(
    `The video must show a continuous transition from the first-frame starting state to the last-frame target state.`,
  );
  parts.push(
    `Maintain consistent subject identity throughout. No subject replacement, no sudden character appearance or disappearance.`,
  );

  parts.push(
    `Motion: believable continuous physical movement with natural acceleration and deceleration. Camera movement: ${cameraMovement}.`,
  );

  if (framingChanges) {
    parts.push(`Framing changes: ${framingChanges}.`);
  }

  if (slowMotion) {
    parts.push(`Timing: ${slowMotion}.`);
  }

  if (duration > 0) {
    parts.push(
      `Duration: approximately ${duration} seconds of seamless motion.`,
    );
  }

  parts.push(
    `Environmental continuity: lighting, background, and atmosphere must remain consistent. No sudden environment changes or camera teleportation.`,
  );

  parts.push(
    `The final frame must show the intended closing state with all subjects having reached their target positions and expressions.`,
  );

  parts.push(
    `No written text, captions, subtitles, watermarks, titles, logos, or interface elements anywhere in the video.`,
  );

  return parts.join(" ");
}
