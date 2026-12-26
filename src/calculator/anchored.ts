import {
  APERTURE_NARROWEST_F,
  APERTURE_PRESET_F,
  effectiveIsoCeiling,
  INTENT_STOPS,
  PRESET_SCENE_EV,
  SHUTTER_FASTEST_S,
  type AperturePreset,
  type BodyProfile,
  type BrightnessIntent,
  type ExposureSolution,
  type LensProfile,
  type ShootingStyle,
  type SubjectMotion,
  type Support,
} from "../lib/contract/types";
import { apertureAtFocal } from "../lib/lens/parse";
import { UNKNOWN_LENS_NOTIONAL_APERTURE } from "./constants";
import { formatAperture } from "./format";
import { computeShutterFloor, describeShutter } from "./shutterFloor";
import { withStarTrailLimit } from "./starTrail";

const EPSILON = 1e-9;

// Narrow enough that any interchangeable lens reaches it. An unknown lens's
// aperture at or past this is safe to state; anything wider is flagged.
const ANY_LENS_REACHES_F = 8;

// The highest ISO the anchored solve may ride to for this body. Delegates to
// the contract's effectiveIsoCeiling so the solve and roundToCameraSteps (whose
// callers pass effectiveIsoCeiling) can never disagree about the ceiling:
//   locked → body.isoValue
//   capped → body.isoMax ?? ISO_CEILING_DEFAULT
//   auto   → ISO_CEILING_DEFAULT (a lower isoMax carried on an auto body
//            still wins — it is a real limit the user stated)
// and never below body.isoBase, so a base ISO can't sit above its own ceiling.
export function resolveIsoCeiling(body: BodyProfile): number {
  return Math.max(body.isoBase, effectiveIsoCeiling(body));
}

export type AnchoredOpts = {
  style: ShootingStyle;
  preset?: AperturePreset;
  // sceneEv came from a photo's own metering. A preset's EV is a stand-in for
  // light nobody measured, so it doesn't replace one that was.
  sceneEvMeasured?: boolean;
};

type SolveArgs = {
  sceneEv: number;
  intent: BrightnessIntent;
  focalMm: number;
  body: BodyProfile;
  lens: LensProfile;
  motion: SubjectMotion;
  support: Support;
};

// Trace text rounds an f-number narrower to one decimal so it never reads
// wider than the lens reaches (same rule as ladder.ts).
function fText(fNumber: number): string {
  return formatAperture(Math.ceil(Number((fNumber * 10).toFixed(6))) / 10);
}

function isoText(iso: number): string {
  return String(Math.ceil(iso - EPSILON));
}

