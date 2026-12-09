// Shooting-style choices for onboarding and the account camera tab. Pure: the
// four rows, how a saved style maps onto them, and the six fields a selection
// saves. A saved value that matches no option (set outside this UI) becomes its
// own option carrying the real value, so a save never silently replaces it.
import { DEFAULT_SHOOTING_STYLE, type ShootingStyle } from "@/lib/contract/types";
import type { StoredShootingStyle } from "@/api/types";

export type LookPreset = "general" | "portrait" | "landscape";

export const LOOK_PRESETS: Record<LookPreset, { label: string; preferred: number; wide: number; narrow: number }> = {
  general: { label: "General", preferred: 4, wide: 2, narrow: 5.6 },
  portrait: { label: "Portrait", preferred: 2, wide: 1.4, narrow: 2.8 },
  landscape: { label: "Landscape", preferred: 8, wide: 5.6, narrow: 11 },
};
export const LOOK_ORDER: readonly LookPreset[] = ["general", "portrait", "landscape"];

export const START_ISO_STEPS = [200, 400] as const;
export const SOFT_MAX_STEPS = [400, 800, 1600, 3200] as const;
export const FLOOR_STEPS_S = [1 / 60, 1 / 80, 1 / 125, 1 / 250] as const;

export const DEFAULT_LOOK: LookPreset = "general";
export const DEFAULT_SOFT_MAX = DEFAULT_SHOOTING_STYLE.isoSoftMax;
export const DEFAULT_FLOOR_S = DEFAULT_SHOOTING_STYLE.handheldFloorMinS;

// An aperture triple that is not one of the three looks.
export type CustomLook = { preferred: number; wide: number; narrow: number };

export type StyleSelection = {
  look: LookPreset | "custom";
  // "base" saves isoPreferred as null: it follows the body's base ISO, so a
  // later change of body can never leave it below the new base.
  startIso: "base" | number;
  softMax: number;
  floorS: number;
};

// The off-list values found in what was loaded. Each stays selectable for the
// whole visit, so choosing a listed option and coming back is possible.
export type OffList = {
  look: CustomLook | null;
  startIso: number | null;
  softMax: number | null;
  floorS: number | null;
};

export const NO_OFF_LIST: OffList = { look: null, startIso: null, softMax: null, floorS: null };

// NUMERIC columns round-trip exactly, but 1/60 and friends are not exact in
// binary — compare with a relative tolerance rather than ===.
export function same(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * 1e-6;
}

export function defaultSelection(): StyleSelection {
  return { look: DEFAULT_LOOK, startIso: "base", softMax: DEFAULT_SOFT_MAX, floorS: DEFAULT_FLOOR_S };
}

// Starting-ISO choices for a body: Base, then each step above the base. A step
// equal to the base is the base, so it is not listed twice.
export function startIsoSteps(isoBase: number): number[] {
  return START_ISO_STEPS.filter((iso) => iso > isoBase);
}

export function effectiveStartIso(selection: StyleSelection, isoBase: number): number {
  return selection.startIso === "base" ? isoBase : selection.startIso;
}

// Resolved style (defaults filled) → selection plus anything off-list.
export function selectionFromResolved(
  resolved: ShootingStyle | null,
  isoBase: number,
): { selection: StyleSelection; offList: OffList } {
  if (!resolved) return { selection: defaultSelection(), offList: NO_OFF_LIST };

  const offList: OffList = { ...NO_OFF_LIST };
  const { aperturePreferred: p, apertureBandWide: w, apertureBandNarrow: n } = resolved;

  let look: StyleSelection["look"] = "custom";
  for (const key of LOOK_ORDER) {
    const preset = LOOK_PRESETS[key];
    if (same(preset.preferred, p) && same(preset.wide, w) && same(preset.narrow, n)) look = key;
  }
  if (look === "custom") offList.look = { preferred: p, wide: w, narrow: n };

  let startIso: StyleSelection["startIso"];
  if (same(resolved.isoPreferred, isoBase)) {
    startIso = "base";
  } else {
    const step = startIsoSteps(isoBase).find((iso) => same(iso, resolved.isoPreferred));
    if (step !== undefined) {
      startIso = step;
    } else {
      startIso = resolved.isoPreferred;
      offList.startIso = resolved.isoPreferred;
    }
  }

  const softMaxStep = SOFT_MAX_STEPS.find((iso) => same(iso, resolved.isoSoftMax));
  const softMax = softMaxStep ?? resolved.isoSoftMax;
  if (softMaxStep === undefined) offList.softMax = resolved.isoSoftMax;

  const floorStep = FLOOR_STEPS_S.find((s) => same(s, resolved.handheldFloorMinS));
  const floorS = floorStep ?? resolved.handheldFloorMinS;
  if (floorStep === undefined) offList.floorS = resolved.handheldFloorMinS;

  return { selection: { look, startIso, softMax, floorS }, offList };
}

