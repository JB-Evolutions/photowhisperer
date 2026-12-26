import { vi, describe, it, expect, beforeEach } from "vitest";

const { mockCreate } = vi.hoisted(() => ({ mockCreate: vi.fn() }));

// Spread the real module so named exports (APIError and its subclasses) stay
// the actual SDK classes — orchestrate.ts does `err instanceof APIError`, so
// tests must throw real instances, not a stand-in. Only the default client
// constructor is overridden, to route messages.create through mockCreate.
vi.mock("@anthropic-ai/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/sdk")>();
  return {
    ...actual,
    default: vi.fn(() => ({
      messages: { create: mockCreate },
    })),
  };
});

// Pass-through spy: the real solver runs, and tests can read the sceneEv it
// was handed.
vi.mock("../../calculator/ladder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../calculator/ladder")>();
  return { ...actual, solveExposure: vi.fn(actual.solveExposure) };
});

import { APIError } from "@anthropic-ai/sdk";
import { solveExposure } from "../../calculator/ladder";
import { DEFAULT_ISO_CEILING, LIGHT_CONDITION_EV } from "../../lib/contract/types";
import {
  getSettings,
  inferConditionFromText,
  CLARIFICATION_QUESTION,
  HIGHLIGHT_WARNING,
  WIDEST_APERTURE_LABEL,
  apertureUnverifiedLine,
  MOON_CHIP_HINT,
  DEEP_SKY_LIGHT_LINE,
  focalUnverifiedLine,
} from "../orchestrate";
import type { GearProfile, ImageInput } from "../types";
import { HDR_ASSUMPTION, SCENE_CLASS_ASSUMPTION } from "../../lib/exposure/ev";
import { buildClassifierPrompt } from "../classifierPrompt";
import { parseLensString } from "../../lib/lens/parse";
import {
  CAMERA_APERTURE_STEPS,
  CAMERA_ISO_STEPS,
  CAMERA_SHUTTER_STEPS_S,
} from "../../calculator/constants";
import { formatAperture, formatShutter } from "../../calculator/format";
import type { BodyProfile } from "../../lib/contract/types";

function apiResponse(text: string) {
  return { content: [{ type: "text", text }] };
}

// Minimal valid ok classification; spread overrides per test.
function okScene(overrides: Record<string, unknown> = {}) {
  return apiResponse(
    JSON.stringify({
      status: "ok",
      motion: "static",
      support: "handheld",
      focal_length_mm: null,
      white_balance: "daylight",
      lighting_direction: "front",
      highlight_risk: false,
      defaulted: [],
      scene_summary: "A portrait.",
      ...overrides,
    })
  );
}

function image(overrides: Partial<ImageInput> = {}): ImageInput {
  return {
    jpegBase64: "/9j/4AAQ",
    exif: null,
    rawExifFlags: { hdrSuspect: false },
    histogram: { shadowClipPct: 0, highlightClipPct: 0 },
    ...overrides,
  };
}

const AUTO_BODY: BodyProfile = {
  label: "Test body",
  cropFactor: 1,
  ibisStops: null,
  isoBase: 100,
  isoMode: "auto",
  isoValue: null,
  isoMax: null,
};

