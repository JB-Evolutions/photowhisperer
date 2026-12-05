import { describe, it, expect } from "vitest";
import { solveExposure } from "../ladder";
import { computeShutterFloor } from "../shutterFloor";
import { resolveIsoCeiling } from "../anchored";
import { roundToCameraSteps } from "../round";
import { UNKNOWN_LENS_NOTIONAL_APERTURE } from "../constants";
import {
  APERTURE_NARROWEST_F,
  DEFAULT_SHOOTING_STYLE,
  effectiveIsoCeiling,
  ISO_CEILING_DEFAULT,
  LIGHT_CONDITION_EV,
  PRESET_SCENE_EV,
  SHUTTER_FASTEST_S,
  type AperturePreset,
  type BodyProfile,
  type ExposureSolution,
  type LensProfile,
  type LightCondition,
  type ShootingStyle,
  type SubjectMotion,
  type Support,
} from "../../lib/contract/types";

const STYLE = DEFAULT_SHOOTING_STYLE;
const EPS = 1e-6;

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

const WIDE_ZOOM: LensProfile = {
  label: "24-70mm f/2.8",
  focalMinMm: 24,
  focalMaxMm: 70,
  aperWide: 2.8,
  aperTele: 2.8,
  stabilised: false,
  stabStops: null,
  confidence: "high",
};

const TELE_ZOOM: LensProfile = {
  label: "100-400mm f/4.5-5.6",
  focalMinMm: 100,
  focalMaxMm: 400,
  aperWide: 4.5,
  aperTele: 5.6,
  stabilised: false,
  stabStops: null,
  confidence: "high",
};

const UNKNOWN_LENS: LensProfile = {
  label: "my lens",
  focalMinMm: null,
  focalMaxMm: null,
  aperWide: null,
  aperTele: null,
  stabilised: null,
  stabStops: null,
  confidence: "unknown",
};

function solve(
  over: {
    light?: LightCondition;
    sceneEv?: number;
    focalMm?: number;
    body?: BodyProfile;
    lens?: LensProfile;
    motion?: SubjectMotion;
    support?: Support;
  },
  style: ShootingStyle = STYLE,
  preset?: AperturePreset
): ExposureSolution {
  return solveExposure(
    {
      sceneEv: over.sceneEv ?? LIGHT_CONDITION_EV[over.light ?? "overcast"],
      intent: "natural",
      focalMm: over.focalMm ?? 50,
      body: over.body ?? FULL_FRAME,
      lens: over.lens ?? FIFTY_PRIME,
      motion: over.motion ?? "static",
      support: over.support ?? "handheld",
    },
    { style, preset }
  );
}

// EV100 the returned triple actually delivers: log2(N²/t) − log2(ISO/100).
function deliveredEv(s: ExposureSolution, notionalAperture = 4): number {
  const n = s.aperture ?? notionalAperture;
  return Math.log2((n * n) / s.shutterS) - Math.log2(s.iso / 100);
}

describe("computeShutterFloor with a style", () => {
  const ibisBody: BodyProfile = { ...FULL_FRAME, ibisStops: 3 };
  const floorArgs = {
    focalMm: 24,
    body: ibisBody,
    lens: WIDE_ZOOM,
    motion: "static" as SubjectMotion,
    support: "handheld" as Support,
  };

  it("24mm handheld, 3 stops IBIS, static → 1/80 beginner floor", () => {
    const f = computeShutterFloor(floorArgs, STYLE);
    expect(f.floorS).toBeCloseTo(1 / 80, 12);
    expect(f.setBy).toBe("beginner_floor");
    expect(f.explain.length).toBeGreaterThan(0);
  });

  it("same inputs without style → the Wave 1 stabilised floor (snapshot value)", () => {
    const f = computeShutterFloor(floorArgs);
    // 1/24 × 2³ = 1/3, capped at the 1/4 stabilised handheld limit.
    expect(f).toEqual({
      floorS: 1 / 4,
      setBy: "stabilised",
      explain: "1/4 handheld at 24mm; stabilisation limit reached, slower won't hold steady",
    });
  });

  it("200mm handheld, no IS, static → 1/200 reciprocal", () => {
    const f = computeShutterFloor({ ...floorArgs, focalMm: 200, body: FULL_FRAME, lens: TELE_ZOOM }, STYLE);
    expect(f.floorS).toBeCloseTo(1 / 200, 12);
    expect(f.setBy).toBe("reciprocal");
  });

  it("24mm tripod, static → neither reciprocal nor beginner floor binds", () => {
    const f = computeShutterFloor({ ...floorArgs, support: "tripod" }, STYLE);
    expect(f.setBy).toBe("tripod");
    expect(f.floorS).toBeGreaterThan(1 / 24);
    expect(f).toEqual(computeShutterFloor({ ...floorArgs, support: "tripod" }));
  });

  it("24mm handheld, fast subject → 1/250 subject motion", () => {
    const f = computeShutterFloor({ ...floorArgs, motion: "fast" }, STYLE);
    expect(f.floorS).toBeCloseTo(1 / 250, 12);
    expect(f.setBy).toBe("subject_motion");
  });
});

