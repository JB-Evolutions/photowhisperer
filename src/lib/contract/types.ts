export type Confidence = "high" | "low" | "unknown";

export type LensProfile = {
  label: string;                  // raw user string, always kept
  focalMinMm: number | null;
  focalMaxMm: number | null;      // equals focalMinMm for primes
  aperWide: number | null;        // widest aperture at focalMinMm
  aperTele: number | null;        // widest aperture at focalMaxMm
  stabilised: boolean | null;     // null = unknown, never coerce to false
  stabStops: number | null;
  confidence: Confidence;
};

export type BodyProfile = {
  label: string;
  cropFactor: number | null;      // null = unknown, treat as 1.0 + assumption
  ibisStops: number | null;
  isoBase: number;                // default 100
  isoMode: "auto" | "locked" | "capped";
  isoValue: number | null;        // required when isoMode = "locked"
  isoMax: number | null;          // user's ISO cap; null means ISO_CEILING_DEFAULT applies
};

export type SubjectMotion = "static" | "slow" | "walking" | "fast";
export type Support = "handheld" | "tripod";

export type LightCondition =
  // Ambient: how bright the light falling on the scene is.
  | "snow_sand" | "direct_sun" | "hazy_sun" | "overcast"
  | "open_shade" | "golden_hour" | "blue_hour"
  | "night_street" | "night_no_street" | "night_moonlit"
  | "indoor_window" | "indoor_artificial" | "indoor_dim" | "candlelit"
  // Subject: how bright the thing being photographed is in its own right.
  // Reach for these when the subject is self-luminous or lit independently of
  // its surroundings — the ambient darkness around it is the wrong anchor and
  // reading it instead costs many stops (a moonlit field is 17 below the moon).
  | "moon_subject" | "fireworks" | "stage_lit" | "neon_signage";

export const LIGHT_CONDITION_EV: Record<LightCondition, number> = {
  snow_sand: 16, direct_sun: 15, hazy_sun: 14, overcast: 13,
  open_shade: 12, golden_hour: 11, blue_hour: 9,
  night_street: 8, night_no_street: 4, night_moonlit: -2,
  indoor_window: 8, indoor_artificial: 7, indoor_dim: 5, candlelit: 4,
  moon_subject: 15, fireworks: 10, stage_lit: 11, neon_signage: 10,
};
// EV at ISO 100. This is the single source of truth for scene light.
// Tunable by editing this table alone — never restate these values in a prompt.

// Highest ISO a solution may be dialled to when the body states no limit of
// its own. Single source of truth for the ceiling — never restated in a prompt
// and never written as a literal at a call site; read effectiveIsoCeiling().
export const DEFAULT_ISO_CEILING = 6400;

// The solver never exceeds this unless the user set a higher cap
// themselves. 25600 is not a recommendation a beginner can use.
// Same value as DEFAULT_ISO_CEILING, aliased rather than restated so the two
// names can never drift apart.
export const ISO_CEILING_DEFAULT = DEFAULT_ISO_CEILING;

// The ISO a solution may never round or ride past, for this body. What the
// user stated about their body always beats the default:
//   locked — the single ISO they pinned, so the solve never moves it at all
//   capped — the ISO they say the body stops at, whether that is above or
//            below the default (a body declared good to 12800 gets 12800)
//   auto   — nothing stated, so DEFAULT_ISO_CEILING applies; a lower isoMax
//            carried on an auto profile still wins, since it is a real limit
export function effectiveIsoCeiling(body: BodyProfile): number {
  if (body.isoMode === "locked") return body.isoValue ?? body.isoBase;
  if (body.isoMode === "capped" && body.isoMax !== null) return body.isoMax;
  return Math.min(body.isoMax ?? Infinity, DEFAULT_ISO_CEILING);
}

export type BrightnessIntent = "moody" | "natural" | "bright";
export const INTENT_STOPS: Record<BrightnessIntent, number> = {
  moody: -1, natural: 0, bright: 1,
};

export type ShutterFloor = {
  floorS: number;
  setBy: "reciprocal" | "stabilised" | "subject_motion" | "tripod" | "beginner_floor" | "star_trail";
  explain: string;                // one user-facing line, always populated
};

export type ExposureSolution = {
  aperture: number | null;        // null = "widest your lens allows"
  shutterS: number;
  iso: number;
  shortfallStops: number;         // >0 = cannot reach target exposure
  floor: ShutterFloor;
  ladderTrace: string[];
  // Always set by solveAnchored. Optional in the type so a hand-built
  // ExposureSolution (e.g. a test fixture) may omit them.
  anchorsHeld?: { aperture: boolean; iso: boolean };
  escalations?: string[];         // user-facing reasons an anchor was abandoned
  // Anchored solve only: the lens is unknown and the aperture returned is
  // wider than f/8, so it may be wider than the user's lens can open.
  apertureUnverified?: true;
};

export type AperturePreset =
  | "general" | "portrait" | "landscape"
  | "moon" | "deep_sky" | "sunstar" | "macro";

export const APERTURE_PRESET_F: Record<AperturePreset, number | "widest"> = {
  general: 4, portrait: 2, landscape: 8,
  moon: 11, deep_sky: "widest", sunstar: 16, macro: 8,
};
// moon and deep_sky are OPPOSITE exposure problems and must never collapse
// into one "astro" preset. The moon is sunlit rock: bright, stop down.
// The Milky Way needs every photon: wide open, long shutter, high ISO.

export const PRESET_SCENE_EV: Partial<Record<AperturePreset, number>> = {
  moon: LIGHT_CONDITION_EV.moon_subject,
  // Dark-site Milky Way. f/2.8, 25s, ISO 3200 is
  // log2(2.8² / 25) − log2(3200 / 100) = −1.67 − 5 = −6.67, taken to the whole
  // stop like every other entry.
  deep_sky: -7,
};
// The subject's own brightness, not the ambient night. When a preset has an
// entry here it REPLACES scene_ev in the solve, unless the caller says
// scene_ev was measured (AnchoredOpts.sceneEvMeasured). The moon is read from
// LIGHT_CONDITION_EV, never restated, so scene light keeps one source of
// truth. deep_sky has no light condition to read: it is a kind of shot, not a
// light the user can pick, so its value lives here.

export const APERTURE_NARROWEST_F = 22;   // LensProfile has no narrow limit
export const SHUTTER_FASTEST_S = 1 / 8000;

export type ShootingStyle = {
  aperturePreferred: number;    // default 4
  apertureBandWide: number;     // default 2
  apertureBandNarrow: number;   // default 5.6
  isoPreferred: number;         // default 100, clamped up to body.isoBase
  isoSoftMax: number;           // default 800
  handheldFloorMinS: number;    // default 1/80
};

export const DEFAULT_SHOOTING_STYLE: ShootingStyle = {
  aperturePreferred: 4, apertureBandWide: 2, apertureBandNarrow: 5.6,
  isoPreferred: 100, isoSoftMax: 800, handheldFloorMinS: 1 / 80,
};
