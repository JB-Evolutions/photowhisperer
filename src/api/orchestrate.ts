import { APIError } from "@anthropic-ai/sdk";
import { callClassifier } from "./classifier";
import { solveExposure } from "../calculator/ladder";
import { roundToCameraSteps } from "../calculator/round";
import { DEEP_SKY_ASSUMED_FOCAL_FF_MM, WB_COLOR_TEMP } from "../calculator/constants";
import { formatAperture, formatShutter } from "../calculator/format";
import { describeShutter } from "../calculator/shutterFloor";
import { starTrailReason } from "../calculator/starTrail";
import type { WhiteBalance } from "../calculator/types";
import {
  effectiveIsoCeiling,
  INTENT_STOPS,
  LIGHT_CONDITION_EV,
  type AperturePreset,
  type BodyProfile,
  type BrightnessIntent,
  type LensProfile,
  type LightCondition,
  type SubjectMotion,
  type Support,
} from "../lib/contract/types";
import { resolveSceneEv, SUBJECT_OFFSET_STOPS } from "../lib/exposure/ev";
import type { SubjectExposureVerdict } from "../lib/exposure/types";
import { apertureAtFocal, parseLensString } from "../lib/lens/parse";
import { resolveShootingStyle } from "../lib/camera-profile";
import type { CameraProfile, GearProfile, ImageInput, PriorContext } from "./types";

export type OrchestrateResult =
  | {
      status: "ok";
      iso: number;
      // null = "widest your lens allows": only a widest-aperture preset
      // (deep_sky) on a lens whose limit is unknown. The client renders it.
      aperture: string | null;
      shutter_speed: string;
      white_balance: string;
      color_temperature: string | null;
      assumptions: string[];
      warnings: string[];
      scene_summary?: string;
      // The shutter floor's one-line reason (ShutterFloor.explain).
      floorExplain: string;
      // Stops short of a correct exposure after rounding; 0 when reachable.
      shortfallStops: number;
    }
  | { status: "clarification_required"; question: string }
  | { status: "invalid_input"; message: string }
  | { status: "error"; message: string }
  // Anthropic overload/rate-limit (429/503/529) — distinct from a generic
  // classifier failure so route.ts can surface it as service_busy instead
  // of the generic error state. No message: route.ts supplies fixed copy.
  | { status: "service_busy" };

export type GetSettingsOptions = {
  image?: ImageInput | null;
  // The composer's condition selector. User-stated, so never routed through
  // the model and never second-guessed by it.
  condition?: LightCondition | null;
  intent?: BrightnessIntent;
  // sessions.clarification_used — true once this session has been asked.
  clarificationUsed?: boolean;
};

export const WIDEST_APERTURE_LABEL = "widest your lens allows";

// The only question the orchestrator ever asks, at most once per session.
export const CLARIFICATION_QUESTION =
  "What's the light like — sunny, overcast, shade, indoors, or night?";

// A measured photo the classifier calls the moon still solves at its own
// metering (see SHOT_TYPE_PRESET); this only tells the user how to ask for
// moon settings. The result card has no condition chip and the photo is not
// kept after sending, so the way there is a resend with the Light selector set.
export const MOON_CHIP_HINT =
  'Looks like the moon. For moon settings (f/11), send the photo again with Light set to "The moon itself".';

// Replaces whatever the light was read as when the deep_sky preset's own EV
// takes over, so the card never names a light the solve didn't use. One EV
// covers every night sky, and the brighter ones need saying.
export const DEEP_SKY_LIGHT_LINE =
  "Light set for the Milky Way under a dark sky, not measured — moonlight, city glow or an aurora is brighter, so lower ISO if the sky washes out.";

export const HIGHLIGHT_WARNING =
  "Bright light sources in frame (lamps, windows, or signs) will clip before the rest of the scene is exposed. Shoot RAW and expose for the highlights, or bracket.";