describe("solveExposure anchored path", () => {
  it("overcast, default style → f/4, ISO 100, both anchors held, no escalations", () => {
    const s = solve({ light: "overcast" });
    expect(s.aperture).toBe(4);
    expect(s.iso).toBe(100);
    expect(s.anchorsHeld).toEqual({ aperture: true, iso: true });
    expect(s.escalations).toEqual([]);
    expect(s.shortfallStops).toBe(0);
  });

  it("night_no_street, 50mm f/1.8 handheld → wide open, ISO past 800, two escalations", () => {
    const s = solve({ light: "night_no_street" });
    expect(s.aperture).toBeCloseTo(1.8, 9);
    expect(s.iso).toBeGreaterThan(800);
    expect(s.escalations).toHaveLength(2);
    expect(s.anchorsHeld).toEqual({ aperture: false, iso: false });
    expect(s.shutterS).toBeLessThanOrEqual(s.floor.floorS);
    // Order: aperture rungs before ISO rungs.
    const firstIso = s.ladderTrace.findIndex((l) => l.startsWith("ISO"));
    const lastAperture = s.ladderTrace.map((l) => l.startsWith("Aperture")).lastIndexOf(true);
    expect(lastAperture).toBeLessThan(firstIso);
  });

  it("night_no_street, ISO locked at 100 → shortfall and shutter never slower than the floor", () => {
    const s = solve({
      light: "night_no_street",
      body: { ...FULL_FRAME, isoMode: "locked", isoValue: 100 },
    });
    expect(s.shortfallStops).toBeGreaterThan(0);
    expect(s.shutterS).toBeLessThanOrEqual(s.floor.floorS);
    expect(s.iso).toBe(100);
    expect(s.ladderTrace.some((l) => l.startsWith("ISO"))).toBe(false);
  });

  const brightStyle: ShootingStyle = { ...STYLE, aperturePreferred: 2, isoPreferred: 400 };

  it("snow_sand, preferred f/2 ISO 400 → ISO falls to base, aperture stops down", () => {
    const s = solve({ light: "snow_sand" }, brightStyle);
    expect(s.iso).toBe(FULL_FRAME.isoBase);
    expect(s.aperture!).toBeGreaterThan(2);
    expect(s.shutterS).toBeGreaterThanOrEqual(SHUTTER_FASTEST_S);
    expect(s.anchorsHeld).toEqual({ aperture: false, iso: false });
    expect(deliveredEv(s)).toBeCloseTo(LIGHT_CONDITION_EV.snow_sand, 6);
  });

  it("snow_sand, same style, ISO locked at 400 → aperture alone absorbs it", () => {
    const s = solve({ light: "snow_sand", body: { ...FULL_FRAME, isoMode: "locked", isoValue: 400 } }, brightStyle);
    expect(s.iso).toBe(400);
    expect(s.anchorsHeld!.iso).toBe(true);
    expect(s.aperture!).toBeGreaterThan(2);
    expect(s.shutterS).toBeGreaterThanOrEqual(SHUTTER_FASTEST_S);
    expect(deliveredEv(s)).toBeCloseTo(LIGHT_CONDITION_EV.snow_sand, 6);
  });

  it("golden_hour, landscape preset, 24mm handheld → f/8 holds, ISO rises", () => {
    const s = solve({ light: "golden_hour", focalMm: 24, lens: WIDE_ZOOM }, STYLE, "landscape");
    expect(s.aperture).toBe(8);
    expect(s.iso).toBeGreaterThan(100);
    expect(s.anchorsHeld).toEqual({ aperture: true, iso: false });
    expect(s.escalations).toEqual([]);
  });

  it("moon preset, 300mm on 1.5 crop handheld, scene EV −2 → f/11 at the moon's own EV, ISO before aperture", () => {
    const s = solve(
      { sceneEv: -2, focalMm: 300, lens: TELE_ZOOM, body: { ...FULL_FRAME, cropFactor: 1.5 } },
      STYLE,
      "moon"
    );
    expect(s.aperture).toBe(11);
    expect(s.anchorsHeld).toEqual({ aperture: true, iso: false });
    expect(PRESET_SCENE_EV.moon).toBe(LIGHT_CONDITION_EV.moon_subject);
    expect(deliveredEv(s)).toBeCloseTo(LIGHT_CONDITION_EV.moon_subject, 6);
    expect(s.shortfallStops).toBe(0);
    expect(s.shutterS).toBeLessThanOrEqual(s.floor.floorS * (1 + EPS));
  });

  it("moon preset with ISO capped low → ISO rung runs first, then aperture escalates", () => {
    const s = solve(
      { sceneEv: -2, focalMm: 300, lens: TELE_ZOOM, body: { ...FULL_FRAME, cropFactor: 2, isoMode: "capped", isoMax: 200 } },
      STYLE,
      "moon"
    );
    const isoAt = s.ladderTrace.findIndex((l) => l.startsWith("ISO"));
    const apAt = s.ladderTrace.findIndex((l) => l.startsWith("Aperture"));
    expect(isoAt).toBeGreaterThanOrEqual(0);
    expect(apAt).toBeGreaterThan(isoAt);
    expect(s.aperture!).toBeLessThan(11);
    expect(s.escalations).toHaveLength(1);
  });

  it("50mm f/1.8: moon → f/11, deep_sky → f/1.8, more than 3 stops apart", () => {
    const moon = solve({ sceneEv: -2, support: "tripod" }, STYLE, "moon");
    const sky = solve({ sceneEv: -2, support: "tripod" }, STYLE, "deep_sky");
    expect(moon.aperture).toBe(11);
    expect(sky.aperture).toBeCloseTo(1.8, 9);
    expect(2 * Math.log2(moon.aperture! / sky.aperture!)).toBeGreaterThan(3);
  });

  it("isoBase 200 with default style → ISO never below 200", () => {
    const body = { ...FULL_FRAME, isoBase: 200 };
    for (const light of Object.keys(LIGHT_CONDITION_EV) as LightCondition[]) {
      expect(solve({ light, body }).iso).toBeGreaterThanOrEqual(200 * (1 - EPS));
    }
  });

  describe("unknown lens — aperture is a number, null means only widest", () => {
    const NOTIONAL = UNKNOWN_LENS_NOTIONAL_APERTURE;
    const unknown = (
      over: Parameters<typeof solve>[0],
      style: ShootingStyle = STYLE,
      preset?: AperturePreset
    ) => solve({ ...over, lens: UNKNOWN_LENS }, style, preset);

    it("moon preset → f/11 as a number, not flagged", () => {
      const s = unknown({ sceneEv: -2, focalMm: 300 }, STYLE, "moon");
      expect(s.aperture).toBe(11);
      expect("apertureUnverified" in s).toBe(false);
    });

    it("default style, overcast → f/4, flagged unverified", () => {
      const s = unknown({ light: "overcast" });
      expect(s.aperture).toBe(4);
      expect(s.apertureUnverified).toBe(true);
    });

    it("portrait preset → clamped to the notional limit, flagged, trace notes the clamp", () => {
      const s = unknown({ light: "overcast" }, STYLE, "portrait");
      expect(s.aperture).toBe(NOTIONAL);
      expect(s.apertureUnverified).toBe(true);
      expect(s.ladderTrace.some((l) => l.startsWith("Aperture") && l.includes("clamped"))).toBe(true);
    });

    it("deep_sky preset → null, the one 'widest your lens allows' case", () => {
      const s = unknown({ light: "night_no_street", support: "tripod" }, STYLE, "deep_sky");
      expect(s.aperture).toBeNull();
      expect("apertureUnverified" in s).toBe(false);
      expect(s.ladderTrace.some((l) => l.startsWith("Aperture"))).toBe(false);
    });

    // At the notional f/4 snow_sand is 1 stop over at ISO 400, which dropping
    // ISO to 100 absorbs on its own — the aperture rung never runs. ISO is
    // locked at 400 so the stop-down rung has to.
    it("snow_sand, ISO 400 → stops down as a number, no ND text short of f/22", () => {
      const s = unknown(
        { light: "snow_sand", body: { ...FULL_FRAME, isoMode: "locked", isoValue: 400 } },
        { ...STYLE, isoPreferred: 400 }
      );
      expect(typeof s.aperture).toBe("number");
      expect(s.aperture!).toBeGreaterThan(NOTIONAL);
      expect(s.aperture!).toBeLessThan(APERTURE_NARROWEST_F);
      expect(s.escalations!.some((e) => e.includes("ND"))).toBe(false);
      expect(deliveredEv(s)).toBeCloseTo(LIGHT_CONDITION_EV.snow_sand, 6);
    });

    it("too bright even at f/22 → ND escalation for the remainder only", () => {
      const s = unknown({ sceneEv: 22 });
      expect(s.aperture).toBe(APERTURE_NARROWEST_F);
      const nd = s.escalations!.filter((e) => e.includes("ND"));
      expect(nd).toHaveLength(1);
      expect(s.shutterS).toBe(SHUTTER_FASTEST_S);
    });

    it("night_no_street → aperture holds at the notional limit, ISO rises, open-wider hint", () => {
      const s = unknown({ light: "night_no_street" });
      expect(s.aperture).toBe(NOTIONAL);
      expect(s.iso).toBeGreaterThan(100);
      expect(
        s.escalations!.some((e) => e.includes(`wider than ${"f/" + NOTIONAL}`) && e.includes("lower ISO"))
      ).toBe(true);
    });

    it("no open-wider hint when the light was enough", () => {
      const s = unknown({ light: "overcast" });
      expect(s.escalations).toEqual([]);
    });
  });

  it("never returns a shutter slower than the floor, nor faster than 1/8000", () => {
    const bodies: BodyProfile[] = [
      FULL_FRAME,
      { ...FULL_FRAME, isoMode: "locked", isoValue: 100 },
      { ...FULL_FRAME, isoMode: "capped", isoMax: 1600 },
    ];
    const presets: (AperturePreset | undefined)[] = [undefined, "general", "portrait", "landscape", "moon", "deep_sky", "sunstar", "macro"];
    for (const light of Object.keys(LIGHT_CONDITION_EV) as LightCondition[]) {
      for (const body of bodies) {
        for (const lens of [FIFTY_PRIME, WIDE_ZOOM, UNKNOWN_LENS]) {
          for (const preset of presets) {
            const s = solve({ light, body, lens, focalMm: 35 }, STYLE, preset);
            expect(s.shutterS).toBeLessThanOrEqual(s.floor.floorS * (1 + EPS));
            expect(s.shutterS).toBeGreaterThanOrEqual(SHUTTER_FASTEST_S * (1 - EPS));
            expect(s.iso).toBeLessThanOrEqual(resolveIsoCeiling(body) * (1 + EPS));
            if (s.aperture !== null) expect(s.aperture).toBeLessThanOrEqual(APERTURE_NARROWEST_F + EPS);
          }
        }
      }
    }
  });

  it("roundToCameraSteps carries anchorsHeld and escalations through untouched", () => {
    const s = solve({ light: "night_no_street" });
    const r = roundToCameraSteps(s, effectiveIsoCeiling(FULL_FRAME));
    expect(r.anchorsHeld).toEqual(s.anchorsHeld);
    expect(r.escalations).toEqual(s.escalations);
    const u = solve({ light: "overcast", lens: UNKNOWN_LENS });
    expect(roundToCameraSteps(u, effectiveIsoCeiling(FULL_FRAME)).apertureUnverified).toBe(true);
  });

  it("Wave 1 path carries neither field", () => {
    const s = solveExposure({
      sceneEv: 13,
      intent: "natural",
      focalMm: 50,
      body: FULL_FRAME,
      lens: FIFTY_PRIME,
      motion: "static",
      support: "handheld",
    });
    expect("anchorsHeld" in s).toBe(false);
    expect("escalations" in s).toBe(false);
    expect("apertureUnverified" in s).toBe(false);
  });
});

