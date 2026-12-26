import { describe, it, expect } from "vitest";
import { roundToCameraSteps } from "../round";
import { solveExposure } from "../ladder";
import type { AnchoredOpts } from "../anchored";
import {
  CAMERA_APERTURE_STEPS,
  CAMERA_ISO_STEPS,
  CAMERA_SHUTTER_STEPS_S,
} from "../constants";
import {
  DEFAULT_ISO_CEILING,
  DEFAULT_SHOOTING_STYLE,
  effectiveIsoCeiling,
  INTENT_STOPS,
  LIGHT_CONDITION_EV,
  type BodyProfile,
  type BrightnessIntent,
  type ExposureSolution,
  type LensProfile,
  type LightCondition,
  type SubjectMotion,
  type Support,
} from "../../lib/contract/types";

// The opts production solves with for a profile with no stored shooting style
// and no preset (orchestrate.ts solveAndFormat, and the eval's LIVE_SOLVE_OPTS).
const LIVE = { style: DEFAULT_SHOOTING_STYLE };

function solution(overrides: Partial<ExposureSolution>): ExposureSolution {
  return {
    aperture: 2,
    shutterS: 1 / 50,
    iso: 100,
    shortfallStops: 0,
    floor: { floorS: 1 / 50, setBy: "reciprocal", explain: "1/50 from the reciprocal rule at 50mm" },
    ladderTrace: [],
    ...overrides,
  };
}

describe("roundToCameraSteps — aperture rounds to a third stop, narrower", () => {
  it("rounds a mid-zoom value to the next narrower step", () => {
    expect(roundToCameraSteps(solution({ aperture: 4.47 }), Infinity).aperture).toBe(4.5);
    expect(roundToCameraSteps(solution({ aperture: 4.51 }), Infinity).aperture).toBe(5.0);
  });

  it("never picks the wider neighbour, even when it is nearer", () => {
    expect(roundToCameraSteps(solution({ aperture: 1.7 }), Infinity).aperture).toBe(1.8);
  });

  it("leaves a value already on a step unchanged", () => {
    expect(roundToCameraSteps(solution({ aperture: 5.6 }), Infinity).aperture).toBe(5.6);
    expect(roundToCameraSteps(solution({ aperture: 3.5 }), Infinity).aperture).toBe(3.5);
  });

  it("keeps an unknown-lens aperture null", () => {
    expect(roundToCameraSteps(solution({ aperture: null }), Infinity).aperture).toBeNull();
  });
});

describe("roundToCameraSteps — shutter rounds to a standard step, faster", () => {
  it("rounds an off-step value to the next faster step", () => {
    expect(roundToCameraSteps(solution({ shutterS: 1 / 2048 }), Infinity).shutterS).toBe(1 / 2500);
    expect(roundToCameraSteps(solution({ shutterS: 1 / 75 }), Infinity).shutterS).toBe(1 / 80);
  });

  it("leaves a floor already on a step unchanged", () => {
    expect(roundToCameraSteps(solution({ shutterS: 1 / 50 }), Infinity).shutterS).toBe(1 / 50);
    expect(roundToCameraSteps(solution({ shutterS: 1 / 4 }), Infinity).shutterS).toBe(1 / 4);
    expect(roundToCameraSteps(solution({ shutterS: 30 }), Infinity).shutterS).toBe(30);
  });
});

describe("roundToCameraSteps — ISO rounds to a third stop, up", () => {
  it("rounds an off-step value up", () => {
    expect(roundToCameraSteps(solution({ iso: 158 }), Infinity).iso).toBe(160);
    expect(roundToCameraSteps(solution({ iso: 506 }), Infinity).iso).toBe(640);
  });

  it("leaves a value already on a step unchanged", () => {
    expect(roundToCameraSteps(solution({ iso: 100 }), Infinity).iso).toBe(100);
    expect(roundToCameraSteps(solution({ iso: 25600 }), Infinity).iso).toBe(25600);
  });
});

