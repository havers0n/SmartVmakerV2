import { describe, expect, it } from "vitest";
import { compileVideoPrompt } from "@scrimspec/hwar-core";

const baseInput = {
  scene: {
    phase: "HOOK",
    description: "A dramatic entrance through a dark doorway",
    cameraCommands: ["slow push-in", "dutch angle"],
  },
  sceneIndex: 0,
  productionPlan: {
    sceneCount: 2,
    sceneDurations: [5, 10],
    cameraMovement: "smooth cinematic motion",
    framingChanges: "gradual push-in",
    cuts: false,
    slowMotion: true,
  },
  settings: {
    durationSecondsPerScene: 5,
    aspectRatio: "16:9",
    mode: "start_end_image_to_video",
  },
  compilerVersion: "video-prompt-compiler:v1",
};

describe("compileVideoPrompt", () => {
  it("produces deterministic output", () => {
    const result1 = compileVideoPrompt(baseInput);
    const result2 = compileVideoPrompt(baseInput);
    expect(result1).toBe(result2);
  });

  it("includes scene description", () => {
    const result = compileVideoPrompt(baseInput);
    expect(result).toContain("dramatic entrance through a dark doorway");
  });

  it("includes scene index", () => {
    const result = compileVideoPrompt(baseInput);
    expect(result).toContain("Scene 1:");
  });

  it("includes motion continuity instructions", () => {
    const result = compileVideoPrompt(baseInput);
    expect(result).toContain("continuous transition");
    expect(result).toContain("believable continuous physical movement");
  });

  it("includes camera movement", () => {
    const result = compileVideoPrompt(baseInput);
    expect(result).toContain("smooth cinematic motion");
  });

  it("includes framing changes", () => {
    const result = compileVideoPrompt(baseInput);
    expect(result).toContain("gradual push-in");
  });

  it("includes timing constraint when slow motion", () => {
    const result = compileVideoPrompt(baseInput);
    expect(result).toContain("Timing:");
  });

  it("includes duration", () => {
    const result = compileVideoPrompt(baseInput);
    expect(result).toContain("5 seconds");
  });

  it("includes anti-text and anti-watermark constraints", () => {
    const result = compileVideoPrompt(baseInput);
    expect(result).toContain("No written text");
    expect(result).toContain("captions");
  });

  it("includes environmental continuity", () => {
    const result = compileVideoPrompt(baseInput);
    expect(result).toContain("Environmental continuity");
    expect(result).toContain(
      "No sudden environment changes or camera teleportation",
    );
  });

  it("produces different output for different scene", () => {
    const result1 = compileVideoPrompt(baseInput);
    const result2 = compileVideoPrompt({
      ...baseInput,
      scene: {
        ...baseInput.scene,
        description: "A peaceful sunset over mountains",
      },
    });
    expect(result1).not.toBe(result2);
    expect(result2).toContain("peaceful sunset");
  });

  it("cleans scene prefix markers", () => {
    const result = compileVideoPrompt({
      ...baseInput,
      scene: {
        ...baseInput.scene,
        description: "Scene 1/3: The hero arrives",
      },
    });
    expect(result).toContain("hero arrives");
    expect(result).not.toContain("Scene 1/3:");
  });

  it("includes subject identity continuity requirement", () => {
    const result = compileVideoPrompt(baseInput);
    expect(result).toContain("No subject replacement");
  });

  it("includes final frame arrival requirement", () => {
    const result = compileVideoPrompt(baseInput);
    expect(result).toContain("intended closing state");
  });
});
