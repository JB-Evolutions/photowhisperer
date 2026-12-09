import { describe, it, expect } from "vitest";
import { solveExposure } from "../ladder";
import { computeShutterFloor } from "../shutterFloor";
import { DEFAULT_SHOOTING_STYLE, type BodyProfile, type LensProfile } from "../../lib/contract/types";

const FULL_FRAME: BodyProfile = {
  label: "Full frame",
  cropFactor: 1,
  ibisStops: null,
  isoBase: 100,
  isoMode: "auto",
  isoValue: null,
  isoMax: null,
};

const FIFTY_PRIME: LensProfile = {
  label: "50mm f/1.8",
  focalMinMm: 50,
  focalMaxMm: 50,
  aperWide: 1.8,
  aperTele: 1.8,
  stabilised: false,
  stabStops: null,
  confidence: "high",
};

describe("stabilised handheld floor cap", () => {
  it("caps at 1/4 when stabilisation would allow slower, and says the limit was reached", () => {
    // 5 stops at 24mm would be 32/24 ≈ 1.3s uncapped.
    const floor = computeShutterFloor({ focalMm: 24, body: { ...FULL_FRAME, ibisStops: 5 }, lens: FIFTY_PRIME, motion: "static", support: "handheld" });
    expect(floor.floorS).toBe(1 / 4);
    expect(floor.setBy).toBe("stabilised");
    expect(floor.explain).toMatch(/stabilisation limit reached/);
  });

  it("leaves a stabilised floor under the cap untouched", () => {
    const floor = computeShutterFloor({ focalMm: 50, body: { ...FULL_FRAME, ibisStops: 3 }, lens: FIFTY_PRIME, motion: "static", support: "handheld" });
    expect(floor.floorS).toBeCloseTo(8 / 50, 12);
    expect(floor.setBy).toBe("stabilised");
    expect(floor.explain).not.toMatch(/limit/);
  });
});

describe("solveExposure input guard", () => {
  const args = { intent: "natural" as const, focalMm: 50, body: FULL_FRAME, lens: FIFTY_PRIME, motion: "static" as const, support: "tripod" as const };

  it("a non-finite sceneEv throws", () => {
    expect(() => solveExposure({ ...args, sceneEv: Number.NaN }, { style: DEFAULT_SHOOTING_STYLE })).toThrow(RangeError);
    expect(() => solveExposure({ ...args, sceneEv: Number.POSITIVE_INFINITY }, { style: DEFAULT_SHOOTING_STYLE })).toThrow(RangeError);
  });
});