describe("getSettings", () => {
  beforeEach(() => {
    mockCreate.mockReset();
  });

  it("1: ok scene, no profile → unknown lens solved at a numeric f/4 with the unverified line, rounded 1/2500 at ISO 100", async () => {
    mockCreate.mockResolvedValue(okScene());

    const result = await getSettings("Outdoor portrait, sunny");

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.aperture).toBe("f/4");
      expect(result.assumptions).toContain(apertureUnverifiedLine(4));
      expect(result.assumptions).toContain(
        "We couldn't confirm your lens opens to f/4. If it doesn't, use its widest setting and raise ISO to match."
      );
      // The aperture is a number, so the lens line no longer promises "widest".
      expect(result.assumptions).toContain("No lens in your camera profile.");
      expect(result.assumptions.some((a) => a.includes(WIDEST_APERTURE_LABEL))).toBe(false);
      // Solver's exact 1/2048 is snapped faster to the camera step.
      expect(result.shutter_speed).toBe("1/2500");
      expect(result.iso).toBe(100);
      expect(result.color_temperature).toBe("5500K");
      expect(result.floorExplain.length).toBeGreaterThan(0);
      expect(result.shortfallStops).toBe(0);
      expect(result.assumptions).toContain('Light read as direct sun from "sunny".');
    }
  });

  it("2: no light token and no clarification used → tier-3 clarification_required", async () => {
    mockCreate.mockResolvedValue(okScene());

    const result = await getSettings("help me take a photo");

    expect(result).toEqual({ status: "clarification_required", question: CLARIFICATION_QUESTION });
  });

  it("3: invalid_input → passed through", async () => {
    mockCreate.mockResolvedValue(
      apiResponse(
        JSON.stringify({
          status: "invalid_input",
          message:
            "Please describe your shooting conditions: lighting, subject, and movement.",
        })
      )
    );

    const result = await getSettings("purple banana submarine");

    expect(result.status).toBe("invalid_input");
    if (result.status === "invalid_input") {
      expect(result.message).toBe(
        "Please describe your shooting conditions: lighting, subject, and movement."
      );
    }
  });

  it("4: API throws network error → status=error", async () => {
    mockCreate.mockRejectedValue(new Error("fetch failed"));

    const result = await getSettings("sunny day portrait");

    expect(result.status).toBe("error");
  });

  it("5: classifier returns malformed JSON → status=error", async () => {
    mockCreate.mockResolvedValue(apiResponse("not valid json {{{"));

    const result = await getSettings("sunny day portrait");

    expect(result.status).toBe("error");
  });

  it("6: classifier returns {status:'ok'} missing required fields → status=error", async () => {
    mockCreate.mockResolvedValue(
      apiResponse(JSON.stringify({ status: "ok" }))
    );

    const result = await getSettings("sunny day portrait");

    expect(result.status).toBe("error");
  });

  // ─── service_busy gate — 429/503/529 only, nothing broader ─────────────────
  describe("Anthropic overload/rate-limit → status=service_busy (429/503/529 only)", () => {
    it("7: APIError status=529 (overloaded_error) → service_busy", async () => {
      mockCreate.mockRejectedValue(
        new APIError(529, { type: "overloaded_error" }, "Overloaded", new Headers())
      );

      const result = await getSettings("sunny day portrait");

      expect(result.status).toBe("service_busy");
    });

    it("8: APIError status=429 (rate_limit_error) → service_busy", async () => {
      mockCreate.mockRejectedValue(
        new APIError(429, { type: "rate_limit_error" }, "Rate limited", new Headers())
      );

      const result = await getSettings("sunny day portrait");

      expect(result.status).toBe("service_busy");
    });

    it("9: APIError status=503 → service_busy", async () => {
      mockCreate.mockRejectedValue(
        new APIError(503, { type: "api_error" }, "Service unavailable", new Headers())
      );

      const result = await getSettings("sunny day portrait");

      expect(result.status).toBe("service_busy");
    });

    it("10: APIError status=500 (plain internal error) → stays status=error, NOT service_busy", async () => {
      mockCreate.mockRejectedValue(
        new APIError(500, { type: "api_error" }, "Internal error", new Headers())
      );

      const result = await getSettings("sunny day portrait");

      expect(result.status).toBe("error");
    });

    it("11: non-APIError rejection (network error, existing test 4's shape) still stays status=error", async () => {
      mockCreate.mockRejectedValue(new Error("fetch failed"));

      const result = await getSettings("sunny day portrait");

      expect(result.status).toBe("error");
    });
  });

  // ─── Clarification cap ─────────────────────────────────────────────────────
  describe("clarification cap (one per session)", () => {
    it("second ambiguous input after the cap → full answer with a stated assumption", async () => {
      mockCreate.mockResolvedValue(okScene());

      const first = await getSettings("help me take a photo", null, null, { clarificationUsed: false });
      expect(first.status).toBe("clarification_required");

      const second = await getSettings("help me take a photo", null, null, { clarificationUsed: true });
      expect(second.status).toBe("ok");
      if (second.status === "ok") {
        expect(second.assumptions.some((a) => a.startsWith("No light level given, so assumed"))).toBe(true);
      }
    });

    it.each([
      ["empty string", ""],
      ["bare emoji", "🤷"],
      ["free text", "idk just make it look nice"],
    ])("capped %s → ok, never a second question", async (_label, text) => {
      mockCreate.mockResolvedValue(okScene());

      const result = await getSettings(text, null, null, { clarificationUsed: true });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.assumptions.filter((a) => a.startsWith("No light level given"))).toHaveLength(1);
      }
    });

    it("capped ambiguous indoor text maps to indoor artificial light", async () => {
      mockCreate.mockResolvedValue(okScene());

      const result = await getSettings("my kid in the kitchen", null, null, { clarificationUsed: true });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.assumptions).toContain(
          "No light level given, so assumed indoor artificial light — pick a light condition for exact settings."
        );
      }
    });

    it("a light emoji is a token: inferred silently, no question even before the cap", async () => {
      mockCreate.mockResolvedValue(okScene());

      const result = await getSettings("☀️", null, null, { clarificationUsed: false });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.assumptions.some((a) => a.startsWith("Light read as direct sun"))).toBe(true);
      }
    });

    it("a legacy model clarification_required is not passed through — the orchestrator owns the question", async () => {
      mockCreate.mockResolvedValue(
        apiResponse(JSON.stringify({ status: "clarification_required", question: "What subject?" }))
      );

      const noToken = await getSettings("help");
      expect(noToken).toEqual({ status: "clarification_required", question: CLARIFICATION_QUESTION });

      const withToken = await getSettings("overcast afternoon");
      expect(withToken.status).toBe("ok");
    });

    it("text requests never take light from the model's condition field", async () => {
      mockCreate.mockResolvedValue(okScene({ condition: "direct_sun" }));

      const result = await getSettings("a portrait");

      expect(result.status).toBe("clarification_required");
    });
  });

  // ─── Validation ────────────────────────────────────────────────────────────
  describe("classifier field validation", () => {
    it.each([
      ["subject_exposure_verdict", "very_dark"],
      ["subject_exposure_verdict", 2],
      ["condition", "bright"],
      ["condition", 13],
      ["focal_length_mm", 12.5],
      ["focal_length_mm", "85"],
      ["lighting_direction", "left"],
      ["highlight_risk", "yes"],
      ["defaulted", "motion"],
    ])("malformed %s=%j → status=error", async (field, value) => {
      mockCreate.mockResolvedValue(okScene({ [field]: value }));

      const result = await getSettings("sunny portrait", null, null, { image: image() });

      expect(result).toEqual({ status: "error", message: "Received an invalid scene classification." });
    });

    it("verdict and condition absent or null → tolerated", async () => {
      mockCreate.mockResolvedValueOnce(okScene());
      mockCreate.mockResolvedValueOnce(okScene({ subject_exposure_verdict: null, condition: null }));

      expect((await getSettings("sunny portrait", null, null, { image: image() })).status).toBe("ok");
      expect((await getSettings("sunny portrait", null, null, { image: image() })).status).toBe("ok");
    });

    it("valid verdict and condition values → accepted", async () => {
      mockCreate.mockResolvedValue(
        okScene({ subject_exposure_verdict: "subject_much_darker", condition: "open_shade" })
      );

      const result = await getSettings("portrait", null, null, { image: image() });

      expect(result.status).toBe("ok");
    });
  });

  // ─── Image path ────────────────────────────────────────────────────────────
  describe("image path", () => {
    it("sends the image block before the text, with max_tokens 700", async () => {
      mockCreate.mockResolvedValue(okScene());

      await getSettings("", null, null, {
        image: image({ exif: { fNumber: 8, exposureTimeS: 1 / 250, iso: 100, exposureBiasEv: 0 } }),
      });

      const params = mockCreate.mock.calls[0][0];
      expect(params.max_tokens).toBe(700);
      const content = params.messages[0].content;
      expect(content[0].type).toBe("image");
      expect(content[0].source).toEqual({ type: "base64", media_type: "image/jpeg", data: "/9j/4AAQ" });
      expect(content[1]).toEqual({ type: "text", text: "(no description provided)" });
      expect(params.system).toContain("Use the supplied EV 14");
      expect(params.system).not.toContain('Add "condition"');
    });

    it("tier 1: EXIF EV is used, no clarification even with no text", async () => {
      // f/8, 1/250, ISO 100 → EV 13.97, used as measured (not snapped to hazy sun, EV 14).
      mockCreate.mockResolvedValue(okScene({ subject_exposure_verdict: "metered_on_subject" }));

      const result = await getSettings("", null, null, {
        image: image({ exif: { fNumber: 8, exposureTimeS: 1 / 250, iso: 100, exposureBiasEv: 0 } }),
      });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        // Same exposure as the photo at the notional f/4: 2 stops wider → 1/1000.
        // Snapping to EV 14 gave 1/1024 → 1/1250.
        expect(result.shutter_speed).toBe("1/1000");
        expect(result.assumptions.some((a) => a.startsWith("Measured light"))).toBe(false);
      }
    });

    it("tier 1: HDR-suspect EXIF appends the resolver's assumption", async () => {
      mockCreate.mockResolvedValue(okScene());

      const result = await getSettings("", null, null, {
        image: image({
          exif: { fNumber: 8, exposureTimeS: 1 / 250, iso: 100, exposureBiasEv: 0 },
          rawExifFlags: { hdrSuspect: true },
        }),
      });

      expect(result.status === "ok" && result.assumptions.includes(HDR_ASSUMPTION)).toBe(true);
    });

    it("tier 2: no EXIF, model condition outdoors → scene-class assumption", async () => {
      mockCreate.mockResolvedValue(okScene({ condition: "overcast" }));

      const result = await getSettings("", null, null, { image: image() });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.assumptions).toContain(SCENE_CLASS_ASSUMPTION);
      }
      expect(mockCreate.mock.calls[0][0].system).toContain('Add "condition"');
    });

    it("no EXIF and no model condition falls to tier 3 → clarification", async () => {
      mockCreate.mockResolvedValue(okScene({ condition: null }));

      const result = await getSettings("", null, null, { image: image() });

      expect(result.status).toBe("clarification_required");
    });
  });

  // ─── Scene EV reaches the solver unbucketed ────────────────────────────────
  describe("scene EV is passed to the solver as a number", () => {
    const solveSpy = vi.mocked(solveExposure);
    const gear: GearProfile = {
      body: AUTO_BODY,
      lenses: [
        {
          label: "50mm f/1.8",
          focalMinMm: 50,
          focalMaxMm: 50,
          aperWide: 1.8,
          aperTele: 1.8,
          stabilised: false,
          stabStops: null,
          confidence: "high",
        },
      ],
    };
    // EV = log2(N² / t) − log2(ISO / 100).
    const EXIF_EV_1_5 = { fNumber: 2, exposureTimeS: Math.SQRT2, iso: 100, exposureBiasEv: 0 };
    const EXIF_EV_4 = { fNumber: 4, exposureTimeS: 1, iso: 100, exposureBiasEv: 0 };
    const EXIF_EV_9_3 = { fNumber: 4, exposureTimeS: 16 / 2 ** 9.3, iso: 100, exposureBiasEv: 0 };

    beforeEach(() => {
      solveSpy.mockClear();
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50 }));
    });

    it("photo with measured EV 1.5 → not the night_no_street (EV 4) result", async () => {
      const photo = await getSettings("", gear, null, { image: image({ exif: EXIF_EV_1_5 }) });
      const text = await getSettings("a portrait", gear, null, { condition: "night_no_street" });

      expect(solveSpy.mock.calls[0][0].sceneEv).toBeCloseTo(1.5, 9);
      expect(photo.status).toBe("ok");
      expect(text.status).toBe("ok");
      expect(photo).not.toEqual(text);
      if (photo.status === "ok" && text.status === "ok") {
        // 2.5 stops darker at the same shutter floor → more ISO.
        expect(photo.shutter_speed).toBe(text.shutter_speed);
        expect(photo.iso).toBeGreaterThan(text.iso);
        expect(photo.assumptions.some((a) => a.includes("nearest light level"))).toBe(false);
      }
    });

    it("exposure compensation keeps its sign: settings EV 2.5 with −1 bias is scene EV 1.5", async () => {
      const unbiased = await getSettings("", gear, null, { image: image({ exif: EXIF_EV_1_5 }) });
      const biased = await getSettings("", gear, null, {
        image: image({ exif: { fNumber: 2, exposureTimeS: Math.SQRT1_2, iso: 100, exposureBiasEv: -1 } }),
      });

      expect(solveSpy.mock.calls[1][0].sceneEv).toBeCloseTo(1.5, 9);
      expect(biased).toEqual(unbiased);
    });

    it("text request with condition night_no_street → solver gets exactly EV 4, same result as a measured EV 4", async () => {
      const text = await getSettings("a portrait", gear, null, { condition: "night_no_street" });
      const photo = await getSettings("", gear, null, { image: image({ exif: EXIF_EV_4 }) });

      expect(solveSpy.mock.calls[0][0].sceneEv).toBe(LIGHT_CONDITION_EV.night_no_street);
      expect(solveSpy.mock.calls[0][0].sceneEv).toBe(4);
      expect(solveSpy.mock.calls[1][0].sceneEv).toBe(4);
      expect(text.status).toBe("ok");
      expect(text).toEqual(photo);
    });

    it("fractional measured EV 9.3 → passed as 9.3, not rounded to a condition's EV", async () => {
      const result = await getSettings("", gear, null, { image: image({ exif: EXIF_EV_9_3 }) });

      const sceneEv = solveSpy.mock.calls[0][0].sceneEv;
      expect(sceneEv).toBeCloseTo(9.3, 9);
      expect(Object.values(LIGHT_CONDITION_EV)).not.toContain(sceneEv);
      expect(result.status).toBe("ok");
    });

    it("condition moon_subject → solver gets exactly EV 15", async () => {
      await getSettings("the moon", gear, null, { condition: "moon_subject" });

      expect(solveSpy.mock.calls[0][0].sceneEv).toBe(LIGHT_CONDITION_EV.moon_subject);
      expect(solveSpy.mock.calls[0][0].sceneEv).toBe(15);
    });

    it("condition night_moonlit is unchanged at EV −2", async () => {
      await getSettings("a moonlit field", gear, null, { condition: "night_moonlit" });

      expect(solveSpy.mock.calls[0][0].sceneEv).toBe(LIGHT_CONDITION_EV.night_moonlit);
      expect(solveSpy.mock.calls[0][0].sceneEv).toBe(-2);
    });

    it("a stated non-moon condition loses to a measured EV, by chip and by text", async () => {
      await getSettings("a portrait", gear, null, {
        image: image({ exif: EXIF_EV_9_3 }),
        condition: "overcast",
      });
      await getSettings("a moonlit field", gear, null, { image: image({ exif: EXIF_EV_9_3 }) });

      for (const call of solveSpy.mock.calls) {
        expect(call[0].sceneEv).toBeCloseTo(9.3, 9);
        expect(call[1]?.preset).toBeUndefined();
      }
      expect(solveSpy.mock.calls[0][0].sceneEv).not.toBe(LIGHT_CONDITION_EV.overcast);
      expect(solveSpy.mock.calls[1][0].sceneEv).not.toBe(LIGHT_CONDITION_EV.night_moonlit);
    });

    it("moon_subject from the chip on an EXIF photo overrides the measured EV", async () => {
      await getSettings("", gear, null, {
        image: image({ exif: EXIF_EV_9_3 }),
        condition: "moon_subject",
      });

      expect(solveSpy.mock.calls[0][0].sceneEv).toBe(LIGHT_CONDITION_EV.moon_subject);
      expect(solveSpy.mock.calls[0][1]?.preset).toBe("moon");
    });

    it("moon_subject read from text on an EXIF photo does not: the measured EV stands", async () => {
      await getSettings("the moon", gear, null, { image: image({ exif: EXIF_EV_9_3 }) });
      await getSettings("moonrise over the bay", gear, null, { image: image({ exif: EXIF_EV_9_3 }) });

      expect(solveSpy).toHaveBeenCalledTimes(2);
      for (const call of solveSpy.mock.calls) {
        expect(call[0].sceneEv).toBeCloseTo(9.3, 9);
        expect(call[1]?.preset).toBeUndefined();
      }
    });
  });

  // ─── Structured scene input ────────────────────────────────────────────────
  describe("condition and intent from the request body", () => {
    it("body condition goes straight to the solver, with no light assumption or question", async () => {
      mockCreate.mockResolvedValue(okScene());

      const result = await getSettings("a portrait", null, null, { condition: "open_shade" });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        // EV 12 at the notional f/4: 1/256 → 1/320.
        expect(result.shutter_speed).toBe("1/320");
        expect(result.assumptions.some((a) => a.startsWith("Light read as"))).toBe(false);
      }
    });

    it("intent shifts the target: bright is two stops more exposure than moody", async () => {
      mockCreate.mockResolvedValue(okScene());

      const bright = await getSettings("a portrait", null, null, { condition: "open_shade", intent: "bright" });
      const moody = await getSettings("a portrait", null, null, { condition: "open_shade", intent: "moody" });

      expect(bright.status === "ok" && bright.shutter_speed).toBe("1/160");
      expect(moody.status === "ok" && moody.shutter_speed).toBe("1/640");
    });

    it("exposure_bias_stops from the model is ignored", async () => {
      mockCreate.mockResolvedValueOnce(okScene());
      mockCreate.mockResolvedValueOnce(okScene({ exposure_bias_stops: 3 }));

      const plain = await getSettings("a portrait", null, null, { condition: "open_shade" });
      const biased = await getSettings("a portrait", null, null, { condition: "open_shade" });

      expect(biased).toEqual(plain);
    });
  });

  // ─── Gear, rounding, shortfall ─────────────────────────────────────────────
  describe("gear, rounding and shortfall", () => {
    it("legacy CameraProfile 18-55 f/3.5-5.6 at a stated 55mm → f/5.6", async () => {
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 55 }));

      const result = await getSettings(
        "sunny portrait",
        { body: "Sony A6000", lenses: ["Sony 18-55 f/3.5-5.6"], flash: null, notes: null },
        null
      );

      expect(result.status === "ok" && result.aperture).toBe("f/5.6");
    });

    it("every emitted value sits on a camera step (mid-zoom aperture, shutter, ISO)", async () => {
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 35 }));
      const gear: GearProfile = { body: AUTO_BODY, lenses: [parseLensString("Sony 18-55 f/3.5-5.6")] };

      const result = await getSettings("indoor portrait by a lamp", gear);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(CAMERA_APERTURE_STEPS.map(formatAperture)).toContain(result.aperture);
        expect(CAMERA_SHUTTER_STEPS_S.map(formatShutter)).toContain(result.shutter_speed);
        expect(CAMERA_ISO_STEPS).toContain(result.iso);
      }
    });

    it("locked ISO shortfall states the stops and the cause", async () => {
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50 }));
      const gear: GearProfile = {
        body: { ...AUTO_BODY, isoMode: "locked", isoValue: 400 },
        lenses: [
          {
            label: "50mm f/1.8",
            focalMinMm: 50,
            focalMaxMm: 50,
            aperWide: 1.8,
            aperTele: 1.8,
            stabilised: false,
            stabStops: null,
            confidence: "high",
          },
        ],
      };

      const result = await getSettings("dinner", gear, null, { condition: "candlelit" });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.iso).toBe(400);
        expect(result.aperture).toBe("f/1.8");
        expect(result.shortfallStops).toBeGreaterThan(1);
        const line = result.assumptions.find((a) => a.includes("underexposed"));
        expect(line).toMatch(
          /^Still \d+\.\d stops underexposed — limited by your locked ISO \(ISO 400\) and the lens aperture limit \(f\/1\.8\)/
        );
        expect(result.floorExplain.length).toBeGreaterThan(0);
      }
    });

    it("null crop factor and an uncovered focal length each add an assumption", async () => {
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 200 }));
      const gear: GearProfile = {
        body: { ...AUTO_BODY, cropFactor: null },
        lenses: [parseLensString("Sony 18-55 f/3.5-5.6")],
      };

      const result = await getSettings("sunny", gear);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.aperture).toBe("f/4");
        expect(result.assumptions).toContain(apertureUnverifiedLine(4));
        expect(result.assumptions.some((a) => a.includes("None of your lenses is known to cover 200mm"))).toBe(true);
        expect(result.assumptions.some((a) => a.includes("crop factor not set"))).toBe(true);
      }
    });

    it("highlight_risk → warning", async () => {
      mockCreate.mockResolvedValue(okScene({ highlight_risk: true }));

      const result = await getSettings("night street with neon signs");

      expect(result.status === "ok" && result.warnings).toEqual([HIGHLIGHT_WARNING]);
    });
  });

  // ─── ISO ceiling ───────────────────────────────────────────────────────────
  describe("the ISO ceiling binds and says so", () => {
    const FIFTY_PRIME = {
      label: "50mm f/1.8",
      focalMinMm: 50,
      focalMaxMm: 50,
      aperWide: 1.8,
      aperTele: 1.8,
      stabilised: false,
      stabStops: null,
      confidence: "high" as const,
    };

    beforeEach(() => {
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50 }));
    });

    it("an auto body in moonlight stops at ISO 6400 and names the ceiling that bound it", async () => {
      const gear: GearProfile = { body: AUTO_BODY, lenses: [FIFTY_PRIME] };

      const result = await getSettings("a field", gear, null, { condition: "night_moonlit" });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.iso).toBe(DEFAULT_ISO_CEILING);
        expect(result.shortfallStops).toBeGreaterThan(0);
        const line = result.assumptions.find((a) => a.includes("underexposed"));
        expect(line).toMatch(
          /^Still \d+\.\d stops underexposed — limited by the ISO ceiling \(ISO 6400\) and the lens aperture limit \(f\/1\.8\), with the shutter at its .+ floor\.$/
        );
      }
    });

    it("a capped body at 3000 still returns 3000", async () => {
      const gear: GearProfile = {
        body: { ...AUTO_BODY, isoMode: "capped", isoMax: 3000 },
        lenses: [FIFTY_PRIME],
      };

      const result = await getSettings("a field", gear, null, { condition: "night_moonlit" });

      expect(result.status === "ok" && result.iso).toBe(3000);
    });

    it("a body declaring isoMax 12800 reaches 12800", async () => {
      const gear: GearProfile = {
        body: { ...AUTO_BODY, isoMode: "capped", isoMax: 12800 },
        lenses: [FIFTY_PRIME],
      };

      const result = await getSettings("a field", gear, null, { condition: "night_moonlit" });

      expect(result.status === "ok" && result.iso).toBe(12800);
    });

    it("a reachable scene keeps ISO under the ceiling and reports no shortfall", async () => {
      const gear: GearProfile = { body: AUTO_BODY, lenses: [FIFTY_PRIME] };

      const result = await getSettings("a room", gear, null, { condition: "night_no_street" });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.iso).toBeLessThan(DEFAULT_ISO_CEILING);
        expect(result.shortfallStops).toBe(0);
        expect(result.assumptions.some((a) => a.includes("underexposed"))).toBe(false);
      }
    });

    it("a base ISO above the ceiling is clamped, and the stops it costs are reported", async () => {
      // Rung 3 never runs — the scene is bright enough that the shutter stays
      // inside its floor — so the ladder reports no shortfall at ISO 12800.
      // The clamp to 6400 still costs a real stop, and it has to surface.
      const gear: GearProfile = {
        body: { ...AUTO_BODY, isoBase: 12800 },
        lenses: [FIFTY_PRIME],
      };

      const result = await getSettings("a room", gear, null, { condition: "indoor_dim" });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.iso).toBe(DEFAULT_ISO_CEILING);
        // At least the full stop the clamp took; the shutter's own rounding
        // loss rides along once a real limit has bound.
        expect(result.shortfallStops).toBeGreaterThanOrEqual(1);
        expect(result.assumptions.some((a) => a.includes("the ISO ceiling (ISO 6400)"))).toBe(true);
      }
    });

    it("moon_subject is a bright, reachable exposure where night_moonlit was not", async () => {
      const gear: GearProfile = { body: AUTO_BODY, lenses: [FIFTY_PRIME] };

      const moon = await getSettings("the moon", gear, null, { condition: "moon_subject" });
      const field = await getSettings("a field", gear, null, { condition: "night_moonlit" });

      expect(moon.status).toBe("ok");
      if (moon.status === "ok") {
        expect(moon.iso).toBe(100);
        expect(moon.shortfallStops).toBe(0);
        // Fractions of a second, not the seconds-long drag the ambient read gives.
        expect(moon.shutter_speed.startsWith("1/")).toBe(true);
      }
      expect(field.status === "ok" && field.iso).toBe(DEFAULT_ISO_CEILING);
      expect(field.status === "ok" && field.shortfallStops).toBeGreaterThan(0);
    });
  });
});

