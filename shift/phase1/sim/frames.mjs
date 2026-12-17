import { createHash } from "node:crypto";
export const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function camera({ seed, start, changes, tables, disturb, slots }) {
  let boot = 1,
    frameSeq = 0,
    cursor = 0,
    noise = seed;
  const levels = Array(tables).fill(0);
  const jitter = () => {
    noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
    return (noise % 3) - 1;
  };
  return function sample(now, restart) {
    if (restart) {
      boot++;
      frameSeq = 0;
    }
    if ((now - start) % 1000 !== 0) return [];
    frameSeq++;
    while (changes[cursor]?.[0] <= now) {
      const [, table, level] = changes[cursor++];
      levels[table - 1] = level;
    }
    return levels.map((level, index) => {
      const tableKey = "T" + (index + 1);
      const grid = Array.from(
        { length: 64 },
        (_, cell) => 96 + jitter() + (cell % 4 === 0 ? level * 40 : 0),
      );
      const cropDigest = digest(grid);
      const observationId = digest([seed, now, tableKey, cropDigest]).slice(
        0,
        24,
      );
      const frame = {
        tableKey,
        device: "D1",
        boot: "b" + boot,
        frameSeq,
        capturedAt: now,
        regionRev: 1,
        cropDigest,
        observationId,
        grid,
        quality: "ok",
      };
      slots?.set(observationId, level);
      disturb?.(frame, now - start, index + 1);
      return frame;
    });
  };
}