describe("roundToCameraSteps — shortfallStops recomputed after rounding", () => {
  it("reports light lost to narrower aperture and faster shutter", () => {
    const r = roundToCameraSteps(solution({ aperture: 4.47, shutterS: 1 / 2048, iso: 100 }), Infinity);
    expect(r.shortfallStops).toBeCloseTo(Math.log2(2500 / 2048) + 2 * Math.log2(4.5 / 4.47), 9);
  });

  it("shrinks an existing gap by the light ISO rounding gains", () => {
    const r = roundToCameraSteps(solution({ iso: 3000, shortfallStops: 1 }), Infinity);
    expect(r.shortfallStops).toBeCloseTo(1 + Math.log2(3000 / 3200), 9);
  });

  it("never goes negative when rounding gains more light than was missing", () => {
    expect(roundToCameraSteps(solution({ iso: 506, shortfallStops: 0 }), Infinity).shortfallStops).toBe(0);
  });

  it("reports 0 when every value is already on a step", () => {
    expect(roundToCameraSteps(solution({}), Infinity).shortfallStops).toBe(0);
  });
});

describe("roundToCameraSteps — safe direction holds for every solveExposure output", () => {
  const FULL_FRAME: BodyProfile = {
    label: "Full frame", cropFactor: 1, ibisStops: null, isoBase: 100,
    isoMode: "auto", isoValue: null, isoMax: null,
  };
  const bodies: BodyProfile[] = [
    FULL_FRAME,
    { ...FULL_FRAME, cropFactor: 1.5, ibisStops: 5 },
    { ...FULL_FRAME, isoMode: "locked", isoValue: 400 },
  ];
  const lenses: LensProfile[] = [
    { label: "50mm f/1.8", focalMinMm: 50, focalMaxMm: 50, aperWide: 1.8, aperTele: 1.8, stabilised: false, stabStops: null, confidence: "high" },
    { label: "18-55mm f/3.5-5.6", focalMinMm: 18, focalMaxMm: 55, aperWide: 3.5, aperTele: 5.6, stabilised: true, stabStops: 3, confidence: "high" },
    { label: "my lens", focalMinMm: null, focalMaxMm: null, aperWide: null, aperTele: null, stabilised: null, stabStops: null, confidence: "unknown" },
  ];
  const lights = Object.keys(LIGHT_CONDITION_EV) as LightCondition[];
  const intents = Object.keys(INTENT_STOPS) as BrightnessIntent[];
  const motions: SubjectMotion[] = ["static", "slow", "walking", "fast"];
  const supports: Support[] = ["handheld", "tripod"];

  it("aperture never wider, shutter never below the floor, ISO never lower, all on camera steps", () => {
    // The anchored solve only returns a null aperture for a "widest" preset on
    // an unknown lens, so the sweep also runs deep_sky to keep that branch hit.
    // deep_sky runs twice: once at the preset's own EV, once keeping each light's
    // EV as a measured photo does, so bright skies go through it too.
    let count = 0;
    let nullApertures = 0;
    let atStarLimit = 0;
    const sweepOpts: AnchoredOpts[] = [
      LIVE,
      { ...LIVE, preset: "deep_sky" },
      { ...LIVE, preset: "deep_sky", sceneEvMeasured: true },
    ];
    for (const opts of sweepOpts)
    for (const light of lights) for (const intent of intents) for (const motion of motions)
      for (const support of supports) for (const body of bodies) for (const lens of lenses)
        for (const focalMm of [18, 35, 55]) {
          const exact = solveExposure({ sceneEv: LIGHT_CONDITION_EV[light], intent, motion, support, body, lens, focalMm }, opts);
          const r = roundToCameraSteps(exact, Infinity);

          if (exact.aperture == null) {
            nullApertures++;
            expect(r.aperture).toBeNull();
          } else {
            expect(r.aperture!).toBeGreaterThanOrEqual(exact.aperture);
            expect(CAMERA_APERTURE_STEPS).toContain(r.aperture);
          }
          expect(r.shutterS).toBeLessThanOrEqual(exact.floor.floorS * (1 + 1e-9));
          expect(r.shutterS).toBeLessThanOrEqual(exact.shutterS * (1 + 1e-9));
          expect(CAMERA_SHUTTER_STEPS_S).toContain(r.shutterS);
          if (opts.preset === "deep_sky") {
            // The 500 rule restated from the brief, not read from the solver.
            const maxShutter = Math.min(30, 500 / (focalMm * (body.cropFactor ?? 1)));
            expect(exact.shutterS).toBeLessThanOrEqual(maxShutter);
            expect(r.shutterS).toBeLessThanOrEqual(maxShutter);
            if (exact.floor.setBy === "star_trail" && r.shutterS === exact.floor.floorS) atStarLimit++;
          }
          // Same 1e-9 relative tolerance round.ts uses to treat a value as already
          // on a step: the anchored solve returns float ISO (4000.000000000001),
          // which rounds to the 4000 step rather than up to 5000.
          expect(r.iso).toBeGreaterThanOrEqual(exact.iso * (1 - 1e-9));
          expect(CAMERA_ISO_STEPS).toContain(r.iso);
          expect(r.shortfallStops).toBeGreaterThanOrEqual(0);
          count++;
        }
    expect(count).toBeGreaterThan(0);
    expect(nullApertures).toBeGreaterThan(0);
    // The limit has to bind somewhere, or the check above proves nothing.
    expect(atStarLimit).toBeGreaterThan(0);
  });
});