// ─── Text inference: the moon lights a scene or is the scene ─────────────────
describe("inferConditionFromText — moon as light source vs moon as subject", () => {
  it.each([
    ["shooting the moon", "moon_subject"],
    ["full moon close up", "moon_subject"],
    ["moonrise over the bay", "moon_subject"],
    ["a supermoon tonight", "moon_subject"],
    ["moonlit landscape", "night_moonlit"],
    ["a field under moonlight", "night_moonlit"],
    ["a barn lit by the moon", "night_moonlit"],
    ["walking under the moon", "night_moonlit"],
  ])("%s → %s", (text, condition) => {
    expect(inferConditionFromText(text)?.condition).toBe(condition);
  });

  it("the moonlit forms win the race: the bare-moon rule never swallows them", () => {
    // Both rules can see "moon"; only the ordering keeps these ambient.
    for (const text of ["moonlit", "moonlight", "moonlighting under the stars"]) {
      expect(inferConditionFromText(text)?.condition).toBe("night_moonlit");
    }
  });

  it("a moon emoji still marks night, not a lunar telephoto", () => {
    expect(inferConditionFromText("out for a walk 🌙")?.condition).toBe("night_moonlit");
  });

  it("the moon is the subject indoors too — a window does not dim it", () => {
    expect(inferConditionFromText("the moon from my bedroom window")?.condition).toBe("moon_subject");
    // But a room lit by it is still a dim room.
    expect(inferConditionFromText("a bedroom lit by the moon")?.condition).toBe("indoor_dim");
  });
});

