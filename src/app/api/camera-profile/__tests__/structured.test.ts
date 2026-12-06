import { describe, expect, it } from "vitest";
import { MAX_LENSES, validateStructuredProfile } from "../structured";

const lens = {
  label: "RF 50mm f/1.8",
  focalMinMm: 50,
  focalMaxMm: 50,
  aperWide: 1.8,
  aperTele: 1.8,
  stabilised: false,
  stabStops: null,
  confidence: "high",
};

const valid = {
  cropFactor: 1,
  ibisStops: null,
  isoBase: 100,
  isoMode: "auto",
  isoValue: null,
  isoMax: null,
  lenses: [lens],
};

function messageFor(body: unknown, raw: unknown): string | null {
  const r = validateStructuredProfile(body, raw);
  return r.ok ? null : r.message;
}

describe("validateStructuredProfile", () => {
  it("accepts a complete profile", () => {
    const r = validateStructuredProfile("Canon R6", valid);
    expect(r).toEqual({ ok: true, value: { body: "Canon R6", ...valid } });
  });

  it("accepts all-unknown values", () => {
    const r = validateStructuredProfile(null, {
      ...valid,
      cropFactor: null,
      lenses: [{ ...lens, focalMinMm: null, focalMaxMm: null, aperWide: null, aperTele: null, stabilised: null, confidence: "unknown" }],
    });
    expect(r.ok).toBe(true);
  });

  it("rejects missing or malformed numbers rather than defaulting them", () => {
    expect(messageFor(null, { ...valid, cropFactor: undefined })).toMatch(/cropFactor/);
    expect(messageFor(null, { ...valid, cropFactor: 0 })).toMatch(/cropFactor/);
    expect(messageFor(null, { ...valid, ibisStops: -1 })).toMatch(/ibisStops/);
    expect(messageFor(null, { ...valid, isoBase: 100.5 })).toMatch(/isoBase/);
    expect(messageFor(null, { ...valid, isoMode: "manual" })).toMatch(/isoMode/);
  });

  it("allows zero IBIS stops", () => {
    expect(validateStructuredProfile(null, { ...valid, ibisStops: 0 }).ok).toBe(true);
  });

  it("requires the ISO that goes with locked mode; capped with no cap is saved as auto", () => {
    expect(messageFor(null, { ...valid, isoMode: "locked" })).toMatch(/isoValue is required/);
    const capped = validateStructuredProfile(null, { ...valid, isoMode: "capped", isoMax: null });
    expect(capped.ok && capped.value.isoMode).toBe("auto");
    const realCap = validateStructuredProfile(null, { ...valid, isoMode: "capped", isoMax: 3200 });
    expect(realCap.ok && realCap.value.isoMode).toBe("capped");
    expect(validateStructuredProfile(null, { ...valid, isoMode: "locked", isoValue: 100 }).ok).toBe(true);
  });

  it("checks each lens", () => {
    expect(messageFor(null, { ...valid, lenses: [{ ...lens, label: " " }] })).toMatch(/lenses\[0\]\.label/);
    expect(messageFor(null, { ...valid, lenses: [lens, { ...lens, stabilised: "yes" }] })).toMatch(/lenses\[1\]\.stabilised/);
    expect(messageFor(null, { ...valid, lenses: [{ ...lens, confidence: "medium" }] })).toMatch(/confidence/);
    expect(messageFor(null, { ...valid, lenses: [{ ...lens, focalMinMm: 70, focalMaxMm: 24 }] })).toMatch(/focalMaxMm/);
    expect(messageFor(null, { ...valid, lenses: [{ ...lens, aperWide: 5.6, aperTele: 3.5 }] })).toMatch(/aperTele/);
  });

  it("caps the number of lenses and the body label", () => {
    expect(messageFor(null, { ...valid, lenses: Array(MAX_LENSES + 1).fill(lens) })).toMatch(/at most/);
    expect(validateStructuredProfile(null, { ...valid, lenses: Array(MAX_LENSES).fill(lens) }).ok).toBe(true);
    expect(messageFor("x".repeat(256), valid)).toMatch(/body/);
    expect(messageFor(null, null)).toMatch(/structured/);
  });
});

describe("validateStructuredProfile — shooting style", () => {
  const style = {
    aperturePreferred: 4,
    apertureBandWide: 2,
    apertureBandNarrow: 5.6,
    isoPreferred: 100,
    isoSoftMax: 800,
    handheldFloorMinS: 1 / 80,
  };

  it("no style fields → no style on the saved value", () => {
    const r = validateStructuredProfile(null, valid);
    expect(r.ok && "style" in r.value).toBe(false);
  });

  it("a full style is accepted; a partial one is saved as a unit with the rest null", () => {
    const full = validateStructuredProfile(null, { ...valid, ...style });
    expect(full.ok && full.value.style).toEqual(style);

    const partial = validateStructuredProfile(null, { ...valid, isoPreferred: 200 });
    expect(partial.ok && partial.value.style).toEqual({
      aperturePreferred: null,
      apertureBandWide: null,
      apertureBandNarrow: null,
      isoPreferred: 200,
      isoSoftMax: null,
      handheldFloorMinS: null,
    });
  });

  it("the edges of every range are allowed", () => {
    expect(validateStructuredProfile(null, { ...valid, apertureBandWide: 1, aperturePreferred: 1, apertureBandNarrow: 22 }).ok).toBe(true);
    expect(validateStructuredProfile(null, { ...valid, isoBase: 200, isoPreferred: 200, isoSoftMax: 200 }).ok).toBe(true);
    expect(validateStructuredProfile(null, { ...valid, handheldFloorMinS: 1 / 250 }).ok).toBe(true);
    expect(validateStructuredProfile(null, { ...valid, handheldFloorMinS: 1 / 15 }).ok).toBe(true);
  });

  it.each([
    ["band_wide greater than preferred", { apertureBandWide: 5.6, aperturePreferred: 4 }, /apertureBandWide/],
    ["preferred greater than band_narrow", { aperturePreferred: 8, apertureBandNarrow: 5.6 }, /aperturePreferred/],
    ["band_wide greater than band_narrow", { apertureBandWide: 8, apertureBandNarrow: 5.6 }, /apertureBandWide/],
    ["band_wide below f/1", { apertureBandWide: 0.95 }, /between f\/1 and f\/22/],
    ["band_narrow past f/22", { apertureBandNarrow: 32 }, /between f\/1 and f\/22/],
    ["iso_preferred below iso_base", { isoPreferred: 50 }, /isoPreferred must be at least isoBase/],
    ["iso_soft_max below iso_preferred", { isoPreferred: 400, isoSoftMax: 200 }, /isoSoftMax/],
    ["iso_soft_max below iso_base with no preference", { isoSoftMax: 50 }, /isoSoftMax/],
    ["floor faster than 1/250", { handheldFloorMinS: 1 / 500 }, /handheldFloorMinS/],
    ["floor slower than 1/15", { handheldFloorMinS: 1 / 8 }, /handheldFloorMinS/],
    ["a style field that isn't a number", { aperturePreferred: "f/4" }, /aperturePreferred/],
  ])("%s → validation error", (_label, extra, message) => {
    expect(messageFor(null, { ...valid, ...extra })).toMatch(message);
  });
});