describe("ISO ceiling comes from the body", () => {
  it("auto body, isoMax null, night_moonlit handheld → ISO ≤ 6400 and a shortfall", () => {
    const s = solve({ light: "night_moonlit" });
    expect(ISO_CEILING_DEFAULT).toBe(6400);
    expect(s.iso).toBeLessThanOrEqual(6400);
    expect(s.shortfallStops).toBeGreaterThan(0);
  });

  it("capped at 3200 → ISO never above 3200", () => {
    const s = solve({ light: "night_moonlit", body: { ...FULL_FRAME, isoMode: "capped", isoMax: 3200 } });
    expect(s.iso).toBeLessThanOrEqual(3200);
    expect(s.iso).toBeCloseTo(3200, 6);
  });

  it("capped at 12800 → ISO may pass 6400, never above 12800", () => {
    const s = solve({ light: "night_moonlit", body: { ...FULL_FRAME, isoMode: "capped", isoMax: 12800 } });
    expect(s.iso).toBeGreaterThan(6400);
    expect(s.iso).toBeLessThanOrEqual(12800);
  });

  it("locked at 400 → resolveIsoCeiling returns 400", () => {
    expect(resolveIsoCeiling({ ...FULL_FRAME, isoMode: "locked", isoValue: 400 })).toBe(400);
  });

  it("isoBase 200, capped at 100 → resolveIsoCeiling returns 200", () => {
    expect(resolveIsoCeiling({ ...FULL_FRAME, isoBase: 200, isoMode: "capped", isoMax: 100 })).toBe(200);
  });

  it("auto → ISO_CEILING_DEFAULT; capped with no isoMax → ISO_CEILING_DEFAULT", () => {
    expect(resolveIsoCeiling(FULL_FRAME)).toBe(ISO_CEILING_DEFAULT);
    expect(resolveIsoCeiling({ ...FULL_FRAME, isoMode: "capped", isoMax: null })).toBe(ISO_CEILING_DEFAULT);
  });
});