describe("text inference reaches the solver", () => {
  beforeEach(() => {
    mockCreate.mockReset();
    mockCreate.mockResolvedValue(apiResponse(JSON.stringify({
      status: "ok", motion: "static", support: "tripod", focal_length_mm: 400,
      white_balance: "daylight", lighting_direction: "front", highlight_risk: false,
      defaulted: [], scene_summary: "The moon.",
    })));
  });

  it('"shooting the moon" is solved at EV 15, not the EV −2 of the ground below it', async () => {
    const solveSpy = vi.mocked(solveExposure);
    solveSpy.mockClear();

    const result = await getSettings("shooting the moon");

    expect(solveSpy.mock.calls[0][0].sceneEv).toBe(LIGHT_CONDITION_EV.moon_subject);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.iso).toBe(100);
      expect(result.shortfallStops).toBe(0);
      expect(result.assumptions).toContain('Light read as the moon itself from "moon".');
    }
  });

  it('"a moonlit landscape" is still solved at EV −2', async () => {
    const solveSpy = vi.mocked(solveExposure);
    solveSpy.mockClear();

    const result = await getSettings("a moonlit landscape");

    expect(solveSpy.mock.calls[0][0].sceneEv).toBe(LIGHT_CONDITION_EV.night_moonlit);
    expect(result.status === "ok" && result.assumptions).toContain(
      'Light read as a moonlit night from "moonlit".'
    );
  });
});