describe("roundToCameraSteps — isoCeiling clamps rounded ISO", () => {
  const FULL_FRAME: BodyProfile = {
    label: "Full frame", cropFactor: 1, ibisStops: null, isoBase: 100,
    isoMode: "auto", isoValue: null, isoMax: null,
  };
  const FIFTY_PRIME: LensProfile = {
    label: "50mm f/1.8", focalMinMm: 50, focalMaxMm: 50, aperWide: 1.8, aperTele: 1.8,
    stabilised: false, stabStops: null, confidence: "high",
  };

  it("capped at 3000 → ISO stays 3000 instead of rounding to 3200, and shortfall grows", () => {
    const capped: BodyProfile = { ...FULL_FRAME, isoMode: "capped", isoMax: 3000 };
    // Fast motion puts the floor at 1/250, so this scene wants ~ISO 5066 and
    // the exact solve pins ISO to the 3000 cap.
    const exact = solveExposure({ sceneEv: LIGHT_CONDITION_EV.night_no_street, intent: "natural", motion: "fast", support: "handheld", focalMm: 50, body: capped, lens: FIFTY_PRIME }, LIVE);
    expect(exact.iso).toBe(3000);

    const unclamped = roundToCameraSteps(exact, Infinity);
    const clamped = roundToCameraSteps(exact, capped.isoMax!);
    expect(unclamped.iso).toBe(3200);
    expect(clamped.iso).toBe(3000);
    // The clamp gives back the third stop that rounding up to 3200 gained.
    expect(clamped.shortfallStops).toBeCloseTo(unclamped.shortfallStops + Math.log2(3200 / 3000), 9);
    expect(clamped.shortfallStops).toBeGreaterThan(unclamped.shortfallStops);
  });

  it("locked ISO never moves, on-step or off-step", () => {
    for (const isoValue of [100, 400, 3000]) {
      const locked: BodyProfile = { ...FULL_FRAME, isoMode: "locked", isoValue };
      for (const light of Object.keys(LIGHT_CONDITION_EV) as LightCondition[]) {
        const exact = solveExposure({ sceneEv: LIGHT_CONDITION_EV[light], intent: "natural", motion: "static", support: "handheld", focalMm: 50, body: locked, lens: FIFTY_PRIME }, LIVE);
        expect(roundToCameraSteps(exact, locked.isoValue!).iso).toBe(isoValue);
      }
    }
  });
});