const MOTIONS: readonly SubjectMotion[] = ["static", "slow", "walking", "fast"];
const SUPPORTS: readonly Support[] = ["handheld", "tripod"];
const WHITE_BALANCES: readonly WhiteBalance[] = [
  "daylight",
  "cloudy",
  "shade",
  "tungsten",
  "fluorescent",
  "flash",
  "auto",
];
const LIGHTING_DIRECTIONS = ["front", "side", "back", "top", "diffuse", "unknown"] as const;
type LightingDirection = (typeof LIGHTING_DIRECTIONS)[number];
const LIGHT_CONDITIONS = Object.keys(LIGHT_CONDITION_EV) as readonly LightCondition[];
// The classifier names a shot_type (what kind of picture it is); code maps it
// to the aperture preset. The model never sees the word "aperture" in its
// schema. "moon" is deliberately absent: it is reached only from the
// moon_subject light condition (see presetFor), because a model that
// mislabels a moonlit landscape as the moon would hand the solver the moon's
// EV and a black frame. "general" is absent because it is what no preset
// already means. Any value not listed here reads as no preset.
const SHOT_TYPE_PRESET: Readonly<Record<string, AperturePreset>> = {
  portrait: "portrait",
  landscape: "landscape",
  macro: "macro",
  sunstar: "sunstar",
  deep_sky: "deep_sky",
};

function presetFromShotType(shotType: unknown): AperturePreset | null {
  return typeof shotType === "string" && Object.hasOwn(SHOT_TYPE_PRESET, shotType)
    ? SHOT_TYPE_PRESET[shotType]
    : null;
}
const VERDICTS = Object.keys(SUBJECT_OFFSET_STOPS) as readonly SubjectExposureVerdict[];
export const BRIGHTNESS_INTENTS = Object.keys(INTENT_STOPS) as readonly BrightnessIntent[];

const MAX_FOCAL_MM = 2000;

type ClassifiedScene = {
  motion: SubjectMotion;
  support: Support;
  focal_length_mm: number | null;
  white_balance: WhiteBalance;
  lighting_direction: LightingDirection;
  highlight_risk: boolean;
  scene_summary?: string;
  defaulted: string[];
  subject_exposure_verdict: SubjectExposureVerdict | null;
  condition: LightCondition | null;
  // The model's shot_type, mapped by presetFromShotType. Anything it doesn't
  // map, "moon" included, is null rather than failing the response.
  shot_preset: AperturePreset | null;
  // The model's shot_type was "moon". Never reaches the solve: it only gates
  // MOON_CHIP_HINT.
  shot_type_moon: boolean;
  // Overwritten from resolveSceneEv before solving; never read from the model.
  scene_ev: number | null;
};

function validateOkScene(obj: Record<string, unknown>): ClassifiedScene | null {
  const {
    motion,
    support,
    focal_length_mm,
    white_balance,
    lighting_direction,
    highlight_risk,
    scene_summary,
    defaulted,
    subject_exposure_verdict,
    condition,
    shot_type,
  } = obj;

  if (!MOTIONS.includes(motion as SubjectMotion)) return null;
  if (!SUPPORTS.includes(support as Support)) return null;
  if (!WHITE_BALANCES.includes(white_balance as WhiteBalance)) return null;
  if (
    focal_length_mm !== undefined &&
    focal_length_mm !== null &&
    (typeof focal_length_mm !== "number" ||
      !Number.isInteger(focal_length_mm) ||
      focal_length_mm < 1 ||
      focal_length_mm > MAX_FOCAL_MM)
  )
    return null;
  if (
    lighting_direction !== undefined &&
    !LIGHTING_DIRECTIONS.includes(lighting_direction as LightingDirection)
  )
    return null;
  if (highlight_risk !== undefined && typeof highlight_risk !== "boolean") return null;
  if (scene_summary !== undefined && typeof scene_summary !== "string") return null;
  // Optional fields below: absence is tolerated, a malformed value is rejected
  // rather than silently dropped.
  if (
    defaulted !== undefined &&
    (!Array.isArray(defaulted) || !defaulted.every((f) => typeof f === "string"))
  )
    return null;
  if (
    subject_exposure_verdict !== undefined &&
    subject_exposure_verdict !== null &&
    !VERDICTS.includes(subject_exposure_verdict as SubjectExposureVerdict)
  )
    return null;
  if (
    condition !== undefined &&
    condition !== null &&
    !LIGHT_CONDITIONS.includes(condition as LightCondition)
  )
    return null;

  return {
    motion: motion as SubjectMotion,
    support: support as Support,
    focal_length_mm: typeof focal_length_mm === "number" ? focal_length_mm : null,
    white_balance: white_balance as WhiteBalance,
    lighting_direction:
      lighting_direction !== undefined ? (lighting_direction as LightingDirection) : "unknown",
    highlight_risk: highlight_risk === true,
    scene_summary: typeof scene_summary === "string" ? scene_summary : undefined,
    defaulted: Array.isArray(defaulted) ? (defaulted as string[]) : [],
    subject_exposure_verdict:
      subject_exposure_verdict != null ? (subject_exposure_verdict as SubjectExposureVerdict) : null,
    condition: condition != null ? (condition as LightCondition) : null,
    shot_preset: presetFromShotType(shot_type),
    shot_type_moon: shot_type === "moon",
    scene_ev: null,
  };
}

