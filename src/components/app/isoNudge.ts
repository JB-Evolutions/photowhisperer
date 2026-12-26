// The ±1 stop brightness nudge on the ISO cube. Pure helpers, no DOM. It moves
// ISO alone — aperture and shutter keep their solved values — so the camera's
// base ISO and the user's ceiling are the only limits it can run into.
import { DEFAULT_ISO_BASE } from "@/app/onboarding/camera/profileDraft";
import { CAMERA_ISO_STEPS } from "@/calculator/constants";
import { DEFAULT_ISO_CEILING, effectiveIsoCeiling, type BodyProfile } from "@/lib/contract/types";

export const NUDGE_STOPS = [-1, 0, 1] as const;
export type NudgeStops = (typeof NUDGE_STOPS)[number];

const STEPS_PER_STOP = 3;

// ISO `stops` whole stops from `iso` on the camera's third-stop scale, or null
// when the scale doesn't reach that far. A user's cap or locked value can sit
// between two steps (ISO 3000), so the count starts from the nearest one.
export function nudgedIso(iso: number, stops: NudgeStops): number | null {
  if (stops === 0) return iso;
  const distance = (step: number) => Math.abs(Math.log2(step / iso));
  const nearest = CAMERA_ISO_STEPS.reduce((a, b) => (distance(b) < distance(a) ? b : a));
  // Further than one step away: iso is off the end of the scale.
  if (distance(nearest) > 1 / STEPS_PER_STOP) return null;
  return CAMERA_ISO_STEPS[CAMERA_ISO_STEPS.indexOf(nearest) + stops * STEPS_PER_STOP] ?? null;
}

// Why the nudge can't move one more stop in `direction` from where it is, as
// the button's label and the cube's caption, or null when it can. body null: the profile is missing or
// not loaded, so the defaults the solve would use apply.
export function nudgeBlockedReason(
  iso: number,
  nudgeStops: NudgeStops,
  direction: 1 | -1,
  body: BodyProfile | null,
): string | null {
  if (body?.isoMode === "locked") return "ISO is locked in your camera settings";

  const brighter = direction === 1;
  const word = brighter ? "brighter" : "darker";
  const ceiling = body ? effectiveIsoCeiling(body) : DEFAULT_ISO_CEILING;
  const limit = brighter ? ceiling : (body?.isoBase ?? DEFAULT_ISO_BASE);
  const limitText = `${brighter ? "ISO ceiling" : "base ISO"} (${limit})`;
  const past = (value: number) => (brighter ? value > limit : value < limit);

  const current = nudgedIso(iso, nudgeStops) ?? iso;
  if (current === limit) return `At ${limitText}`;
  if (past(current)) return `${brighter ? "Above" : "Below"} ${limitText}`;

  const next = NUDGE_STOPS.find((stops) => stops === nudgeStops + direction);
  if (next === undefined) return `Already one stop ${word}`;
  const target = nudgedIso(iso, next);
  if (target === null) return `No standard ISO one stop ${word}`;
  if (past(target)) return `Within a stop of ${limitText}`;
  return null;
}