describe("effectiveIsoCeiling — what the body states beats the default", () => {
  const FULL_FRAME: BodyProfile = {
    label: "Full frame", cropFactor: 1, ibisStops: null, isoBase: 100,
    isoMode: "auto", isoValue: null, isoMax: null,
  };
  const FIFTY_PRIME: LensProfile = {
    label: "50mm f/1.8", focalMinMm: 50, focalMaxMm: 50, aperWide: 1.8, aperTele: 1.8,
    stabilised: false, stabStops: null, confidence: "high",
  };

  it("an auto body with nothing stated gets the default ceiling", () => {
    expect(DEFAULT_ISO_CEILING).toBe(6400);
    expect(effectiveIsoCeiling(FULL_FRAME)).toBe(DEFAULT_ISO_CEILING);
  });

  it("a capped body uses its own isoMax, above or below the default", () => {
    expect(effectiveIsoCeiling({ ...FULL_FRAME, isoMode: "capped", isoMax: 3000 })).toBe(3000);
    expect(effectiveIsoCeiling({ ...FULL_FRAME, isoMode: "capped", isoMax: 12800 })).toBe(12800);
  });

  it("a locked body is pinned to its one ISO, falling back to isoBase", () => {
    expect(effectiveIsoCeiling({ ...FULL_FRAME, isoMode: "locked", isoValue: 400 })).toBe(400);
    expect(effectiveIsoCeiling({ ...FULL_FRAME, isoMode: "locked", isoValue: null })).toBe(100);
  });

  it("a lower isoMax carried on an auto profile still wins", () => {
    expect(effectiveIsoCeiling({ ...FULL_FRAME, isoMax: 3200 })).toBe(3200);
  });

  it("an auto body never exceeds the default ceiling, in any light", () => {
    for (const light of Object.keys(LIGHT_CONDITION_EV) as LightCondition[]) {
      for (const motion of ["static", "fast"] as SubjectMotion[]) {
        const exact = solveExposure({ sceneEv: LIGHT_CONDITION_EV[light], intent: "moody", motion, support: "handheld", focalMm: 50, body: FULL_FRAME, lens: FIFTY_PRIME }, LIVE);
        const r = roundToCameraSteps(exact, effectiveIsoCeiling(FULL_FRAME));
        expect(r.iso).toBeLessThanOrEqual(DEFAULT_ISO_CEILING);
      }
    }
  });

  it("night_moonlit on an auto body pins ISO to 6400 and reports what the ceiling cost", () => {
    const exact = solveExposure({ sceneEv: LIGHT_CONDITION_EV.night_moonlit, intent: "natural", motion: "static", support: "handheld", focalMm: 50, body: FULL_FRAME, lens: FIFTY_PRIME }, LIVE);
    const r = roundToCameraSteps(exact, effectiveIsoCeiling(FULL_FRAME));

    // The solve stops at the same ceiling the rounder clamps to, so the whole
    // shortfall is already counted before rounding and the clamp is a no-op.
    expect(exact.iso).toBe(DEFAULT_ISO_CEILING);
    expect(exact.shortfallStops).toBeGreaterThan(0);
    expect(r.iso).toBe(DEFAULT_ISO_CEILING);
    expect(r.shortfallStops).toBeCloseTo(exact.shortfallStops, 9);
    // Clamped AT 6400, not merely landed there: the same scene on a body
    // capped higher rides past 6400, so the ceiling set it, not the light.
    const uncapped = solveExposure({ sceneEv: LIGHT_CONDITION_EV.night_moonlit, intent: "natural", motion: "static", support: "handheld", focalMm: 50, body: { ...FULL_FRAME, isoMode: "capped", isoMax: 12800 }, lens: FIFTY_PRIME }, LIVE);
    expect(uncapped.iso).toBeGreaterThan(DEFAULT_ISO_CEILING);
    expect(exact.ladderTrace.some((l) => l.includes("25600"))).toBe(false);
  });

  it("a body declaring isoMax 12800 reaches 12800", () => {
    const big: BodyProfile = { ...FULL_FRAME, isoMode: "capped", isoMax: 12800 };
    const exact = solveExposure({ sceneEv: LIGHT_CONDITION_EV.night_moonlit, intent: "natural", motion: "static", support: "handheld", focalMm: 50, body: big, lens: FIFTY_PRIME }, LIVE);
    expect(roundToCameraSteps(exact, effectiveIsoCeiling(big)).iso).toBe(12800);
  });

  it("a capped body at 3000 still returns 3000", () => {
    const capped: BodyProfile = { ...FULL_FRAME, isoMode: "capped", isoMax: 3000 };
    const exact = solveExposure({ sceneEv: LIGHT_CONDITION_EV.night_no_street, intent: "natural", motion: "fast", support: "handheld", focalMm: 50, body: capped, lens: FIFTY_PRIME }, LIVE);
    expect(roundToCameraSteps(exact, effectiveIsoCeiling(capped)).iso).toBe(3000);
  });
});

