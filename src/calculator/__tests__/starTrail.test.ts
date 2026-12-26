import { describe, it, expect } from "vitest";
import { solveExposure } from "../ladder";
import { roundToCameraSteps } from "../round";
import { computeShutterFloor } from "../shutterFloor";
import { starTrailMaxShutterS } from "../starTrail";
import { CAMERA_SHUTTER_STEPS_S } from "../constants";
import {
  DEFAULT_SHOOTING_STYLE,
  effectiveIsoCeiling,
  LIGHT_CONDITION_EV,
  PRESET_SCENE_EV,
  type AperturePreset,
  type BodyProfile,
  type LensProfile,
  type LightCondition,
  type Support,
} from "../../lib/contract/types";

const STYLE = DEFAULT_SHOOTING_STYLE;

const FULL_FRAME: BodyProfile = {
  label: "Full frame", cropFactor: 1, ibisStops: null, isoBase: 100,
  isoMode: "auto", isoValue: null, isoMax: null,
};

function lensAt(focalMm: number, aper: number): LensProfile {
  return {
    label: `${focalMm}mm f/${aper}`, focalMinMm: focalMm, focalMaxMm: focalMm,
    aperWide: aper, aperTele: aper, stabilised: false, stabStops: null, confidence: "high",
  };
}

function sky(over: {
  focalMm: number;
  aper?: number;
  body?: BodyProfile;
  support?: Support;
  sceneEv?: number;
  measured?: boolean;
}) {
  const body = over.body ?? FULL_FRAME;
  const exact = solveExposure(
    {
      sceneEv: over.sceneEv ?? LIGHT_CONDITION_EV.night_no_street,
      intent: "natural",
      focalMm: over.focalMm,
      body,
      lens: lensAt(over.focalMm, over.aper ?? 2.8),
      motion: "static",
      support: over.support ?? "tripod",
    },
    { style: STYLE, preset: "deep_sky", sceneEvMeasured: over.measured }
  );
  return { exact, rounded: roundToCameraSteps(exact, effectiveIsoCeiling(body)) };
}

describe("starTrailMaxShutterS — min(30s, 500 / (focal × crop)), rounded down", () => {
  it.each([
    [14, 1, 30], // 35.7, held at the 30s camera limit
    [24, 1, 20], // 20.8
    [24, 1.5, 13], // 13.9
    [50, 1, 10], // exactly 10
    [35, 1, 13], // 14.3
    [500, 1, 1],
  ])("%dmm on a %d× crop → %ds", (focalMm, crop, expected) => {
    expect(starTrailMaxShutterS(focalMm, crop)).toBe(expected);
  });

  it("is always a camera step and never past the limit, at every focal length", () => {
    for (let focalMm = 1; focalMm <= 2000; focalMm++) {
      for (const crop of [1, 1.5, 1.6, 2]) {
        const s = starTrailMaxShutterS(focalMm, crop);
        expect(CAMERA_SHUTTER_STEPS_S).toContain(s);
        expect(s).toBeLessThanOrEqual(Math.min(30, 500 / (focalMm * crop)));
      }
    }
  });
});

