import { describe, it, expect, vi } from "vitest";

/**
 * TRUTHFUL MEETING STATUS (calendar join contract).
 *
 * Meeting rows only flip to 'ongoing' on first join and 'completed' when the
 * room ends — so a scheduled meeting whose end_time has passed still reads
 * 'scheduled' forever, and the Calendar kept showing a Join button that the
 * join endpoint then rejects with 410 "no longer active" (the "no entrance to
 * enter meeting from the calendar page" report). deriveLiveMeetingStatus is
 * the read-only derivation enrichMeeting applies to every API response; it
 * mirrors the join endpoint's own gates:
 *   cancelled/completed  → stay as stored
 *   past end_time        → 'completed' (join would 410 meeting_ended)
 *   instant OR inside [start,end] window → 'ongoing' (join is allowed)
 *   otherwise            → 'scheduled'
 */
vi.mock("../db", () => ({ query: vi.fn(async () => ({ rows: [] })) }));
vi.mock("../services/activity", () => ({ logActivity: vi.fn() }));
vi.mock("../lib/socket", () => ({ getSocketServer: vi.fn(() => null) }));

import { deriveLiveMeetingStatus } from "../routes/meetings";

const NOW = new Date("2026-12-25T12:00:00.000Z");
const hourBefore = (iso: string) =>
  new Date(new Date(iso).getTime() - 60 * 60 * 1000).toISOString();
const hourAfter = (iso: string) =>
  new Date(new Date(iso).getTime() + 60 * 60 * 1000).toISOString();
const START = "2026-12-25T11:30:00.000Z";
const END = "2026-12-25T12:30:00.000Z";

describe("deriveLiveMeetingStatus", () => {
  it("keeps cancelled and completed as stored (no resurrection)", () => {
    const cancelled = { status: "cancelled", startTime: START, endTime: END };
    const completed = { status: "completed", startTime: START, endTime: END };
    expect(deriveLiveMeetingStatus(cancelled, NOW)).toBe("cancelled");
    expect(deriveLiveMeetingStatus(completed, NOW)).toBe("completed");
  });

  it("a scheduled meeting inside its window reads ongoing (join allowed)", () => {
    const meeting = { status: "scheduled", startTime: START, endTime: END };
    expect(deriveLiveMeetingStatus(meeting, NOW)).toBe("ongoing");
  });

  it("a scheduled meeting whose end time passed reads completed (join would 410)", () => {
    const meeting = { status: "scheduled", startTime: START, endTime: END };
    expect(deriveLiveMeetingStatus(meeting, new Date(hourAfter(END)))).toBe(
      "completed",
    );
  });

  it("a scheduled meeting that has not started yet stays scheduled", () => {
    const meeting = { status: "scheduled", startTime: START, endTime: END };
    expect(deriveLiveMeetingStatus(meeting, new Date(hourBefore(START)))).toBe(
      "scheduled",
    );
  });

  it("instant meetings are live from creation until their end passes", () => {
    const fresh = { status: "scheduled", isInstant: true, startTime: START, endTime: END };
    expect(deriveLiveMeetingStatus(fresh, new Date(hourBefore(START)))).toBe(
      "ongoing",
    );
    const stale = { status: "scheduled", isInstant: true, startTime: START, endTime: END };
    expect(deriveLiveMeetingStatus(stale, new Date(hourAfter(END)))).toBe(
      "completed",
    );
  });

  it("handles snake_case rows (join lookup shape) and missing end_time", () => {
    const snake = { status: "scheduled", start_time: START, end_time: END, is_instant: false };
    expect(deriveLiveMeetingStatus(snake, NOW)).toBe("ongoing");
    const noEnd = { status: "scheduled", startTime: START };
    expect(deriveLiveMeetingStatus(noEnd, NOW)).toBe("ongoing");
    expect(deriveLiveMeetingStatus(null, NOW)).toBe("scheduled");
  });
});