// ─── The anchored solve on the live path ─────────────────────────────────────
describe("anchored solve: aperture and ISO are anchors, shutter follows", () => {
  const solveSpy = vi.mocked(solveExposure);
  const FIFTY_PRIME = parseLensString("50mm f/1.8");
  const PRIME_GEAR: GearProfile = { body: AUTO_BODY, lenses: [FIFTY_PRIME] };

  // Exposure the wire triple delivers, in stops: log2(t · ISO / N²).
  function wireExposureStops(r: { aperture: string | null; shutter_speed: string; iso: number }): number {
    const n = Number((r.aperture ?? "f/4").replace("f/", ""));
    const t = r.shutter_speed.startsWith("1/") ? 1 / Number(r.shutter_speed.slice(2)) : parseFloat(r.shutter_speed);
    return Math.log2((t * r.iso) / (n * n));
  }

  beforeEach(() => {
    mockCreate.mockReset();
    solveSpy.mockClear();
  });

  it("every live solve passes opts with a style", async () => {
    mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50 }));

    await getSettings("a portrait", PRIME_GEAR, null, { condition: "overcast" });
    await getSettings("Outdoor portrait, sunny");

    expect(solveSpy).toHaveBeenCalledTimes(2);
    for (const call of solveSpy.mock.calls) {
      expect(call[1]).toBeDefined();
      expect(call[1]?.style).toBeDefined();
    }
  });

  it("overcast, known f/1.8 prime, no preset → f/4, not f/1.8", async () => {
    mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50 }));

    const result = await getSettings("a portrait", PRIME_GEAR, null, { condition: "overcast" });

    expect(solveSpy.mock.calls[0][1]?.preset).toBeUndefined();
    expect(result.status === "ok" && result.aperture).toBe("f/4");
    // A known lens that reaches f/4 needs no caveat.
    expect(result.status === "ok" && result.assumptions.some((a) => a.startsWith("We couldn't confirm"))).toBe(false);
  });

  it("condition moon_subject → preset moon → f/11", async () => {
    mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50 }));

    const result = await getSettings("the moon", PRIME_GEAR, null, { condition: "moon_subject" });

    expect(solveSpy.mock.calls[0][1]?.preset).toBe("moon");
    expect(result.status === "ok" && result.aperture).toBe("f/11");
    expect(result.status === "ok" && result.shortfallStops).toBe(0);
  });

  // A library photo keeps its EXIF; a live capture loses it. The moon chip has
  // to reach the same preset either way. Text that mentions the moon does not
  // override a measured EV: it only fills in when nothing was measured.
  describe("library photo of the moon, with EXIF", () => {
    // A dark-sky meter's reading of a moon shot: 600mm-ish exposure that
    // resolves to about EV 11, four stops brighter than the moon needs.
    const MOON_EXIF = { fNumber: 5.6, exposureTimeS: 1 / 60, iso: 100, exposureBiasEv: 0 };
    const exifPhoto = (): ImageInput => ({
      jpegBase64: "/9j/4AAQ",
      exif: MOON_EXIF,
      rawExifFlags: { hdrSuspect: false },
      histogram: { shadowClipPct: 0, highlightClipPct: 0 },
    });

    it("moon chip → f/11 at EV 15, not the default f/4 at the metered EV", async () => {
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50 }));

      const result = await getSettings("", PRIME_GEAR, null, {
        image: exifPhoto(),
        condition: "moon_subject",
      });

      expect(result.status === "ok" && result.aperture).toBe("f/11");
      expect(solveSpy.mock.calls[0][0].sceneEv).toBe(LIGHT_CONDITION_EV.moon_subject);
      expect(solveSpy.mock.calls[0][1]?.preset).toBe("moon");
    });

    // "moonrise" maps to moon_subject in text inference, but the phrase names
    // a landscape as often as the disc. On a measured photo the metering wins.
    it('"moonrise over the bay" on an EXIF photo → the measured EV, no moon preset', async () => {
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50 }));

      const result = await getSettings("moonrise over the bay", PRIME_GEAR, null, { image: exifPhoto() });

      expect(solveSpy.mock.calls[0][0].sceneEv).toBeCloseTo(Math.log2(5.6 ** 2 * 60), 9);
      expect(solveSpy.mock.calls[0][1]?.preset).toBeUndefined();
      expect(result.status === "ok" && result.aperture).not.toBe("f/11");
      expect(result.status === "ok" && result.assumptions.some((a) => a.startsWith("Light read as"))).toBe(false);
    });

    it('bare "moon" text on an EXIF photo → the measured EV, no moon preset', async () => {
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50 }));

      await getSettings("moon", PRIME_GEAR, null, { image: exifPhoto() });

      expect(solveSpy.mock.calls[0][0].sceneEv).toBeCloseTo(Math.log2(5.6 ** 2 * 60), 9);
      expect(solveSpy.mock.calls[0][1]?.preset).toBeUndefined();
    });

    // Unchanged: with nothing measured, text is how the moon is named at all.
    it("moon from text with no EXIF still gets EV 15 and the moon preset", async () => {
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50 }));

      const textOnly = await getSettings("shooting the moon", PRIME_GEAR);
      const noExifPhoto = await getSettings("shooting the moon", PRIME_GEAR, null, {
        image: { ...exifPhoto(), exif: null },
      });

      expect(solveSpy).toHaveBeenCalledTimes(2);
      for (const call of solveSpy.mock.calls) {
        expect(call[0].sceneEv).toBe(LIGHT_CONDITION_EV.moon_subject);
        expect(call[1]?.preset).toBe("moon");
      }
      expect(textOnly.status === "ok" && textOnly.aperture).toBe("f/11");
      expect(noExifPhoto.status === "ok" && noExifPhoto.aperture).toBe("f/11");
    });

    // Today's prompt tells the model not to return a condition when EXIF is
    // present, so this cannot fire yet. It is here for the classifier change
    // that will let the model name the moon on a library photo.
    it("model-returned moon_subject on an EXIF photo → EV 15 and the moon preset", async () => {
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, condition: "moon_subject" }));

      const result = await getSettings("", PRIME_GEAR, null, { image: exifPhoto() });

      expect(solveSpy.mock.calls[0][0].sceneEv).toBe(LIGHT_CONDITION_EV.moon_subject);
      expect(solveSpy.mock.calls[0][1]?.preset).toBe("moon");
      expect(result.status === "ok" && result.aperture).toBe("f/11");
    });

    it("a model-returned non-moon condition on an EXIF photo still loses to the measured EV", async () => {
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, condition: "overcast" }));

      await getSettings("", PRIME_GEAR, null, { image: exifPhoto() });

      expect(solveSpy.mock.calls[0][0].sceneEv).not.toBe(LIGHT_CONDITION_EV.overcast);
      expect(solveSpy.mock.calls[0][0].sceneEv).toBeCloseTo(Math.log2(5.6 ** 2 * 60), 9);
      expect(solveSpy.mock.calls[0][1]?.preset).toBeUndefined();
    });

    // shot_type "moon" never changes a measured photo's settings; it only adds
    // a line pointing at the moon chip.
    describe("moon chip hint", () => {
      // Captured from getSettings on the code before the hint existed, for the
      // same requests as below. The hint must be the only difference.
      const STAB_LINE = 'Stabilisation of "50mm f/1.8" unknown — assumed none for the shutter floor.';
      const FLOOR = "1/80 as a safe handheld minimum, faster than the 1/50 your 50mm setup could just about hold";
      const BEFORE_PRIME = {
        status: "ok",
        iso: 100,
        aperture: "f/4",
        shutter_speed: "1/125",
        white_balance: "daylight",
        color_temperature: "5500K",
        assumptions: [STAB_LINE],
        warnings: [],
        scene_summary: "A portrait.",
        floorExplain: FLOOR,
        shortfallStops: 0,
      };
      const BEFORE_NO_PROFILE = {
        ...BEFORE_PRIME,
        assumptions: [
          "Assumed 50mm (focal length not specified).",
          "No lens in your camera profile.",
          "Assumed a full-frame sensor (crop factor not set in your camera profile).",
          apertureUnverifiedLine(4),
        ],
      };

      function withoutHint<T>(result: T): T {
        const r = result as T & { assumptions?: string[] };
        return r.assumptions
          ? { ...r, assumptions: r.assumptions.filter((a) => a !== MOON_CHIP_HINT) }
          : r;
      }

      it("EXIF + shot_type moon + no chip → the hint, and otherwise the settings from before", async () => {
        mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, shot_type: "moon" }));
        const prime = await getSettings("", PRIME_GEAR, null, { image: exifPhoto() });

        mockCreate.mockResolvedValue(okScene({ shot_type: "moon" }));
        const noProfile = await getSettings("", null, null, { image: exifPhoto() });

        for (const result of [prime, noProfile]) {
          expect(result.status === "ok" && result.assumptions.filter((a) => a === MOON_CHIP_HINT)).toEqual([
            MOON_CHIP_HINT,
          ]);
        }
        expect(withoutHint(prime)).toEqual(BEFORE_PRIME);
        // Same channel as the unverified-aperture line: both sit in assumptions.
        expect(withoutHint(noProfile)).toEqual(BEFORE_NO_PROFILE);
        for (const call of solveSpy.mock.calls) {
          expect(call[0].sceneEv).toBeCloseTo(Math.log2(5.6 ** 2 * 60), 9);
          expect(call[1]?.preset).toBeUndefined();
        }
      });

      // Moonlight on a photo the model calls the moon is the mislabel case: the
      // hint would steer a moonlit landscape to "The moon itself" and a black
      // frame. The user's chip wins.
      it("EXIF + shot_type moon + Moonlight chip → no hint, and the settings from before", async () => {
        mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, shot_type: "moon" }));

        const result = await getSettings("", PRIME_GEAR, null, {
          image: exifPhoto(),
          condition: "night_moonlit",
        });

        expect(result.status === "ok" && result.assumptions).not.toContain(MOON_CHIP_HINT);
        expect(result).toEqual(BEFORE_PRIME);
        expect(solveSpy.mock.calls[0][0].sceneEv).toBeCloseTo(Math.log2(5.6 ** 2 * 60), 9);
        expect(solveSpy.mock.calls[0][1]?.preset).toBeUndefined();
      });

      it("EXIF + shot_type moon + Direct sun chip → the hint still shows", async () => {
        mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, shot_type: "moon" }));

        const result = await getSettings("", PRIME_GEAR, null, {
          image: exifPhoto(),
          condition: "direct_sun",
        });

        expect(result.status === "ok" && result.assumptions).toContain(MOON_CHIP_HINT);
        expect(withoutHint(result)).toEqual(BEFORE_PRIME);
      });

      it("EXIF + shot_type moon + moon chip → no hint, the f/11 moon preset", async () => {
        mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, shot_type: "moon" }));

        const result = await getSettings("", PRIME_GEAR, null, {
          image: exifPhoto(),
          condition: "moon_subject",
        });

        expect(result.status).toBe("ok");
        expect(result.status === "ok" && result.assumptions).not.toContain(MOON_CHIP_HINT);
        expect(result.status === "ok" && result.aperture).toBe("f/11");
        expect(solveSpy.mock.calls[0][0].sceneEv).toBe(LIGHT_CONDITION_EV.moon_subject);
        expect(solveSpy.mock.calls[0][1]?.preset).toBe("moon");
      });

      it.each([["portrait"], ["landscape"], ["macro"], ["sunstar"], ["deep_sky"], ["general"], ["Moon"], [undefined]])(
        "EXIF + shot_type %j → no hint",
        async (shotType) => {
          mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, shot_type: shotType }));

          const result = await getSettings("", PRIME_GEAR, null, { image: exifPhoto() });

          expect(result.status).toBe("ok");
          expect(result.status === "ok" && result.assumptions).not.toContain(MOON_CHIP_HINT);
        }
      );

      it("no EXIF + shot_type moon → no hint; the condition path already gives the moon preset", async () => {
        mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, shot_type: "moon" }));

        const fromText = await getSettings("shooting the moon", PRIME_GEAR, null, {
          image: { ...exifPhoto(), exif: null },
        });

        expect(fromText.status).toBe("ok");
        expect(fromText.status === "ok" && fromText.assumptions).not.toContain(MOON_CHIP_HINT);
        expect(fromText.status === "ok" && fromText.aperture).toBe("f/11");

        // Tier 2, the model's own condition: still no hint.
        mockCreate.mockResolvedValue(
          okScene({ focal_length_mm: 50, shot_type: "moon", condition: "night_moonlit" })
        );
        const fromModel = await getSettings("", PRIME_GEAR, null, {
          image: { ...exifPhoto(), exif: null },
        });

        expect(fromModel.status).toBe("ok");
        expect(fromModel.status === "ok" && fromModel.assumptions).not.toContain(MOON_CHIP_HINT);
      });
    });
  });

  it('classifier says "moon" with condition night_moonlit → the preset is ignored', async () => {
    mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, shot_type: "moon" }));

    const result = await getSettings("a moonlit field", PRIME_GEAR, null, { condition: "night_moonlit" });

    expect(result.status).toBe("ok");
    expect(solveSpy.mock.calls[0][1]?.preset).toBeUndefined();
    // Solved as the dark field it is: opened right up, not stopped down for the moon.
    expect(result.status === "ok" && result.aperture).toBe("f/1.8");
  });

  it.each([["astro"], ["constructor"], ["toString"], [7], ["general"]])(
    "a shot_type the code doesn't map (%j) is read as no preset, not as an error",
    async (shotType) => {
      mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, shot_type: shotType }));

      const result = await getSettings("a portrait", PRIME_GEAR, null, { condition: "overcast" });

      expect(result.status).toBe("ok");
      expect(solveSpy.mock.calls[0][1]?.preset).toBeUndefined();
    }
  );

  it("the old field name is not read: aperture_preset from the model does nothing", async () => {
    mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, aperture_preset: "landscape" }));

    await getSettings("hills at sunset", PRIME_GEAR, null, { condition: "golden_hour" });

    expect(solveSpy.mock.calls[0][1]?.preset).toBeUndefined();
  });

  it('classifier preset "landscape" at golden_hour → aperture stays f/8, ISO rises', async () => {
    mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, shot_type: "landscape" }));

    const result = await getSettings("hills at sunset", PRIME_GEAR, null, { condition: "golden_hour" });

    expect(solveSpy.mock.calls[0][1]?.preset).toBe("landscape");
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.aperture).toBe("f/8");
      expect(result.iso).toBeGreaterThan(100);
      expect(result.shortfallStops).toBe(0);
    }
  });

  it("a profile with iso_preferred 200 → ISO 200 in direct_sun", async () => {
    mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50 }));
    const gear: GearProfile = {
      ...PRIME_GEAR,
      style: {
        aperturePreferred: null,
        apertureBandWide: null,
        apertureBandNarrow: null,
        isoPreferred: 200,
        isoSoftMax: null,
        handheldFloorMinS: null,
      },
    };

    const result = await getSettings("a portrait", gear, null, { condition: "direct_sun" });

    expect(solveSpy.mock.calls[0][1]?.style.isoPreferred).toBe(200);
    expect(result.status === "ok" && result.iso).toBe(200);
  });

  it("night_no_street on the 18-55 at 55mm → shortfallStops > 0 and the assumptions say why", async () => {
    mockCreate.mockResolvedValue(okScene({ focal_length_mm: 55 }));
    const gear: GearProfile = { body: AUTO_BODY, lenses: [parseLensString("Sony 18-55 f/3.5-5.6")] };

    const result = await getSettings("a field", gear, null, { condition: "night_no_street" });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.aperture).toBe("f/5.6");
      expect(result.shortfallStops).toBeGreaterThan(0);
      expect(result.assumptions.length).toBeGreaterThan(0);
      expect(result.assumptions.some((a) => a.includes("underexposed"))).toBe(true);
      // The solve's own reasons for leaving the user's band ride along verbatim.
      const escalations = solveSpy.mock.results[0].value.escalations as string[];
      expect(escalations.length).toBeGreaterThan(0);
      for (const line of escalations) expect(result.assumptions).toContain(line);
    }
  });

  it('preset "deep_sky" on an unknown lens → aperture null on the wire', async () => {
    mockCreate.mockResolvedValue(okScene({ shot_type: "deep_sky" }));

    const result = await getSettings("the milky way", null, null, { condition: "night_no_street" });

    expect(solveSpy.mock.calls[0][1]?.preset).toBe("deep_sky");
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.aperture).toBeNull();
      // Here, and only here, the lens line still says "widest".
      expect(result.assumptions).toContain(`No lens in your camera profile — aperture shown as the ${WIDEST_APERTURE_LABEL}.`);
      expect(result.assumptions.some((a) => a.startsWith("We couldn't confirm"))).toBe(false);
    }
  });

  describe("deep_sky: EV -7 and the 500-rule shutter limit", () => {
    const WIDE_24: GearProfile = { body: AUTO_BODY, lenses: [parseLensString("Sigma 24mm f/1.4")] };
    const skyScene = (over: Record<string, unknown> = {}) =>
      okScene({ shot_type: "deep_sky", support: "tripod", ...over });
    const starLine = (r: Awaited<ReturnType<typeof getSettings>>) =>
      r.status === "ok" ? r.assumptions.filter((a) => a.startsWith("Shutter capped at")) : [];

    it.each([
      [14, 1, '30"', "Shutter capped at 30s (camera limit; the 500 rule allows 35s at 14mm) — stars may look slightly elongated at 100% on high-res sensors."],
      [24, 1, '20"', "Shutter capped at 20s (500 rule, 24mm) — stars may look slightly elongated at 100% on high-res sensors."],
      [24, 1.5, '13"', "Shutter capped at 13s (500 rule, 24mm on a 1.5× crop body) — stars may look slightly elongated at 100% on high-res sensors."],
      [50, 1, '10"', "Shutter capped at 10s (500 rule, 50mm) — stars may look slightly elongated at 100% on high-res sensors."],
    ])("%dmm stated, %d× crop, tripod → %s and the cap line", async (focal, cropFactor, shutter, line) => {
      mockCreate.mockResolvedValue(skyScene({ focal_length_mm: focal }));
      const gear: GearProfile = {
        body: { ...AUTO_BODY, cropFactor },
        lenses: [parseLensString("Zoom 14-50mm f/2.8")],
      };

      const result = await getSettings("the milky way on a tripod", gear);

      expect(result.status === "ok" && result.aperture).toBe("f/2.8");
      expect(result.status === "ok" && result.shutter_speed).toBe(shutter);
      expect(starLine(result)).toEqual([line]);
      expect(result.status === "ok" && result.assumptions.some((a) => a.includes("unverified"))).toBe(false);
    });

    it("unknown focal length, no lens → 24mm equivalent, 20s, plus the unverified line", async () => {
      mockCreate.mockResolvedValue(skyScene());

      const result = await getSettings("the milky way on a tripod");

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.shutter_speed).toBe('20"');
        expect(result.assumptions).toContain(focalUnverifiedLine(24));
        expect(focalUnverifiedLine(24)).toContain("unverified");
        expect(result.assumptions).toContain("Assumed 24mm (focal length not specified).");
      }
    });

    it("unknown focal length on a crop body → still 24mm equivalent and 20s", async () => {
      mockCreate.mockResolvedValue(skyScene());

      const result = await getSettings("the milky way on a tripod", { body: { ...AUTO_BODY, cropFactor: 1.5 }, lenses: [] });

      expect(result.status === "ok" && result.shutter_speed).toBe('20"');
      expect(result.status === "ok" && result.assumptions).toContain(focalUnverifiedLine(24));
    });

    it("unknown focal length with a 50mm prime saved → the prime's own 10s, not 24mm's 20s", async () => {
      mockCreate.mockResolvedValue(skyScene());

      const result = await getSettings("the milky way on a tripod", PRIME_GEAR);

      expect(result.status === "ok" && result.shutter_speed).toBe('10"');
      expect(result.status === "ok" && result.assumptions).toContain(focalUnverifiedLine(50));
    });

    it("35mm f/2.8 at the 6400 ceiling → 13s, ISO 6400, shortfall reported", async () => {
      mockCreate.mockResolvedValue(skyScene({ focal_length_mm: 35 }));

      const result = await getSettings("the milky way on a tripod", {
        body: AUTO_BODY, lenses: [parseLensString("Sony 35mm f/2.8")],
      });

      expect(result).toMatchObject({ status: "ok", aperture: "f/2.8", shutter_speed: '13"', iso: 6400, shortfallStops: 0.3 });
      expect(result.status === "ok" && result.assumptions.some((a) => a.startsWith("Still 0.3 stops underexposed"))).toBe(true);
    });

    it("says what light it solved for, never the ambient light it replaced", async () => {
      mockCreate.mockResolvedValue(skyScene({ focal_length_mm: 24 }));

      for (const condition of [null, "night_no_street"] as const) {
        const result = await getSettings("the milky way on a tripod", WIDE_24, null, { condition });
        expect(result.status === "ok" && result.assumptions).toContain(DEEP_SKY_LIGHT_LINE);
        expect(result.status === "ok" && result.assumptions.some((a) => a.startsWith("Light read as"))).toBe(false);
      }
    });

    it("doesn't ask what the light is like when the sky is the subject", async () => {
      mockCreate.mockResolvedValue(skyScene({ focal_length_mm: 24 }));
      const result = await getSettings("orion nebula on a tripod", WIDE_24);
      expect(result.status).toBe("ok");
    });

    it("a photo with a measured EV keeps it", async () => {
      mockCreate.mockResolvedValue(skyScene({ focal_length_mm: 24 }));

      // f/2.8, 1/60, ISO 3200: EV 3.9, a lit skyline rather than a dark sky.
      const result = await getSettings("", WIDE_24, null, {
        image: image({ exif: { fNumber: 2.8, exposureTimeS: 1 / 60, iso: 3200, exposureBiasEv: 0 } }),
      });

      expect(solveSpy.mock.calls[0][1]?.sceneEvMeasured).toBe(true);
      expect(result.status === "ok" && result.iso).toBe(100);
      expect(result.status === "ok" && result.assumptions).not.toContain(DEEP_SKY_LIGHT_LINE);
      // f/1.4 at EV 3.9 is about 1/8, far from the limit, so there is no cap to mention.
      expect(starLine(result)).toEqual([]);
    });

    it("handheld → handheld floor, and no cap line because the 500 rule set nothing", async () => {
      mockCreate.mockResolvedValue(skyScene({ focal_length_mm: 24, support: "handheld" }));
      const result = await getSettings("the milky way", WIDE_24);
      expect(result.status === "ok" && result.shutter_speed).toBe("1/80");
      expect(result.status === "ok" && result.shortfallStops).toBeGreaterThan(5);
      expect(starLine(result)).toEqual([]);
    });

    describe("support not stated → tripod assumed", () => {
      const TRIPOD_LINE = "Assumed a tripod. Handheld won't work for the night sky.";
      const HANDHELD_LINE = "Assumed handheld (support not specified).";
      // What the prompt asks for when nobody mentions support: the handheld
      // default, with "support" listed in defaulted.
      const UNSTATED = { support: "handheld", defaulted: ["motion", "support"] };

      it('bare "milky way" → same settings as "milky way on a tripod", plus the assumption line', async () => {
        for (const gear of [WIDE_24, PRIME_GEAR, null]) {
          mockCreate.mockResolvedValue(skyScene({ ...UNSTATED }));
          const bare = await getSettings("milky way", gear);
          mockCreate.mockResolvedValue(skyScene({ support: "tripod", defaulted: ["motion"] }));
          const stated = await getSettings("milky way on a tripod", gear);

          expect(bare.status).toBe("ok");
          expect(stated.status).toBe("ok");
          if (bare.status !== "ok" || stated.status !== "ok") return;
          expect([bare.aperture, bare.shutter_speed, bare.iso, bare.shortfallStops]).toEqual([
            stated.aperture, stated.shutter_speed, stated.iso, stated.shortfallStops,
          ]);
          // The new line is the only difference between the two answers.
          expect(bare.assumptions.filter((a) => a !== TRIPOD_LINE)).toEqual(stated.assumptions);
          expect(bare.assumptions.filter((a) => a === TRIPOD_LINE)).toHaveLength(1);
          expect(bare.assumptions).not.toContain(HANDHELD_LINE);
        }
      });

      it('"milky way handheld" → stays handheld, keeps the shortfall message, no tripod line', async () => {
        mockCreate.mockResolvedValue(
          skyScene({ focal_length_mm: 24, support: "handheld", defaulted: ["motion", "white_balance"] })
        );

        const result = await getSettings("milky way handheld", WIDE_24);

        expect(result.status === "ok" && result.shutter_speed).toBe("1/80");
        expect(result.status === "ok" && result.assumptions.some((a) => a.includes("stops underexposed"))).toBe(true);
        expect(result.status === "ok" && result.assumptions).not.toContain(TRIPOD_LINE);
      });

      it('support handheld with "support" missing from defaulted reads as stated → stays handheld', async () => {
        // Pins the cost of the model forgetting to list it: a bare "milky way"
        // then gets the handheld answer.
        mockCreate.mockResolvedValue(skyScene({ focal_length_mm: 24, support: "handheld", defaulted: [] }));

        const result = await getSettings("milky way", WIDE_24);

        expect(solveSpy.mock.calls[0][0].support).toBe("handheld");
        expect(result.status === "ok" && result.shutter_speed).toBe("1/80");
        expect(result.status === "ok" && result.assumptions).not.toContain(TRIPOD_LINE);
      });

      it("stated tripod → no assumption line about support", async () => {
        mockCreate.mockResolvedValue(skyScene({ focal_length_mm: 24, defaulted: ["motion"] }));

        const result = await getSettings("milky way on a tripod", WIDE_24);

        expect(result.status === "ok" && result.shutter_speed).toBe('20"');
        expect(result.status === "ok" && result.assumptions).not.toContain(TRIPOD_LINE);
        expect(result.status === "ok" && result.assumptions).not.toContain(HANDHELD_LINE);
      });

      it.each([
        ["the moon", "moon_subject", null, "f/11", "1/320", 100],
        // The model may label a moon shot deep_sky; the moon still wins.
        ["the moon, labelled deep_sky", "moon_subject", "deep_sky", "f/11", "1/320", 100],
        ["a landscape", "golden_hour", "landscape", "f/8", "1/80", 250],
      ] as const)("%s with support not stated → still handheld", async (text, condition, shotType, aperture, shutter, iso) => {
        mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50, shot_type: shotType, ...UNSTATED }));

        const result = await getSettings(text, PRIME_GEAR, null, { condition });

        expect(solveSpy.mock.calls[0][0].support).toBe("handheld");
        expect(result).toMatchObject({ status: "ok", aperture, shutter_speed: shutter, iso });
        expect(result.status === "ok" && result.assumptions).toContain(HANDHELD_LINE);
        expect(result.status === "ok" && result.assumptions).not.toContain(TRIPOD_LINE);
      });
    });

    it("the moon still wins: moon chip and moon text keep f/11 at EV 15", async () => {
      mockCreate.mockResolvedValue(skyScene({ focal_length_mm: 50 }));
      const chip = await getSettings("stars", PRIME_GEAR, null, { condition: "moon_subject" });
      const text = await getSettings("the moon", PRIME_GEAR);
      for (const r of [chip, text]) {
        expect(r.status === "ok" && r.aperture).toBe("f/11");
        expect(r.status === "ok" && r.assumptions).not.toContain(DEEP_SKY_LIGHT_LINE);
      }
    });
  });

  it("brightness intent is applied once: moody and natural differ by exactly one stop", async () => {
    mockCreate.mockResolvedValue(okScene({ focal_length_mm: 50 }));

    const natural = await getSettings("a portrait", PRIME_GEAR, null, { condition: "overcast", intent: "natural" });
    const moody = await getSettings("a portrait", PRIME_GEAR, null, { condition: "overcast", intent: "moody" });

    // The solver gets the scene's EV untouched both times; intent is its job alone.
    expect(solveSpy.mock.calls[0][0].sceneEv).toBe(LIGHT_CONDITION_EV.overcast);
    expect(solveSpy.mock.calls[1][0].sceneEv).toBe(LIGHT_CONDITION_EV.overcast);
    expect(natural.status).toBe("ok");
    expect(moody.status).toBe("ok");
    // Exactly one stop in the solve itself (unrounded)…
    const exposure = (sol: { aperture: number | null; shutterS: number; iso: number }) =>
      Math.log2((sol.shutterS * sol.iso) / (sol.aperture ?? 4) ** 2);
    const [rawNatural, rawMoody] = solveSpy.mock.results.map((r) => r.value);
    expect(exposure(rawNatural) - exposure(rawMoody)).toBeCloseTo(1, 9);
    // …and on the wire to within camera-step rounding (nominal steps: 1/640 vs
    // 1/1250 is 0.97 of a stop). A double-applied intent would show as two.
    if (natural.status === "ok" && moody.status === "ok") {
      expect(Math.abs(wireExposureStops(natural) - wireExposureStops(moody) - 1)).toBeLessThan(1 / 3);
    }
  });
});

