import { describe, it, expect } from "vitest";
import { solveExposure } from "../ladder";
import { computeShutterFloor } from "../shutterFloor";
import {
  LIGHT_CONDITION_EV,
  type BodyProfile,
  type LensProfile,
  type LightCondition,
  type SubjectMotion,
  type Support,
} from "../../lib/contract/types";

// Pins the Wave 1 output of solveExposure and computeShutterFloor when called
// WITHOUT the style / opts arguments. The anchored solve is opt-in; this file
// is what proves the opt-out path never moved. Never update the snapshot to
// make it pass — a diff here means the legacy path changed.

const LIGHTS = Object.keys(LIGHT_CONDITION_EV) as LightCondition[];
const SUPPORTS: Support[] = ["handheld", "tripod"];
const MOTIONS: SubjectMotion[] = ["static", "slow", "walking", "fast"];

const BASE_BODY: BodyProfile = {
  label: "Full frame",
  cropFactor: 1,
  ibisStops: null,
  isoBase: 100,
  isoMode: "auto",
  isoValue: null,
  isoMax: null,
};

const BODIES: Record<string, BodyProfile> = {
  auto: BASE_BODY,
  locked400: { ...BASE_BODY, isoMode: "locked", isoValue: 400 },
  capped3200: { ...BASE_BODY, isoMode: "capped", isoMax: 3200 },
  cropIbis: { ...BASE_BODY, label: "APS-C IBIS", cropFactor: 1.5, ibisStops: 3 },
};

const LENSES: Record<string, LensProfile> = {
  kitZoom: {
    label: "18-55mm f/3.5-5.6",
    focalMinMm: 18,
    focalMaxMm: 55,
    aperWide: 3.5,
    aperTele: 5.6,
    stabilised: false,
    stabStops: null,
    confidence: "high",
  },
  fiftyPrime: {
    label: "50mm f/1.8",
    focalMinMm: 50,
    focalMaxMm: 50,
    aperWide: 1.8,
    aperTele: 1.8,
    stabilised: false,
    stabStops: null,
    confidence: "high",
  },
  unknown: {
    label: "my lens",
    focalMinMm: null,
    focalMaxMm: null,
    aperWide: null,
    aperTele: null,
    stabilised: null,
    stabStops: null,
    confidence: "unknown",
  },
};

const FOCALS = [24, 50, 200];

describe("Wave 1 snapshot — opt-out path is frozen", () => {
  it("solveExposure across every light, support, isoMode and lens", () => {
    const out: Record<string, unknown> = {};
    for (const light of LIGHTS) {
      for (const support of SUPPORTS) {
        for (const [bodyKey, body] of Object.entries(BODIES)) {
          for (const [lensKey, lens] of Object.entries(LENSES)) {
            const focalMm = lensKey === "fiftyPrime" ? 50 : 35;
            out[`${light}|${support}|${bodyKey}|${lensKey}`] = solveExposure({
              sceneEv: LIGHT_CONDITION_EV[light],
              intent: "natural",
              focalMm,
              body,
              lens,
              motion: "static",
              support,
            });
          }
        }
      }
    }
    expect(out).toMatchSnapshot();
  });

  it("solveExposure with intent and subject motion variations", () => {
    const out: Record<string, unknown> = {};
    for (const light of ["overcast", "night_street", "night_no_street", "snow_sand"] as const) {
      for (const intent of ["moody", "bright"] as const) {
        for (const motion of MOTIONS) {
          out[`${light}|${intent}|${motion}`] = solveExposure({
            sceneEv: LIGHT_CONDITION_EV[light],
            intent,
            focalMm: 35,
            body: BASE_BODY,
            lens: LENSES.kitZoom,
            motion,
            support: "handheld",
          });
        }
      }
    }
    expect(out).toMatchSnapshot();
  });

  it("computeShutterFloor across focal, body, lens, motion and support", () => {
    const out: Record<string, unknown> = {};
    const stabLens: LensProfile = { ...LENSES.kitZoom, stabilised: true, stabStops: 4 };
    for (const focalMm of FOCALS) {
      for (const support of SUPPORTS) {
        for (const motion of MOTIONS) {
          for (const [bodyKey, body] of Object.entries(BODIES)) {
            for (const [lensKey, lens] of Object.entries({ ...LENSES, stabLens })) {
              out[`${focalMm}|${support}|${motion}|${bodyKey}|${lensKey}`] = computeShutterFloor({
                focalMm,
                body,
                lens,
                motion,
                support,
              });
            }
          }
        }
      }
    }
    expect(out).toMatchSnapshot();
  });
});
