import { afterEach, describe, expect, it, vi } from "vitest";
import { setupShutdownHandlers } from "../../video-generation/video-worker-entry";

describe("video worker shutdown watchdog", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setup() {
    const runtime = { requestShutdown: vi.fn() };
    const logger = { fatal: vi.fn() };
    const signalHandlers = new Map<string, () => void>();
    const watchdog = {
      unref: vi.fn().mockReturnThis(),
    } as unknown as ReturnType<typeof setTimeout>;
    const setTimeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockReturnValue(watchdog);
    vi.spyOn(globalThis, "clearTimeout");
    vi.spyOn(process, "once").mockImplementation((event, listener) => {
      signalHandlers.set(String(event), listener as () => void);
      return process;
    });

    const clearShutdownWatchdog = setupShutdownHandlers(
      runtime,
      logger,
      190_000,
    );

    return {
      runtime,
      signalHandlers,
      watchdog,
      setTimeoutSpy,
      clearShutdownWatchdog,
    };
  }

  it("does not schedule a watchdog during startup", () => {
    const { setTimeoutSpy, clearShutdownWatchdog } = setup();

    expect(setTimeoutSpy).not.toHaveBeenCalled();
    clearShutdownWatchdog();
  });

  it("schedules one watchdog after the first shutdown signal", () => {
    const { runtime, signalHandlers, setTimeoutSpy, clearShutdownWatchdog } =
      setup();

    signalHandlers.get("SIGTERM")?.();

    expect(runtime.requestShutdown).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 190_000);
    clearShutdownWatchdog();
  });

  it("does not schedule additional watchdogs for repeated signals", () => {
    const { signalHandlers, setTimeoutSpy, clearShutdownWatchdog } = setup();

    signalHandlers.get("SIGINT")?.();
    signalHandlers.get("SIGTERM")?.();
    signalHandlers.get("SIGINT")?.();

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    clearShutdownWatchdog();
  });

  it("clears the watchdog when runtime exits normally", () => {
    const { signalHandlers, watchdog, clearShutdownWatchdog } = setup();

    signalHandlers.get("SIGINT")?.();
    clearShutdownWatchdog();

    expect(clearTimeout).toHaveBeenCalledWith(watchdog);
  });
});
