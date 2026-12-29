// The gate's log as data: every line of its stderr must be one JSON object (HTTP-23).
import { expect } from "bun:test";

export type Line = { time: string; level: string; message: string; [field: string]: unknown };
export const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function parseLog(text: string): Line[] {
  return text.split("\n").slice(0, -1).map(raw => {
    const line = JSON.parse(raw) as Line;
    expect(line.time).toMatch(TIME);
    expect(["info", "warn", "error"]).toContain(line.level);
    expect(typeof line.message).toBe("string");
    return line;
  });
}

// A line without its time, for exact comparison.
export const bare = ({ time, ...rest }: Line) => rest;