// An older prompt could still answer clarification_required. The orchestrator
// owns clarification now, so that answer is treated as a scene with nothing
// specified and goes through the same light resolution and cap.
const UNSPECIFIED_SCENE: ClassifiedScene = {
  motion: "static",
  support: "handheld",
  focal_length_mm: null,
  white_balance: "auto",
  lighting_direction: "unknown",
  highlight_risk: false,
  defaulted: ["motion", "support", "white_balance"],
  subject_exposure_verdict: null,
  condition: null,
  shot_preset: null,
  shot_type_moon: false,
  scene_ev: null,
};

// ─── Light condition from text ────────────────────────────────────────────────

const CONDITION_LABEL: Record<LightCondition, string> = {
  snow_sand: "bright snow or sand",
  direct_sun: "direct sun",
  hazy_sun: "hazy sun",
  overcast: "overcast",
  open_shade: "open shade",
  golden_hour: "golden hour",
  blue_hour: "blue hour",
  night_street: "a street-lit night",
  night_no_street: "night without street lights",
  night_moonlit: "a moonlit night",
  indoor_window: "indoor window light",
  indoor_artificial: "indoor artificial light",
  indoor_dim: "dim indoor light",
  candlelit: "candlelight",
  moon_subject: "the moon itself",
  fireworks: "fireworks",
  stage_lit: "stage lighting on the subject",
  neon_signage: "lit neon signage",
};

const INDOOR_RE =
  /\b(indoors?|inside|room|kitchen|lounge|bedroom|bathroom|office|cafes?|restaurant|bar|pub|shop|store|hall|church|museum|gym|studio|home|house|hotel|classroom)\b|café|🏠/iu;

type TextRule = {
  re: RegExp;
  outdoor: LightCondition;
  indoor: LightCondition;
};

// Time-of-day, light-source and weather tokens, most specific first — the
// first match wins, so "sunset" is read before "sun" and "partly cloudy"
// before "cloudy". A bare place word ("park", "kitchen") is not a token: it
// only decides between the outdoor and indoor reading of one.
const TEXT_RULES: readonly TextRule[] = [
  { re: /\b(candle\w*|firelight|fireplace|campfire)\b|🕯️?|🔥/iu, outdoor: "candlelit", indoor: "candlelit" },
  { re: /\b(snow\w*|skiing|sand)\b|❄️?|⛄|☃️?/iu, outdoor: "snow_sand", indoor: "indoor_window" },
  { re: /\b(golden hour|sunset|sunrise)\b|🌅|🌄/iu, outdoor: "golden_hour", indoor: "indoor_window" },
  { re: /\b(blue hour|dusk|twilight)\b/iu, outdoor: "blue_hour", indoor: "indoor_dim" },
  // The moon as the LIGHT SOURCE: ambient, and dark. This must stay above the
  // bare-moon rule below, which would otherwise swallow "moonlit" and
  // "moonlight" and read a landscape as if the moon were the subject. The
  // emoji live here too — 🌙 in a caption marks night, not a lunar telephoto.
  { re: /\b(moonlit|moonlight\w*|lit by (the )?moon|under (the )?moon)\b|🌙|🌛|🌜|🌕|🌝/iu, outdoor: "night_moonlit", indoor: "indoor_dim" },
  // The moon as the SUBJECT: its own disc, ~17 stops brighter than the ground
  // it lights. Indoors reads the same — the moon through a window is still the
  // moon, and the room's light never reaches it.
  { re: /\b(moons?|moonrise|moonset|supermoon)\b/iu, outdoor: "moon_subject", indoor: "moon_subject" },
  { re: /\b(no street ?lights?|pitch black|stars|starlight|milky way)\b|🌌/iu, outdoor: "night_no_street", indoor: "indoor_dim" },
  { re: /\b(street ?lights?|street ?lamps?|city lights|neon)\b|🌃|🌆|🌉/iu, outdoor: "night_street", indoor: "indoor_artificial" },
  { re: /\b(dim|dimly|dimmed|low[- ]light|dark room)\b/iu, outdoor: "blue_hour", indoor: "indoor_dim" },
  { re: /\b(window light|windows?)\b|🪟/iu, outdoor: "indoor_window", indoor: "indoor_window" },
  { re: /\b(lamps?|tungsten|fluorescent|led|bulbs?|ceiling lights?|overhead lights?|spotlights?)\b|💡/iu, outdoor: "night_street", indoor: "indoor_artificial" },
  { re: /\b(open shade|shade|shady|shaded|under (the )?trees)\b|🌳/iu, outdoor: "open_shade", indoor: "indoor_artificial" },
  { re: /\b(haze|hazy|thin cloud|light cloud|partly cloudy)\b|⛅|🌤️?/iu, outdoor: "hazy_sun", indoor: "indoor_window" },
  { re: /\b(overcast|cloudy|clouds?|gr[ae]y sky|rain\w*|drizzle|fog\w*|mist\w*|storm\w*)\b|☁️?|🌧️?|🌥️?|⛈️?|🌫️?/iu, outdoor: "overcast", indoor: "indoor_artificial" },
  { re: /\b(sunny|sunshine|sunlight|sunlit|sun|clear sky|blue sky)\b|☀️?|🌞/iu, outdoor: "direct_sun", indoor: "indoor_window" },
  { re: /\b(night\w*|after dark|evening)\b/iu, outdoor: "night_street", indoor: "indoor_artificial" },
  { re: /\b(morning|afternoon|midday|noon|daytime|daylight|day)\b/iu, outdoor: "hazy_sun", indoor: "indoor_window" },
];