describe("deep_sky solve", () => {
  it("solves at EV -7, replacing the ambient scene EV", () => {
    expect(PRESET_SCENE_EV.deep_sky).toBe(-7);
    const { exact } = sky({ focalMm: 24 });
    const delivered =
      Math.log2(exact.aperture! ** 2 / exact.shutterS) - Math.log2(exact.iso / 100);
    expect(delivered).toBeCloseTo(-7, 9);
    expect(exact.shortfallStops).toBe(0);
  });

  it.each([
    [14, 1, 30],
    [24, 1, 20],
    [24, 1.5, 13],
    [50, 1, 10],
  ])("%dmm on a %d× crop, tripod → aperture wide open, %ds", (focalMm, cropFactor, seconds) => {
    const { exact, rounded } = sky({ focalMm, body: { ...FULL_FRAME, cropFactor } });
    expect(rounded.aperture).toBe(2.8);
    expect(rounded.shutterS).toBe(seconds);
    expect(exact.floor.setBy).toBe("star_trail");
    expect(exact.floor.explain).toContain("500 rule");
  });

  it("35mm f/2.8 with the 6400 ceiling → shutter at its limit, ISO 6400, shortfall reported", () => {
    const { rounded } = sky({ focalMm: 35 });
    expect(rounded.shutterS).toBe(13);
    expect(rounded.iso).toBe(6400);
    // f/2.8, 13s, ISO 6400 is EV -6.73.
    expect(rounded.shortfallStops).toBeCloseTo(7 + Math.log2(2.8 ** 2 / 13) - Math.log2(64), 9);
    expect(rounded.shortfallStops).toBeGreaterThan(0.05);
  });

  it("shutter goes to its limit before ISO rises: a measured brighter sky keeps base ISO", () => {
    // f/2.8 at EV -1 needs 15.7s at ISO 100, inside the 20s limit.
    const { exact } = sky({ focalMm: 24, sceneEv: -1, measured: true });
    expect(exact.iso).toBe(100);
    expect(exact.shutterS).toBeCloseTo(15.68, 6);
  });

  it("a measured scene EV is kept, not replaced by the preset's", () => {
    const { exact } = sky({ focalMm: 24, sceneEv: 8, measured: true });
    const delivered =
      Math.log2(exact.aperture! ** 2 / exact.shutterS) - Math.log2(exact.iso / 100);
    expect(delivered).toBeCloseTo(8, 9);
  });

  it("handheld keeps the handheld floor, which is stricter than the star limit", () => {
    const { exact } = sky({ focalMm: 24, support: "handheld" });
    expect(exact.floor.setBy).toBe("beginner_floor");
    expect(exact.shutterS).toBeCloseTo(1 / 80, 12);
  });
});

describe("everything else is untouched by the star-trail limit", () => {
  const presets: (AperturePreset | undefined)[] = [
    undefined, "general", "portrait", "landscape", "moon", "sunstar", "macro",
  ];

  it("no other preset ever gets the limit: the floor is computeShutterFloor's own", () => {
    for (const preset of presets)
      for (const light of Object.keys(LIGHT_CONDITION_EV) as LightCondition[])
        for (const support of ["handheld", "tripod"] as Support[])
          for (const focalMm of [24, 200]) {
            const args = {
              sceneEv: LIGHT_CONDITION_EV[light], intent: "natural" as const, focalMm,
              body: FULL_FRAME, lens: lensAt(focalMm, 2.8), motion: "static" as const, support,
            };
            const s = solveExposure(args, { style: STYLE, preset });
            expect(s.floor).toEqual(computeShutterFloor(args, STYLE));
          }
  });

  it("the moon on a tripod still solves f/11, 1/320, ISO 100", () => {
    const lens = lensAt(400, 5.6);
    const s = solveExposure(
      { sceneEv: -2, intent: "natural", focalMm: 400, body: FULL_FRAME, lens, motion: "static", support: "tripod" },
      { style: STYLE, preset: "moon" }
    );
    const r = roundToCameraSteps(s, effectiveIsoCeiling(FULL_FRAME));
    expect([r.aperture, r.iso, s.shortfallStops]).toEqual([11, 100, 0]);
    // 121 / 2^15 = 1/270.8, one camera step faster is 1/320.
    expect(r.shutterS).toBe(1 / 320);
  });

  it("a no-preset night scene on a tripod still uses the 30s limit at any focal length", () => {
    const s = solveExposure(
      { sceneEv: -7, intent: "natural", focalMm: 200, body: FULL_FRAME, lens: lensAt(200, 2.8), motion: "static", support: "tripod" },
      { style: STYLE }
    );
    expect(s.shutterS).toBe(30);
    expect(s.floor.setBy).toBe("tripod");
  });
});
