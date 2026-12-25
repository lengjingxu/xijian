// Offline only. Neither a screenProfile nor a substitute for the original gates.
import { diagnoseNeutralBoards } from "../device/screen-response.mjs";

const width = 154,
  height = 268;
const side = 4,
  pixels = side * side;
const stride = width + 1,
  contrast = 6 * pixels;

// Use sums so the comparison at exactly six code values has no rounding error.
// A 154 × 268 channel sums to less than 2^24. Reset the scratch space on exit.
function integrate(rgb, channel, sums) {
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += rgb[(y * width + x) * 3 + channel];
      const p = y * stride + x + 1;
      sums[p + stride] = sums[p] + row;
    }
  }
}

function block(sums, p) {
  const bottom = p + side * stride;
  return sums[bottom + side] - sums[bottom] - sums[p + side] + sums[p];
}

// Every native pixel participates. Never compare across an intended gray step.
// Small shifts, blur and compression near the grid can also create steps.
function scanCell(a, b, row, column, channel, stats) {
  const left = Math.round((column * width) / 7),
    right = Math.round(((column + 1) * width) / 7);
  const top = Math.round((row * height) / 12),
    bottom = Math.round(((row + 1) * height) / 12);
  let peak = 0,
    repeated = 0,
    reversed = 0,
    change = 0,
    interiorPeak = 0;
  for (const offset of [side, side * stride]) {
    const endX = right - (offset === side ? 2 : 1) * side;
    const endY = bottom - (offset === side ? 1 : 2) * side;
    for (let y = top; y <= endY; y++) {
      for (let x = left; x <= endX; x++) {
        const p = y * stride + x;
        const fit = block(a, p + offset) - block(a, p);
        const held = block(b, p + offset) - block(b, p);
        const amplitude = Math.max(Math.abs(fit), Math.abs(held));
        // Report sensitivity to cell boundaries without excluding any window.
        if (x > left && y > top && x < endX && y < endY)
          interiorPeak = Math.max(interiorPeak, amplitude);
        if (amplitude > peak) {
          peak = amplitude;
          if (peak > stats.maxStep * pixels) {
            stats.maxStep = peak / pixels;
            stats.strongest = {
              row: row + 1,
              column: column + 1,
              channel: "RGB"[channel],
              axis: offset === side ? "x" : "y",
              fitStep: fit / pixels,
              heldStep: held / pixels,
            };
          }
        }
        const joint = Math.min(Math.abs(fit), Math.abs(held));
        if (fit * held > 0) repeated = Math.max(repeated, joint);
        if (fit * held < 0) reversed = Math.max(reversed, joint);
        change = Math.max(change, Math.abs(held - fit));
      }
    }
  }
  // Counts are per cell and channel; directions can coexist at different edges.
  // Six is a diagnostic contrast, never an acceptance threshold.
  if (peak >= contrast) stats.stepChannels++;
  if (peak >= contrast && interiorPeak < contrast) stats.borderOnly++;
  if (repeated >= contrast) stats.sameDirection++;
  if (reversed >= contrast) stats.oppositeDirection++;
  stats.maxStepChange = Math.max(stats.maxStepChange, change / pixels);
}

export function inspectNeutralStructure(pair) {
  // Reuse the exact scope, device, dimensions, time, and unrounded full-point
  // diagnostics. The held board is never used to fit a model.
  const center = diagnoseNeutralBoards(pair);
  const a = new Int32Array(stride * (height + 1)),
    b = new Int32Array(a.length);
  const structure = {
    maxStep: 0,
    strongest: null,
    maxStepChange: 0,
    stepChannels: 0,
    borderOnly: 0,
    sameDirection: 0,
    oppositeDirection: 0,
  };
  try {
    for (let c = 0; c < 3; c++) {
      integrate(pair.first.rgb, c, a);
      integrate(pair.second.rgb, c, b);
      for (let r = 0; r < 12; r++)
        for (let col = 0; col < 7; col++) scanCell(a, b, r, col, c, structure);
    }
    return { diagnosticOnly: true, center, structure };
  } finally {
    a.fill(0);
    b.fill(0);
  }
}