// With no token at all, a photo is more often indoors than not, and indoor
// artificial light sits mid-range so the miss is a stop or two either way.
const NO_TOKEN_OUTDOOR: LightCondition = "overcast";
const NO_TOKEN_INDOOR: LightCondition = "indoor_artificial";

export function inferConditionFromText(
  text: string
): { condition: LightCondition; token: string } | null {
  const indoor = INDOOR_RE.test(text);
  for (const rule of TEXT_RULES) {
    const match = rule.re.exec(text);
    if (match) return { condition: indoor ? rule.indoor : rule.outdoor, token: match[0] };
  }
  return null;
}

// Nearest condition when there is no token to go on (empty, emoji, free text).
function fallbackCondition(text: string): LightCondition {
  return INDOOR_RE.test(text) ? NO_TOKEN_INDOOR : NO_TOKEN_OUTDOOR;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// ─── Gear ─────────────────────────────────────────────────────────────────────

const DEFAULT_BODY: BodyProfile = {
  label: "unknown",
  cropFactor: null,
  ibisStops: null,
  isoBase: 100,
  isoMode: "auto",
  isoValue: null,
  isoMax: null,
};

const UNKNOWN_LENS: LensProfile = {
  label: "unknown",
  focalMinMm: null,
  focalMaxMm: null,
  aperWide: null,
  aperTele: null,
  stabilised: null,
  stabStops: null,
  confidence: "unknown",
};

// Normal field of view, as a full-frame focal length.
const NORMAL_FOCAL_FF_MM = 50;

function isGearProfile(p: GearProfile | CameraProfile): p is GearProfile {
  return typeof p.body === "object" && p.body !== null;
}

// The legacy free-text profile is parsed the same way the stored lens rows are.
function toGear(profile: GearProfile | CameraProfile | null): GearProfile {
  if (!profile) return { body: DEFAULT_BODY, lenses: [] };
  if (isGearProfile(profile)) return profile;
  return {
    body: { ...DEFAULT_BODY, label: profile.body ?? DEFAULT_BODY.label },
    lenses: (profile.lenses ?? [])
      .filter((l) => typeof l === "string" && l.trim() !== "")
      .map(parseLensString),
  };
}

// A lens note that ends "— aperture shown as the widest your lens allows."
// only when the solve really returns no aperture. The anchored solve gives an
// unknown lens a number almost always, and a line promising "widest" next to
// f/4 would contradict the card.
type LensNote = { text: string; widestSuffix: boolean };

function lensNoteText(note: LensNote, apertureShownAsWidest: boolean): string {
  return note.widestSuffix && apertureShownAsWidest
    ? `${note.text} — aperture shown as the ${WIDEST_APERTURE_LABEL}.`
    : `${note.text}.`;
}

function chooseLens(
  gear: GearProfile,
  statedFocal: number | null,
  // Full-frame focal length to assume when none is stated.
  assumedFocalFfMm: number = NORMAL_FOCAL_FF_MM
): { lens: LensProfile; focalMm: number; assumptions: LensNote[] } {
  const { body, lenses } = gear;
  const assumptions: LensNote[] = [];
  const assumedFocal = Math.round(assumedFocalFfMm / (body.cropFactor ?? 1));

  if (statedFocal !== null) {
    const covering = lenses.filter(
      (l) =>
        l.focalMinMm !== null &&
        l.focalMaxMm !== null &&
        statedFocal >= l.focalMinMm &&
        statedFocal <= l.focalMaxMm
    );
    if (covering.length > 0) {
      // Widest aperture at this focal length; unknown apertures sort last.
      const ranked = [...covering].sort(
        (a, b) =>
          (apertureAtFocal(a, statedFocal) ?? Infinity) - (apertureAtFocal(b, statedFocal) ?? Infinity)
      );
      const lens = ranked[0];
      if (apertureAtFocal(lens, statedFocal) === null) {
        assumptions.push({ text: `Couldn't read the aperture of "${lens.label}"`, widestSuffix: true });
      }
      return { lens, focalMm: statedFocal, assumptions };
    }
    assumptions.push({
      text:
        lenses.length === 0
          ? "No lens in your camera profile"
          : `None of your lenses is known to cover ${statedFocal}mm`,
      widestSuffix: true,
    });
    return { lens: UNKNOWN_LENS, focalMm: statedFocal, assumptions };
  }

  if (lenses.length === 0) {
    assumptions.push({ text: `Assumed ${assumedFocal}mm (focal length not specified)`, widestSuffix: false });
    assumptions.push({ text: "No lens in your camera profile", widestSuffix: true });
    return { lens: UNKNOWN_LENS, focalMm: assumedFocal, assumptions };
  }

  const lens = lenses.find((l) => l.focalMinMm !== null && l.focalMaxMm !== null) ?? lenses[0];
  const focalMm =
    lens.focalMinMm !== null && lens.focalMaxMm !== null
      ? Math.min(Math.max(assumedFocal, lens.focalMinMm), lens.focalMaxMm)
      : assumedFocal;
  assumptions.push({ text: `Assumed ${focalMm}mm on your ${lens.label} (focal length not specified)`, widestSuffix: false });
  if (apertureAtFocal(lens, focalMm) === null) {
    assumptions.push({ text: `Couldn't read the aperture of "${lens.label}"`, widestSuffix: true });
  }
  return { lens, focalMm, assumptions };
}

// ─── Result assembly ──────────────────────────────────────────────────────────

const DEFAULTED_ASSUMPTION_TEXT: Record<string, string> = {
  motion: "Assumed subject is stationary (movement not specified).",
  support: "Assumed handheld (support not specified).",
  white_balance: "Assumed auto white balance (lighting colour not specified).",
};

const DEEP_SKY_TRIPOD_ASSUMPTION = "Assumed a tripod. Handheld won't work for the night sky.";

function shortfallLine(
  stops: number,
  body: BodyProfile,
  iso: number,
  aperture: number | null,
  floorS: number
): string {
  let cause: string;
  if (body.isoMode === "locked") {
    cause = `your locked ISO (ISO ${iso})`;
  } else if (body.isoMode === "capped" && body.isoMax !== null) {
    cause = `your ISO cap (ISO ${iso})`;
  } else {
    cause = `the ISO ceiling (ISO ${Math.min(iso, effectiveIsoCeiling(body))})`;
  }
  const lensPart = aperture !== null ? ` and the lens aperture limit (${formatAperture(aperture)})` : "";
  return `Still ${stops.toFixed(1)} stops underexposed — limited by ${cause}${lensPart}, with the shutter at its ${describeShutter(floorS)} floor.`;
}

export function apertureUnverifiedLine(aperture: number): string {
  return `We couldn't confirm your lens opens to ${formatAperture(aperture)}. If it doesn't, use its widest setting and raise ISO to match.`;
}

export function focalUnverifiedLine(focalFfMm: number): string {
  return `Focal length unverified — the star-trail limit assumes ${focalFfMm}mm full-frame equivalent. If yours is longer, use a shorter shutter: 500 ÷ your full-frame focal length, in seconds.`;
}

function starTrailLine(shutterS: number, focalMm: number, cropFactor: number): string {
  return `Shutter capped at ${describeShutter(shutterS)} (${starTrailReason(focalMm, cropFactor)}) — stars may look slightly elongated at 100% on high-res sensors.`;
}

// Whether a photo with a measured EV is of the moon itself:
//   1. the chip: moon_subject says yes; any other chip says no, and stands
//   2. otherwise the model's condition. Today's prompt never asks for one when
//      EXIF is present, so this can't fire yet; it is ready for the classifier
//      change.
// Text is never read here. "moonrise over the bay" or a bare "moon" can name a
// landscape as easily as the disc, and on a measured photo that guess would
// throw away real metering for a black frame. Inferred from text, moon_subject
// only fills in when there is no measured EV (getSettings, tier 3).
function moonOnMeasuredPhoto(
  chip: LightCondition | null,
  modelCondition: LightCondition | null
): boolean {
  if (chip !== null) return chip === "moon_subject";
  return modelCondition === "moon_subject";
}

// Where the solve's aperture anchor comes from:
//   a. the moon_subject light condition → "moon", and nothing else reaches it
//   b. otherwise the classifier's shot_type, mapped by presetFromShotType
//   c. neither → no preset; the user's preferred aperture holds
// lightCondition is the condition whose EV the solve actually runs on. A
// measured (EXIF) EV normally has none: a stated condition loses to the
// photo's own metering. moon_subject from the CHIP is the one exception
// (getSettings, moonOnMeasuredPhoto); moon_subject read from text does not
// override a measured EV. When someone picks the moon chip, the EXIF EV is
// either already about EV 15 (the camera metered the disc) or reads 2–4 stops
// too dark (a dark-sky meter averaged in the black around it, and its exposure
// blows the disc out), so overriding it with EV 15 and the moon preset never
// makes the answer worse.
function presetFor(
  lightCondition: LightCondition | null,
  classifierPreset: AperturePreset | null
): AperturePreset | undefined {
  if (lightCondition === "moon_subject") return "moon";
  return classifierPreset ?? undefined;
}

function solveAndFormat(args: {
  scene: ClassifiedScene;
  sceneEv: number;
  lightCondition: LightCondition | null;
  intent: BrightnessIntent;
  gear: GearProfile;
  lightAssumptions: string[];
}): OrchestrateResult {
  const { scene, sceneEv, lightCondition, intent, gear, lightAssumptions } = args;
  const { body } = gear;
  const preset = presetFor(lightCondition, scene.shot_preset);
  const deepSky = preset === "deep_sky";
  const { lens, focalMm, assumptions: lensNotes } = chooseLens(
    gear,
    scene.focal_length_mm,
    deepSky ? DEEP_SKY_ASSUMED_FOCAL_FF_MM : undefined
  );
  const cropFactor = body.cropFactor ?? 1;
  // The classifier returns "handheld" both when it was stated and when nothing
  // was; only the second lists "support" in defaulted. Stated handheld stands.
  const assumeTripod = deepSky && scene.defaulted.includes("support");
  const support: Support = assumeTripod ? "tripod" : scene.support;

  // Intent is applied once, inside the solve (anchored.ts, step a): sceneEv
  // goes in untouched and nothing here or in rounding shifts it again.
  const raw = solveExposure(
    {
      sceneEv,
      intent,
      focalMm,
      body,
      lens,
      motion: scene.motion,
      support,
    },
    {
      style: resolveShootingStyle(gear, body),
      preset,
      // No condition behind the EV means the photo's own metering is.
      sceneEvMeasured: lightCondition === null,
    }
  );
  // Rounded BEFORE anything reaches the response: the user dials camera steps.
  const isoCeiling = effectiveIsoCeiling(body);
  const rounded = roundToCameraSteps(raw, isoCeiling);

  const assumptions: string[] = [...lightAssumptions];
  for (const field of scene.defaulted) {
    const text =
      field === "support" && assumeTripod
        ? DEEP_SKY_TRIPOD_ASSUMPTION
        : DEFAULTED_ASSUMPTION_TEXT[field];
    if (text) assumptions.push(text);
  }
  assumptions.push(...lensNotes.map((note) => lensNoteText(note, rounded.aperture === null)));
  if (deepSky && scene.focal_length_mm === null) {
    assumptions.push(focalUnverifiedLine(Math.round(focalMm * cropFactor)));
  }
  if (body.cropFactor === null) {
    assumptions.push("Assumed a full-frame sensor (crop factor not set in your camera profile).");
  }
  if (support === "handheld" && lens !== UNKNOWN_LENS && lens.stabilised === null && !body.ibisStops) {
    assumptions.push(`Stabilisation of "${lens.label}" unknown — assumed none for the shutter floor.`);
  }

  // Only when the star-trail limit is what stopped the shutter: not handheld,
  // where a faster floor did, nor under a sky bright enough to need less.
  if (raw.floor.setBy === "star_trail" && rounded.shutterS === raw.floor.floorS) {
    assumptions.push(starTrailLine(rounded.shutterS, focalMm, cropFactor));
  }

  // A raw shortfall is a real limit, and so is light the ISO ceiling refuses to
  // give. The anchored solve caps ISO at max(isoBase, effectiveIsoCeiling), so
  // it has normally counted that cost already — but a body whose isoBase sits
  // above its ceiling starts the solve above the ceiling the clamp enforces,
  // and can report no shortfall at an ISO the clamp then takes back. Rounding alone
  // can open a sliver of a gap (a too-bright scene's shutter snapping faster),
  // which is not a limit and must not be reported as one.
  const clampedByIsoCeiling = raw.iso > isoCeiling * (1 + 1e-9);
  const shortfallStops =
    raw.shortfallStops > 0 || clampedByIsoCeiling ? rounded.shortfallStops : 0;
  if (shortfallStops >= 0.05) {
    // Only a lens we know has a limit to blame; an unknown lens's aperture is
    // an assumption, and the escalations below already say so.
    const lensLimitKnown = apertureAtFocal(lens, focalMm) !== null;
    assumptions.push(
      shortfallLine(
        shortfallStops,
        body,
        rounded.iso,
        lensLimitKnown ? rounded.aperture : null,
        rounded.shutterS
      )
    );
  }

  // Why an anchor moved, in the solver's own words.
  assumptions.push(...(raw.escalations ?? []));
  if (raw.apertureUnverified && rounded.aperture !== null) {
    assumptions.push(apertureUnverifiedLine(rounded.aperture));
  }

  const colorTemp = WB_COLOR_TEMP[scene.white_balance];

  return {
    status: "ok",
    iso: rounded.iso,
    aperture: rounded.aperture === null ? null : formatAperture(rounded.aperture),
    shutter_speed: formatShutter(rounded.shutterS),
    white_balance: scene.white_balance,
    color_temperature: colorTemp !== null ? `${colorTemp}K` : null,
    assumptions,
    warnings: scene.highlight_risk ? [HIGHLIGHT_WARNING] : [],
    scene_summary: scene.scene_summary,
    floorExplain: rounded.floor.explain,
    shortfallStops: shortfallStops >= 0.05 ? round1(shortfallStops) : 0,
  };
}

export async function getSettings(
  conditions: string,
  camera_profile: GearProfile | CameraProfile | null = null,
  prior_context: PriorContext | null = null,
  options: GetSettingsOptions = {}
): Promise<OrchestrateResult> {
  const image = options.image ?? null;
  const intent = options.intent ?? "natural";
  const clarificationUsed = options.clarificationUsed === true;

  let raw: string;
  try {
    raw = await callClassifier(conditions, prior_context, image);
  } catch (err) {
    console.error("Classifier API error:", err);
    // Only 429/503/529 (rate-limit/overloaded) count as "busy" — a plain 500,
    // a network error, or anything else stays the generic error path.
    if (
      err instanceof APIError &&
      err.status !== undefined &&
      [429, 503, 529].includes(err.status)
    ) {
      return { status: "service_busy" };
    }
    return { status: "error", message: "Failed to reach the classification service." };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error("Classifier returned invalid JSON:", err);
    return {
      status: "error",
      message: "Received an invalid response from the classification service.",
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    console.error("Classifier response is not an object:", parsed);
    return { status: "error", message: "Received an unexpected response shape." };
  }

  const obj = parsed as Record<string, unknown>;

  if (obj["status"] === "invalid_input") {
    const message =
      typeof obj["message"] === "string"
        ? obj["message"]
        : "Input not recognized as a photography scene.";
    return { status: "invalid_input", message };
  }

  let scene: ClassifiedScene;
  if (obj["status"] === "ok") {
    const validated = validateOkScene(obj);
    if (!validated) {
      console.error("Classifier ok response failed validation:", obj);
      return { status: "error", message: "Received an invalid scene classification." };
    }
    scene = validated;
  } else if (obj["status"] === "clarification_required") {
    scene = { ...UNSPECIFIED_SCENE };
  } else {
    console.error("Unexpected classifier status:", obj["status"]);
    return { status: "error", message: "Received an unrecognized response status." };
  }

  // scene.exposure_bias_stops is deliberately never read: metering correction
  // is folded into scene_ev, and BrightnessIntent is the only creative bias.
  const resolution = resolveSceneEv({
    exif: image?.exif ?? null,
    verdict: image ? scene.subject_exposure_verdict : null,
    histogram: image?.histogram ?? null,
    hdrSuspect: image?.rawExifFlags.hdrSuspect ?? false,
    // The model's condition is only asked for on a photo without EXIF; text
    // requests never take light from the model.
    condition: image ? scene.condition : null,
  });

  // The solver takes a number. A photo's resolved EV goes in unmodified; every
  // condition-based path reads LIGHT_CONDITION_EV.
  const lightAssumptions: string[] = [];
  let sceneEv: number;
  // The condition sceneEv was read from; null when it was measured.
  let lightCondition: LightCondition | null = null;
  const moon =
    resolution.tier === 1 && resolution.scene_ev !== null
      ? moonOnMeasuredPhoto(options.condition ?? null, scene.condition)
      : false;

  if (moon) {
    // See presetFor: the moon chip's EV and preset beat the photo's metering.
    sceneEv = LIGHT_CONDITION_EV.moon_subject;
    lightCondition = "moon_subject";
  } else if (resolution.tier === 1 && resolution.scene_ev !== null) {
    sceneEv = resolution.scene_ev;
    if (resolution.assumption) lightAssumptions.push(resolution.assumption);
    // Measured, not the moon chip (that took the branch above), and the model
    // sees the moon: suggest the chip, leave the settings as metered. Not when
    // the user picked Moonlight: a photo they call moonlit that the model calls
    // the moon is the mislabel case (a moonlit landscape), and the hint would
    // steer them to resubmit as "The moon itself" and get a black frame. Their
    // explicit choice wins. Every other chip keeps the hint.
    if (scene.shot_type_moon && options.condition !== "night_moonlit") {
      lightAssumptions.push(MOON_CHIP_HINT);
    }
  } else if (options.condition) {
    // Stated by the user: taken as-is, no assumption line.
    sceneEv = LIGHT_CONDITION_EV[options.condition];
    lightCondition = options.condition;
  } else if (resolution.tier === 2 && resolution.scene_ev !== null) {
    sceneEv = resolution.scene_ev;
    lightCondition = scene.condition;
    if (resolution.assumption) lightAssumptions.push(resolution.assumption);
  } else {
    // Tier 3: nothing measured or estimated.
    let condition: LightCondition;
    const inferred = inferConditionFromText(conditions);
    if (inferred) {
      condition = inferred.condition;
      lightAssumptions.push(
        `Light read as ${CONDITION_LABEL[condition]} from "${inferred.token}".`
      );
    } else if (!clarificationUsed && scene.shot_preset !== "deep_sky") {
      // The deep sky brings its own EV (below), so there is nothing to ask.
      return { status: "clarification_required", question: CLARIFICATION_QUESTION };
    } else {
      condition = fallbackCondition(conditions);
      lightAssumptions.push(
        `No light level given, so assumed ${CONDITION_LABEL[condition]} — pick a light condition for exact settings.`
      );
    }
    sceneEv = LIGHT_CONDITION_EV[condition];
    lightCondition = condition;
  }
  // The solver swaps in the preset's EV here (PRESET_SCENE_EV); say so in place
  // of the light it replaced. A measured EV has no lightCondition and is kept.
  if (lightCondition !== null && presetFor(lightCondition, scene.shot_preset) === "deep_sky") {
    lightAssumptions.length = 0;
    lightAssumptions.push(DEEP_SKY_LIGHT_LINE);
  }
  scene.scene_ev = sceneEv;

  return solveAndFormat({
    scene,
    sceneEv,
    lightCondition,
    intent,
    gear: toGear(camera_profile),
    lightAssumptions,
  });
}
