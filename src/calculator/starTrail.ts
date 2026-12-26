import type { ShutterFloor } from "../lib/contract/types";
import { STAR_TRAIL_RULE, TRIPOD_LONG_EXPOSURE_LIMIT_S } from "./constants";
import { cameraShutterAtOrBelow } from "./round";
import { describeShutter } from "./shutterFloor";

// The 500 rule before the 30s limit and before rounding: how long the sky can
// be exposed before the Earth's rotation draws stars into lines.
function starTrailRuleS(focalMm: number, cropFactor: number): number {
  return STAR_TRAIL_RULE / (focalMm * cropFactor);
}

// min(30s, 500 / full-frame-equivalent focal length), rounded DOWN to a
// shutter speed the camera has. Never up: up is past the limit.
export function starTrailMaxShutterS(focalMm: number, cropFactor: number): number {
  return cameraShutterAtOrBelow(
    Math.min(TRIPOD_LONG_EXPOSURE_LIMIT_S, starTrailRuleS(focalMm, cropFactor))
  );
}

// Why the shutter stops where it does, e.g. "500 rule, 24mm". On a lens wide
// enough that the rule allows more than 30s, the camera is the limit instead.
export function starTrailReason(focalMm: number, cropFactor: number): string {
  const lens = `${focalMm}mm${cropFactor !== 1 ? ` on a ${cropFactor}× crop body` : ""}`;
  const ruleS = starTrailRuleS(focalMm, cropFactor);
  return ruleS > TRIPOD_LONG_EXPOSURE_LIMIT_S
    ? `camera limit; the 500 rule allows ${Math.floor(ruleS)}s at ${lens}`
    : `500 rule, ${lens}`;
}

// Tightens a floor to the star-trail limit. A floor that is already faster
// (handheld, or a moving subject) stands: the limit only ever shortens the
// exposure.
export function withStarTrailLimit(
  floor: ShutterFloor,
  focalMm: number,
  cropFactor: number
): ShutterFloor {
  const maxS = starTrailMaxShutterS(focalMm, cropFactor);
  if (floor.floorS < maxS) return floor;
  return {
    floorS: maxS,
    setBy: "star_trail",
    explain: `${describeShutter(maxS)} at most, to keep stars from trailing (${starTrailReason(focalMm, cropFactor)})`,
  };
}