export function lookApertures(selection: StyleSelection, offList: OffList): CustomLook {
  if (selection.look === "custom") {
    // Only reachable when offList.look was found; the fallback keeps the type total.
    const custom = offList.look ?? LOOK_PRESETS[DEFAULT_LOOK];
    return { preferred: custom.preferred, wide: custom.wide, narrow: custom.narrow };
  }
  const preset = LOOK_PRESETS[selection.look];
  return { preferred: preset.preferred, wide: preset.wide, narrow: preset.narrow };
}

// The six fields a save sends. The route saves the style as a unit, so all six
// always go together, the three apertures included.
export function styleFromSelection(selection: StyleSelection, offList: OffList): StoredShootingStyle {
  const look = lookApertures(selection, offList);
  return {
    aperturePreferred: look.preferred,
    apertureBandWide: look.wide,
    apertureBandNarrow: look.narrow,
    isoPreferred: selection.startIso === "base" ? null : selection.startIso,
    isoSoftMax: selection.softMax,
    handheldFloorMinS: selection.floorS,
  };
}

export function sameSelection(a: StyleSelection, b: StyleSelection): boolean {
  return (
    a.look === b.look &&
    (a.startIso === "base" || b.startIso === "base" ? a.startIso === b.startIso : same(a.startIso, b.startIso)) &&
    same(a.softMax, b.softMax) &&
    same(a.floorS, b.floorS)
  );
}

function trimNumber(n: number): string {
  return String(Number(n.toFixed(2)));
}

export function formatAperture(f: number): string {
  return `f/${trimNumber(f)}`;
}

// 1/80 for anything that is a whole fraction of a second; seconds otherwise.
export function formatShutter(seconds: number): string {
  const denom = 1 / seconds;
  if (Math.abs(denom - Math.round(denom)) < 0.01) return `1/${Math.round(denom)}`;
  return `${trimNumber(seconds)}s`;
}

export function formatIso(iso: number): string {
  return trimNumber(iso);
}

// The confirm step's one line, from the six fields the style step produced.
export function formatStyleSummary(style: StoredShootingStyle, isoBase: number): string {
  const p = style.aperturePreferred ?? LOOK_PRESETS[DEFAULT_LOOK].preferred;
  const w = style.apertureBandWide ?? LOOK_PRESETS[DEFAULT_LOOK].wide;
  const n = style.apertureBandNarrow ?? LOOK_PRESETS[DEFAULT_LOOK].narrow;
  const preset = LOOK_ORDER.find((key) => {
    const l = LOOK_PRESETS[key];
    return same(l.preferred, p) && same(l.wide, w) && same(l.narrow, n);
  });
  const look = preset ? LOOK_PRESETS[preset].label : formatAperture(p);
  const start = formatIso(style.isoPreferred ?? isoBase);
  const softMax = formatIso(style.isoSoftMax ?? DEFAULT_SOFT_MAX);
  const floor = formatShutter(style.handheldFloorMinS ?? DEFAULT_FLOOR_S);
  return `${look} · ISO ${start}–${softMax} · ${floor} handheld`;
}

export function hasSavedStyle(style: StoredShootingStyle | null | undefined): boolean {
  return !!style && Object.values(style).some((v) => v !== null);
}

// What a rejected style save shows. The server's validation text names
// payload fields (isoSoftMax, isoPreferred…), so it goes to the console only.
export const STYLE_CONFLICT_MESSAGE =
  "Those choices don\u2019t work together. Check that your starting ISO isn\u2019t higher than your ISO limit.";

const STYLE_MESSAGE_PATTERN = /aperture|isoPreferred|isoSoftMax|handheldFloorMinS/i;

// True when a 400 from the profile PUT is about the style fields.
export function isStyleValidationMessage(message: string): boolean {
  return STYLE_MESSAGE_PATTERN.test(message);
}

// Structured PUT body fields. The route reads the six style fields flat on
// `structured`, not nested under a `style` key.
export function withStyleFields<T extends object>(structured: T, style: StoredShootingStyle): T & StoredShootingStyle {
  return { ...structured, ...style };
}