describe("classifier prompt: shot_type, never aperture", () => {
  const prompts = [
    ["text", buildClassifierPrompt(null)],
    ["photo, no EXIF", buildClassifierPrompt(null, image())],
    ["photo, EXIF", buildClassifierPrompt(null, image({ exif: { fNumber: 8, exposureTimeS: 1 / 250, iso: 100, exposureBiasEv: 0 } }))],
  ] as const;

  it.each(prompts)("%s: the output schema names shot_type and has no \"aperture\" in it", (_label, prompt) => {
    const schema = prompt.slice(prompt.indexOf("RESPONSE SHAPES"), prompt.indexOf("CLASSIFICATION RULES"));
    expect(schema).toContain('"shot_type": "portrait" | "landscape" | "macro" | "sunstar" | "deep_sky" | null');
    expect(schema).not.toMatch(/aperture/i);
  });

  it.each(prompts)("%s: the only \"aperture\" anywhere is the line forbidding it", (_label, prompt) => {
    expect(prompt.match(/aperture/gi)).toHaveLength(1);
    expect(prompt).toContain("Never mention an aperture, shutter speed, ISO, or EV anywhere in your output.");
  });

  it("describes each shot type by scene, with no f-numbers or arithmetic", () => {
    const prompt = buildClassifierPrompt(null);
    const section = prompt.slice(prompt.indexOf("shot_type — "), prompt.indexOf("scene_summary — "));
    expect(section).not.toMatch(/f\/\d|\d/);
    for (const t of ["portrait", "landscape", "macro", "sunstar", "deep_sky", "null"]) {
      expect(section).toContain(`- ${t} = `);
    }
  });
});