describe("subject-brightness conditions anchor on the subject, not the ambient dark", () => {
  const FULL_FRAME: BodyProfile = {
    label: "Full frame", cropFactor: 1, ibisStops: null, isoBase: 100,
    isoMode: "auto", isoValue: null, isoMax: null,
  };
  const TELE: LensProfile = {
    label: "100-400mm f/5.6", focalMinMm: 100, focalMaxMm: 400, aperWide: 5.6, aperTele: 5.6,
    stabilised: false, stabStops: null, confidence: "high",
  };

  it("moon_subject is EV 15, seventeen stops above the moonlit ground it used to borrow", () => {
    expect(LIGHT_CONDITION_EV.moon_subject).toBe(15);
    expect(LIGHT_CONDITION_EV.night_moonlit).toBe(-2);
    expect(LIGHT_CONDITION_EV.moon_subject - LIGHT_CONDITION_EV.night_moonlit).toBe(17);
  });

  it("a bright EV 15 scene on a long lens with no preset rounds to a fast daylight-class exposure", () => {
    // A rounding case, not the production moon solve. EV 15 is borrowed from
    // moon_subject only as a bright-scene value. A real moon subject always
    // solves with the "moon" preset (f/11; see presetFor in orchestrate.ts),
    // a path this test does not take: LIVE carries no preset.
    const exact = solveExposure({ sceneEv: LIGHT_CONDITION_EV.moon_subject, intent: "natural", motion: "static", support: "handheld", focalMm: 400, body: FULL_FRAME, lens: TELE }, LIVE);
    const r = roundToCameraSteps(exact, effectiveIsoCeiling(FULL_FRAME));

    expect(r.iso).toBe(100);
    expect(r.aperture).toBe(5.6);
    // 1/1250. With no preset the f/4 default anchor is out of reach at 400mm,
    // so the solve starts from the lens's widest f/5.6 and the shutter takes
    // up the rest of the light.
    expect(r.shutterS).toBeLessThanOrEqual(1 / 125);
    expect(exact.shortfallStops).toBe(0);
  });

  it("the same frame read as ambient moonlight is pinned at the ISO ceiling and badly short", () => {
    const ambient = solveExposure({ sceneEv: LIGHT_CONDITION_EV.night_moonlit, intent: "natural", motion: "static", support: "handheld", focalMm: 400, body: FULL_FRAME, lens: TELE }, LIVE);
    const r = roundToCameraSteps(ambient, effectiveIsoCeiling(FULL_FRAME));

    expect(r.iso).toBe(DEFAULT_ISO_CEILING);
    expect(r.shortfallStops).toBeGreaterThan(5);
  });

  it("fireworks, stage_lit and neon_signage all sit in reachable light", () => {
    for (const light of ["fireworks", "stage_lit", "neon_signage"] as LightCondition[]) {
      const exact = solveExposure({ sceneEv: LIGHT_CONDITION_EV[light], intent: "natural", motion: "static", support: "handheld", focalMm: 400, body: FULL_FRAME, lens: TELE }, LIVE);
      expect(roundToCameraSteps(exact, effectiveIsoCeiling(FULL_FRAME)).shortfallStops).toBe(0);
    }
  });
});
