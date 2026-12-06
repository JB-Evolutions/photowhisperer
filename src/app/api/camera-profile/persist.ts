// Storage for the structured camera profile. Split out of ./structured so that
// file stays free of server-only imports — the onboarding client component
// imports MAX_LENSES from it, and a runtime edge to the Supabase server client
// drags next/headers into the browser bundle.
//
// The rows themselves belong to getGearProfile/upsertGearProfile, which are the
// single reader and writer of camera_lenses; this module only maps between the
// route's payload shape and theirs.
//
// Not atomic: upsertGearProfile issues the profile upsert, lens delete and lens
// insert as three statements. A failure part-way leaves the previous lenses
// deleted; the onboarding UI keeps the unsaved list in state and offers a
// retry, and a retried save rewrites the whole set.
import {
  getGearProfile,
  resolveShootingStyle,
  styleFromRow,
  upsertGearProfile,
  type StoredShootingStyle,
} from "@/lib/camera-profile";
import type { BodyProfile, ShootingStyle } from "@/lib/contract/types";
import type { StructuredProfileInput, StructuredProfileRead } from "./structured";

// What a user with no profile row has: 015's column defaults (iso_base 100,
// iso_mode auto). Only isoBase reaches the style, as isoPreferred's fallback.
const NO_ROW_BODY: BodyProfile = {
  label: "unknown",
  cropFactor: null,
  ibisStops: null,
  isoBase: 100,
  isoMode: "auto",
  isoValue: null,
  isoMax: null,
};

export type StructuredProfileView = {
  structured: StructuredProfileRead | null;
  // The six saved values, null where unset (and all null before 016).
  style: StoredShootingStyle;
  // The same six as the solve will use them, defaults filled in.
  styleResolved: ShootingStyle;
};

export async function saveStructuredProfile(
  userId: string,
  input: StructuredProfileInput,
): Promise<void> {
  // The lenses are already parsed — validateLens built them from the payload's
  // own fields — so they go straight through. body is nullable here and
  // BodyProfile.label is not; upsertGearProfile stores a blank label as NULL.
  await upsertGearProfile(userId, {
    body: {
      label: input.body ?? "",
      cropFactor: input.cropFactor,
      ibisStops: input.ibisStops,
      isoBase: input.isoBase,
      isoMode: input.isoMode,
      isoValue: input.isoValue,
      isoMax: input.isoMax,
    },
    lenses: input.lenses,
    // Absent → upsertGearProfile leaves the style columns as they are.
    ...(input.style ? { style: input.style } : {}),
  });
}

// One getGearProfile read serves the structured body and the style.
// getGearProfile omits style when nothing is set, and reads a pre-016 row
// without throwing, so both come back here as an all-null style.
export async function loadStructuredProfile(userId: string): Promise<StructuredProfileView> {
  const gear = await getGearProfile(userId);
  const style = gear?.style ?? styleFromRow(null);
  const styleResolved = resolveShootingStyle({ style }, gear?.body ?? NO_ROW_BODY);
  if (!gear) return { structured: null, style, styleResolved };
  // The free-text body label is served by the legacy half of the GET response,
  // so it is dropped here rather than duplicated.
  const { cropFactor, ibisStops, isoBase, isoMode, isoValue, isoMax } = gear.body;
  return {
    structured: { cropFactor, ibisStops, isoBase, isoMode, isoValue, isoMax, lenses: gear.lenses },
    style,
    styleResolved,
  };
}
