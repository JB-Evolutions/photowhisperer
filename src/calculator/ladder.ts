import type { ExposureSolution } from "../lib/contract/types";
import { solveAnchored, type AnchoredOpts } from "./anchored";

// Entry point for the exposure solve. Validates sceneEv, then hands off to the
// anchored solve in anchored.ts (aperture and ISO are the user's choices,
// shutter the consequence).
//
// shutterS and iso are exact solved values, not snapped to a camera's
// third-stop scale; roundToCameraSteps in round.ts snaps them for display.
//
// sceneEv is the scene's EV at ISO 100, resolved by the caller: a text
// request passes LIGHT_CONDITION_EV[condition], a photo passes
// resolveSceneEv()'s scene_ev as-is. It is never bucketed here.
export function solveExposure(
  args: Parameters<typeof solveAnchored>[0],
  opts: AnchoredOpts
): ExposureSolution {
  const { sceneEv } = args;
  if (!Number.isFinite(sceneEv)) {
    throw new RangeError(`solveExposure: sceneEv must be a finite number, got ${sceneEv}`);
  }
  return solveAnchored(args, opts);
}