// Aperture and ISO are the user's choices; shutter is the consequence.
//
// The solve starts from the anchors (preset or preferred aperture, preferred
// ISO), works out the shutter they need, and only moves an anchor when that
// shutter falls outside [SHUTTER_FASTEST_S, floor]. Each rung stops the
// moment the target exposure is reached; rungs that leave the user's band
// push a user-facing reason into escalations. The floor is never breached:
// whatever light is still missing is shortfallStops.
//
// Exposure: t = N² × 100 / (2^EV × ISO). Opening N → N' gains 2·log2(N/N')
// stops; raising ISO I → I' gains log2(I'/I).
export function solveAnchored(args: SolveArgs, opts: AnchoredOpts): ExposureSolution {
  const { intent, focalMm, body, lens } = args;
  const { style, preset, sceneEvMeasured = false } = opts;
  const ladderTrace: string[] = [];
  const escalations: string[] = [];

  // a. Target, fixed before the solve. A preset with its own subject EV (the
  //    moon, the deep sky) replaces an ambient scene EV that wasn't measured.
  //    Intent is applied here and never revisited, so moody can't explain
  //    away a shortfall.
  const presetEv = preset !== undefined && !sceneEvMeasured ? PRESET_SCENE_EV[preset] : undefined;
  const baseEv = presetEv ?? args.sceneEv;
  const targetEv = baseEv - INTENT_STOPS[intent];

  // b. Aperture anchor. null means only "widest your lens allows". An unknown
  //    lens gets UNKNOWN_LENS_NOTIONAL_APERTURE as its wide limit and the
  //    aperture is still returned as a number: every lens reaches
  //    APERTURE_NARROWEST_F, so stopping down is always safe, and opening is
  //    capped at the notional limit. The one null left is a "widest" preset
  //    (deep_sky) on an unknown lens — no number can honestly name it — and
  //    that case does its maths at the notional aperture with no aperture
  //    rungs.
  const lensLimit = apertureAtFocal(lens, focalMm);
  const lensKnown = lensLimit != null;
  const wideLimit = lensLimit ?? UNKNOWN_LENS_NOTIONAL_APERTURE;
  const requested = preset !== undefined ? APERTURE_PRESET_F[preset] : style.aperturePreferred;
  const widestUnknown = !lensKnown && requested === "widest";
  const apertureMovable = !widestUnknown;
  let aperture: number;
  if (widestUnknown) {
    aperture = UNKNOWN_LENS_NOTIONAL_APERTURE;
    ladderTrace.push(
      `Lens unknown: widest your lens allows, solved at ${formatAperture(UNKNOWN_LENS_NOTIONAL_APERTURE)} for the maths`
    );
  } else {
    const wanted = requested === "widest" ? wideLimit : requested;
    aperture = Math.min(Math.max(wanted, wideLimit), APERTURE_NARROWEST_F);
    if (aperture !== wanted) {
      ladderTrace.push(
        lensKnown
          ? `Aperture: ${fText(wanted)} is outside what your lens does at ${focalMm}mm, starting from ${fText(aperture)}`
          : `Aperture: lens unknown, so ${fText(wanted)} is clamped to an assumed ${fText(aperture)}`
      );
    }
  }
  const apertureStart = aperture;

  // c. ISO anchor and ceiling.
  const locked = body.isoMode === "locked";
  const ceiling = resolveIsoCeiling(body);
  let iso = locked
    ? (body.isoValue ?? body.isoBase)
    : Math.min(Math.max(style.isoPreferred, body.isoBase), ceiling);
  const isoStart = iso;
  const softMax = Math.max(iso, Math.min(style.isoSoftMax, ceiling));

  // d. Shutter is the consequence of the anchors. Stars move, so deep_sky also
  //    stops at the 500 rule. That makes its order: widest aperture, shutter up
  //    to the limit, ISO up to the ceiling, then a shortfall.
  const baseFloor = computeShutterFloor(args, style);
  const floor =
    preset === "deep_sky" ? withStarTrailLimit(baseFloor, focalMm, body.cropFactor ?? 1) : baseFloor;
  const shutterFor = () => ((aperture * aperture) / 2 ** targetEv) * (100 / iso);
  const neededS = shutterFor();

  let shutterS: number;
  let shortfallStops = 0;

  // Opens aperture toward `target` to recover up to `deficit` stops; returns
  // the stops actually recovered.
  const openTo = (target: number, deficit: number): number => {
    if (!apertureMovable || deficit <= EPSILON || aperture <= target * (1 + EPSILON)) return 0;
    const span = 2 * Math.log2(aperture / target);
    const take = Math.min(deficit, span);
    // Land exactly on the target when the rung is used up, not a float hair off it.
    aperture = take >= span - EPSILON ? target : aperture / 2 ** (take / 2);
    return take;
  };
  const closeTo = (target: number, excess: number): number => {
    if (!apertureMovable || excess <= EPSILON || aperture >= target * (1 - EPSILON)) return 0;
    const span = 2 * Math.log2(target / aperture);
    const take = Math.min(excess, span);
    aperture = take >= span - EPSILON ? target : aperture * 2 ** (take / 2);
    return take;
  };
  const raiseIsoTo = (target: number, deficit: number): number => {
    if (locked || deficit <= EPSILON || iso >= target * (1 - EPSILON)) return 0;
    const span = Math.log2(target / iso);
    const take = Math.min(deficit, span);
    iso = take >= span - EPSILON ? target : iso * 2 ** take;
    return take;
  };
  const lowerIsoTo = (target: number, excess: number): number => {
    if (locked || excess <= EPSILON || iso <= target * (1 + EPSILON)) return 0;
    const span = Math.log2(iso / target);
    const take = Math.min(excess, span);
    iso = take >= span - EPSILON ? target : iso / 2 ** take;
    return take;
  };

  if (neededS > floor.floorS * (1 + EPSILON)) {
    // e. Too little light. Shutter sits on the floor; anchors give way.
    shutterS = floor.floorS;
    let deficit = Math.log2(neededS / floor.floorS);
    ladderTrace.push(
      `Shutter: ${describeShutter(neededS)} needed at ${fText(apertureStart)}, ISO ${isoText(isoStart)}; held at the ${describeShutter(floor.floorS)} floor`
    );

    // Set right after the last open rung: light was still missing with the
    // aperture at its wide limit, so a wider lens would have opened further.
    let wantedWider = false;
    const openStep = (target: number, escalate: string | null) => {
      const from = aperture;
      const took = openTo(target, deficit);
      if (took <= 0) return;
      deficit -= took;
      ladderTrace.push(`Aperture: opened ${fText(from)} → ${fText(aperture)}`);
      if (escalate) escalations.push(escalate.replace("{to}", fText(aperture)));
    };
    const isoStep = (target: number, escalate: string | null) => {
      const from = iso;
      const took = raiseIsoTo(target, deficit);
      if (took <= 0) return;
      deficit -= took;
      ladderTrace.push(`ISO: raised ${isoText(from)} → ${isoText(iso)}`);
      if (escalate) escalations.push(escalate.replace("{to}", isoText(iso)));
    };

    if (preset === undefined) {
      openStep(Math.max(style.apertureBandWide, wideLimit), null);
      openStep(
        wideLimit,
        `Opened past ${fText(style.apertureBandWide)} to {to} — too dark to stay in your usual aperture range`
      );
      wantedWider = deficit > EPSILON;
      isoStep(softMax, null);
      isoStep(
        ceiling,
        `ISO raised past ${isoText(softMax)} to {to} — not enough light even with the aperture wide open; expect visible noise`
      );
    } else {
      isoStep(softMax, null);
      openStep(
        wideLimit,
        `Opened from the ${preset} preset's ${fText(apertureStart)} to {to} — too dark to hold it at this shutter speed`
      );
      wantedWider = deficit > EPSILON;
      isoStep(
        ceiling,
        `ISO raised past ${isoText(softMax)} to {to} — not enough light even with the aperture opened; expect visible noise`
      );
    }

    // The open rungs stop at the notional limit for an unknown lens; the
    // user may own something faster and should know it buys back ISO.
    if (!lensKnown && apertureMovable && wantedWider) {
      const n = fText(UNKNOWN_LENS_NOTIONAL_APERTURE);
      escalations.push(
        iso > isoStart * (1 + EPSILON)
          ? `Your lens is unknown, so ${n} is assumed — if it opens wider than ${n}, open it up and lower ISO by the same number of stops`
          : `Your lens is unknown, so ${n} is assumed — if it opens wider than ${n}, open it up to win back the missing light`
      );
    }

    if (deficit > EPSILON) {
      shortfallStops = deficit;
      ladderTrace.push(`Still ${deficit.toFixed(1)} stops short at the floor`);
    }
  } else if (neededS < SHUTTER_FASTEST_S * (1 - EPSILON)) {
    // f. Too much light. Shutter sits at the fastest; anchors give way.
    shutterS = SHUTTER_FASTEST_S;
    let excess = Math.log2(SHUTTER_FASTEST_S / neededS);
    ladderTrace.push(
      `Shutter: ${describeShutter(neededS)} needed at ${fText(apertureStart)}, ISO ${isoText(isoStart)}; held at the ${describeShutter(SHUTTER_FASTEST_S)} limit`
    );

    const isoFrom = iso;
    const isoTook = lowerIsoTo(body.isoBase, excess);
    if (isoTook > 0) {
      excess -= isoTook;
      ladderTrace.push(`ISO: lowered ${isoText(isoFrom)} → ${isoText(iso)}`);
    }

    const closeStep = (target: number, escalate: string | null) => {
      const from = aperture;
      const took = closeTo(target, excess);
      if (took <= 0) return;
      excess -= took;
      ladderTrace.push(`Aperture: stopped down ${fText(from)} → ${fText(aperture)}`);
      if (escalate) escalations.push(escalate.replace("{from}", fText(from)).replace("{to}", fText(aperture)));
    };

    closeStep(
      Math.min(Math.max(aperture, style.apertureBandNarrow), APERTURE_NARROWEST_F),
      preset === undefined
        ? null
        : `Stopped down from the ${preset} preset's {from} to {to} — too bright for ${describeShutter(SHUTTER_FASTEST_S)}`
    );
    closeStep(
      APERTURE_NARROWEST_F,
      preset === undefined
        ? `Stopped down past ${fText(style.apertureBandNarrow)} to {to} — too bright to stay in your usual aperture range`
        : `Stopped down from the ${preset} preset's {from} to {to} — too bright for ${describeShutter(SHUTTER_FASTEST_S)}`
    );

    if (excess > EPSILON) {
      ladderTrace.push(`Still ${excess.toFixed(1)} stops too bright at ${describeShutter(SHUTTER_FASTEST_S)}`);
      escalations.push(
        apertureMovable
          ? `About ${excess.toFixed(1)} stops too bright even at ${describeShutter(SHUTTER_FASTEST_S)} and ${fText(aperture)} — an ND filter would fix it`
          : `About ${excess.toFixed(1)} stops too bright at ${describeShutter(SHUTTER_FASTEST_S)} and ${formatAperture(UNKNOWN_LENS_NOTIONAL_APERTURE)} — stop down by that much, or use an ND filter`
      );
    }
  } else {
    shutterS = neededS;
    ladderTrace.push(
      `Shutter: ${describeShutter(neededS)} at ${fText(apertureStart)}, ISO ${isoText(isoStart)}, within the ${describeShutter(floor.floorS)} floor`
    );
  }

  return {
    aperture: widestUnknown ? null : aperture,
    shutterS,
    iso,
    shortfallStops,
    floor,
    ladderTrace,
    anchorsHeld: {
      aperture: Math.abs(aperture - apertureStart) <= EPSILON * apertureStart,
      iso: Math.abs(iso - isoStart) <= EPSILON * isoStart,
    },
    escalations,
    // Only for a lens we can't check, and only where the number is wide
    // enough that the lens might not reach it (f/8 and narrower: any lens).
    ...(!lensKnown && !widestUnknown && aperture < ANY_LENS_REACHES_F ? { apertureUnverified: true as const } : {}),
  };
}
