/**
 * ConversationSessionManager + continuous-conversation behaviour tests.
 *
 * Phase 6: once a session is Active the user speaks without a wake phrase;
 * inactivity for the configured timeout expires it and the wake phrase is
 * required again.
 */
import { describe, expect, it, vi } from "vitest";
import {
  ConversationSessionManager,
  DEFAULT_SESSION_TIMEOUT_MS,
} from "./sessionManager";

describe("ConversationSessionManager", () => {
  it("is inactive by default", () => {
    const s = new ConversationSessionManager({ timeoutMs: 1000 });
    expect(s.isActive).toBe(false);
  });

  it("defaults to 8 minutes", () => {
    expect(DEFAULT_SESSION_TIMEOUT_MS).toBe(8 * 60_000);
    const s = new ConversationSessionManager();
    expect(s.isActive).toBe(false);
  });

  it("activates on touch()", () => {
    const s = new ConversationSessionManager({ timeoutMs: 1000 });
    s.touch();
    expect(s.isActive).toBe(true);
  });

  it("stays active while touched repeatedly", () => {
    vi.useFakeTimers();
    const s = new ConversationSessionManager({ timeoutMs: 1000 });
    s.touch();
    // Touches before the timeout keep the session alive.
    vi.advanceTimersByTime(900);
    s.touch();
    vi.advanceTimersByTime(900);
    s.touch();
    expect(s.isActive).toBe(true);
    vi.useRealTimers();
  });

  it("expires after the inactivity timeout and fires onExpire", () => {
    vi.useFakeTimers();
    const onExpire = vi.fn();
    const s = new ConversationSessionManager({ timeoutMs: 1000, onExpire });
    s.touch();
    expect(s.isActive).toBe(true);
    vi.advanceTimersByTime(999);
    expect(s.isActive).toBe(true);
    expect(onExpire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(s.isActive).toBe(false);
    expect(onExpire).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("deactivate() ends the session without firing onExpire", () => {
    vi.useFakeTimers();
    const onExpire = vi.fn();
    const s = new ConversationSessionManager({ timeoutMs: 1000, onExpire });
    s.touch();
    s.deactivate();
    expect(s.isActive).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(onExpire).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("expire() is a manual no-op when already inactive", () => {
    const onExpire = vi.fn();
    const s = new ConversationSessionManager({ timeoutMs: 1000, onExpire });
    s.expire();
    expect(onExpire).not.toHaveBeenCalled();
  });

  it("throws if timeoutMs is not positive", () => {
    expect(() => new ConversationSessionManager({ timeoutMs: 0 })).toThrow();
  });
});
