// Per arch-spec-v3.1.md §2.5. Mirrors the subscription-tier lookup pattern in
// src/app/api/settings/route.ts: cookie-scoped client, RLS permits the row.
//
// Two shapes over the same rows:
//   - CameraProfile (legacy free text) for /api/camera-profile GET/PUT and
//     auth/callback. Its signatures and return shapes must not change.
//   - GearProfile (BodyProfile + LensProfile[]) for the exposure ladder.
// camera_profiles.lenses (TEXT[]) stays the compatibility anchor until it is
// dropped; camera_lenses is written alongside it.
//
// Every camera_lenses write in the app goes through writeLensRows below —
// the structured route persists through upsertGearProfile rather than
// repeating the parse-and-insert.
import { createClient as createServerClient } from "./supabase/server";
import { parseLensString } from "./lens/parse";
import {
  DEFAULT_SHOOTING_STYLE,
  type BodyProfile,
  type Confidence,
  type LensProfile,
  type ShootingStyle,
} from "./contract/types";
import type { CameraProfile, GearProfile, StoredShootingStyle } from "../api/types";

export type { CameraProfile, GearProfile, StoredShootingStyle };

type ServerClient = Awaited<ReturnType<typeof createServerClient>>;

const LENS_COLUMNS =
  "label, focal_min_mm, focal_max_mm, aper_wide, aper_tele, stabilised, stab_stops, confidence";

const BODY_COLUMNS = "body, lenses, crop_factor, ibis_stops, iso_base, iso_mode, iso_value, iso_max";

// 016. Read and written only alongside BODY_COLUMNS; a database without them
// (016 not yet applied) is read as "no style chosen".
const STYLE_COLUMN_BY_FIELD: Record<keyof StoredShootingStyle, string> = {
  aperturePreferred: "aperture_preferred",
  apertureBandWide: "aperture_band_wide",
  apertureBandNarrow: "aperture_band_narrow",
  isoPreferred: "iso_preferred",
  isoSoftMax: "iso_soft_max",
  handheldFloorMinS: "handheld_floor_min_s",
};
const STYLE_FIELDS = Object.keys(STYLE_COLUMN_BY_FIELD) as (keyof StoredShootingStyle)[];
const STYLE_COLUMNS = STYLE_FIELDS.map((f) => STYLE_COLUMN_BY_FIELD[f]).join(", ");

type ProfileRowRead = { data: Record<string, unknown> | null; error: { code?: string } | null };

// The select string is built at runtime, which supabase-js can't type, so the
// row comes back as plain columns and every reader below checks what it gets.
async function readProfileRow(supabase: ServerClient, userId: string, columns: string): Promise<ProfileRowRead> {
  const { data, error } = await supabase
    .from("camera_profiles")
    .select(columns)
    .eq("user_id", userId)
    .maybeSingle();
  return { data: data as unknown as Record<string, unknown> | null, error };
}

// Postgres undefined_column: the select named a column the table doesn't have.
const UNDEFINED_COLUMN = "42703";

const ISO_MODES: readonly BodyProfile["isoMode"][] = ["auto", "locked", "capped"];
const CONFIDENCES: readonly Confidence[] = ["high", "low", "unknown"];

// NUMERIC can arrive as a string depending on precision; never invent a value.
function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

// A blank label has nothing to parse. It is still stored, so a legacy PUT of
// ["", …] reads back identically.
function lensFromLabel(label: string): LensProfile {
  if (label.trim() === "") {
    return {
      label,
      focalMinMm: null,
      focalMaxMm: null,
      aperWide: null,
      aperTele: null,
      stabilised: null,
      stabStops: null,
      confidence: "unknown",
    };
  }
  return parseLensString(label);
}

function lensFromRow(row: Record<string, unknown>): LensProfile {
  const label = typeof row.label === "string" ? row.label : "";
  const lens: LensProfile = {
    label,
    focalMinMm: num(row.focal_min_mm),
    focalMaxMm: num(row.focal_max_mm),
    aperWide: num(row.aper_wide),
    aperTele: num(row.aper_tele),
    stabilised: typeof row.stabilised === "boolean" ? row.stabilised : null,
    stabStops: num(row.stab_stops),
    confidence: CONFIDENCES.includes(row.confidence as Confidence)
      ? (row.confidence as Confidence)
      : "unknown",
  };
  // 015 backfilled raw labels with every field NULL and confidence 'unknown'
  // — parsing was left to the app, so it happens here on read.
  const untouched =
    lens.confidence === "unknown" &&
    lens.focalMinMm === null &&
    lens.focalMaxMm === null &&
    lens.aperWide === null &&
    lens.aperTele === null &&
    lens.stabilised === null &&
    lens.stabStops === null;
  return untouched ? lensFromLabel(label) : lens;
}

// A row with none of the 016 columns gives every field null, never a throw.
export function styleFromRow(row: Record<string, unknown> | null | undefined): StoredShootingStyle {
  const style = {} as StoredShootingStyle;
  for (const field of STYLE_FIELDS) style[field] = num(row?.[STYLE_COLUMN_BY_FIELD[field]]);
  return style;
}

function hasAnyStyle(style: StoredShootingStyle): boolean {
  return STYLE_FIELDS.some((f) => style[f] !== null);
}

// The style the solve runs on. Each unset field falls back on its own to
// DEFAULT_SHOOTING_STYLE, except isoPreferred, which falls back to the body's
// base ISO: a camera whose base is 200 should not be asked to sit at 100.
// No profile, a legacy profile and a pre-016 row all resolve to full defaults.
export function resolveShootingStyle(
  profile: { style?: Partial<StoredShootingStyle> | null } | null | undefined,
  body: BodyProfile
): ShootingStyle {
  const stored = profile?.style ?? null;
  const pick = (field: keyof StoredShootingStyle, fallback: number): number => {
    const v = stored?.[field];
    return typeof v === "number" && Number.isFinite(v) ? v : fallback;
  };
  return {
    aperturePreferred: pick("aperturePreferred", DEFAULT_SHOOTING_STYLE.aperturePreferred),
    apertureBandWide: pick("apertureBandWide", DEFAULT_SHOOTING_STYLE.apertureBandWide),
    apertureBandNarrow: pick("apertureBandNarrow", DEFAULT_SHOOTING_STYLE.apertureBandNarrow),
    isoPreferred: pick("isoPreferred", body.isoBase),
    isoSoftMax: pick("isoSoftMax", DEFAULT_SHOOTING_STYLE.isoSoftMax),
    handheldFloorMinS: pick("handheldFloorMinS", DEFAULT_SHOOTING_STYLE.handheldFloorMinS),
  };
}

// "capped" means "capped at isoMax". With no isoMax there is no cap, which is
// what "auto" already says — and 015's CHECK refuses capped with a NULL max.
export function normaliseIsoMode(body: BodyProfile): BodyProfile {
  return body.isoMode === "capped" && body.isoMax === null ? { ...body, isoMode: "auto" } : body;
}

function lensRow(userId: string, lens: LensProfile, ordinal: number) {
  return {
    user_id: userId,
    ordinal,
    label: lens.label,
    focal_min_mm: lens.focalMinMm,
    focal_max_mm: lens.focalMaxMm,
    aper_wide: lens.aperWide,
    aper_tele: lens.aperTele,
    stabilised: lens.stabilised,
    stab_stops: lens.stabStops,
    confidence: lens.confidence,
  };
}

// The one place camera_lenses is written. Delete-then-insert rewrites the whole
// set, so ordinals stay dense and a lens the user removed leaves no row behind.
// Throws on either statement; callers decide whether that is fatal.
async function writeLensRows(
  supabase: ServerClient,
  userId: string,
  lenses: LensProfile[]
): Promise<void> {
  const { error: deleteError } = await supabase
    .from("camera_lenses")
    .delete()
    .eq("user_id", userId);
  if (deleteError) throw deleteError;

  if (lenses.length === 0) return;

  const { error: insertError } = await supabase
    .from("camera_lenses")
    .insert(lenses.map((lens, i) => lensRow(userId, lens, i)));
  if (insertError) throw insertError;
}

export async function getCameraProfile(
  user_id: string
): Promise<CameraProfile | null> {
  const supabase = await createServerClient();

  const { data, error } = await supabase
    .from("camera_profiles")
    .select("body, lenses, flash, notes")
    .eq("user_id", user_id)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  // Raw labels from camera_lenses; the legacy column when there are no rows
  // (or they can't be read), so a pre-015 profile is served unchanged.
  let lenses: string[] | null = data.lenses;
  const { data: lensRows, error: lensError } = await supabase
    .from("camera_lenses")
    .select("label")
    .eq("user_id", user_id)
    .order("ordinal", { ascending: true });
  if (lensError) {
    console.error("getCameraProfile: camera_lenses read failed, using legacy lenses:", lensError);
  } else if (lensRows && lensRows.length > 0) {
    lenses = lensRows.map((row: { label: string }) => row.label);
  }

  return {
    body: data.body,
    lenses,
    flash: data.flash,
    notes: data.notes,
  };
}

// Only columns present in `updates` are sent to upsert, so unset fields keep
// their existing value on UPDATE (verified: a lenses-only upsert does not
// null out body/flash/notes on an existing row).
//
// Dual-write: the legacy column is written first and is what this returns.
// When lenses is present, camera_lenses is then rewritten from the same
// strings. A camera_lenses failure is logged, not rolled back — the legacy
// column stays authoritative. If the delete succeeds and the insert fails the
// user has no lens rows and reads fall back to the legacy column; if the
// delete itself fails the old rows remain and reads serve them until the
// next successful save.
export async function upsertCameraProfile(
  user_id: string,
  updates: Partial<CameraProfile>
): Promise<CameraProfile> {
  const supabase = await createServerClient();

  const fields: Partial<CameraProfile> = {};
  if (updates.body !== undefined) fields.body = updates.body;
  if (updates.lenses !== undefined) fields.lenses = updates.lenses;
  if (updates.flash !== undefined) fields.flash = updates.flash;
  if (updates.notes !== undefined) fields.notes = updates.notes;

  const { data, error } = await supabase
    .from("camera_profiles")
    .upsert(
      { user_id, ...fields, updated_at: new Date().toISOString() },
      { onConflict: "user_id" }
    )
    .select("body, lenses, flash, notes")
    .single();

  if (error) throw error;

  if (updates.lenses !== undefined) {
    try {
      await writeLensRows(supabase, user_id, (updates.lenses ?? []).map(lensFromLabel));
    } catch (lensErr) {
      console.error("upsertCameraProfile: camera_lenses write failed (legacy column saved):", lensErr);
    }
  }

  return {
    body: data.body,
    lenses: data.lenses,
    flash: data.flash,
    notes: data.notes,
  };
}

export async function getGearProfile(userId: string): Promise<GearProfile | null> {
  const supabase = await createServerClient();

  // Style columns ride on the same read. Until 016 is applied the select
  // fails with undefined_column; the body is then re-read on its own and the
  // profile solves with the default style rather than failing the request.
  let { data, error } = await readProfileRow(supabase, userId, `${BODY_COLUMNS}, ${STYLE_COLUMNS}`);
  if (error?.code === UNDEFINED_COLUMN) {
    console.error("getGearProfile: shooting-style columns missing (016 not applied), using defaults:", error);
    ({ data, error } = await readProfileRow(supabase, userId, BODY_COLUMNS));
  }
  if (error) throw error;
  if (!data) return null;

  const { data: lensRows, error: lensError } = await supabase
    .from("camera_lenses")
    .select(LENS_COLUMNS)
    .eq("user_id", userId)
    .order("ordinal", { ascending: true });
  if (lensError) throw lensError;

  const lenses: LensProfile[] =
    lensRows && lensRows.length > 0
      ? lensRows.map((row: Record<string, unknown>) => lensFromRow(row))
      : ((data.lenses as string[] | null) ?? [])
          .filter((label) => typeof label === "string" && label.trim() !== "")
          .map(lensFromLabel);

  const style = styleFromRow(data);
  return {
    body: {
      label: typeof data.body === "string" && data.body.trim() !== "" ? data.body : "unknown",
      cropFactor: num(data.crop_factor),
      ibisStops: num(data.ibis_stops),
      isoBase: num(data.iso_base) ?? 100,
      isoMode: ISO_MODES.includes(data.iso_mode as BodyProfile["isoMode"])
        ? (data.iso_mode as BodyProfile["isoMode"])
        : "auto",
      isoValue: num(data.iso_value),
      isoMax: num(data.iso_max),
    },
    // Blank labels are kept for the legacy round trip but give the ladder nothing.
    lenses: lenses.filter((lens) => lens.label.trim() !== ""),
    // Only when the user has chosen something: an unset style is the same as
    // no style, and resolveShootingStyle reads either as the defaults.
    ...(hasAnyStyle(style) ? { style } : {}),
  };
}

// Writes the whole structured profile: body columns and the legacy lens
// column in one upsert, then camera_lenses rewritten. Throws on any failure;
// see upsertCameraProfile for what a part-way failure leaves behind.
//
// The style columns are written only when gear.style is present, so a save
// that says nothing about style (onboarding, the account camera tab) leaves
// them alone — and keeps working on a database 016 hasn't reached. The style
// is validated by the caller (validateStructuredProfile) before it gets here.
export async function upsertGearProfile(
  userId: string,
  gear: GearProfile
): Promise<void> {
  const supabase = await createServerClient();
  const { lenses, style } = gear;
  const body = normaliseIsoMode(gear.body);

  const styleColumns: Record<string, number | null> = {};
  if (style) {
    for (const field of STYLE_FIELDS) styleColumns[STYLE_COLUMN_BY_FIELD[field]] = style[field];
  }

  const { error: profileError } = await supabase.from("camera_profiles").upsert(
    {
      user_id: userId,
      // The column is nullable and "no body stated" is a real state, so a blank
      // label is stored as NULL rather than an empty string. getGearProfile
      // reads either back as "unknown", so the round trip is unchanged.
      body: body.label.trim() === "" ? null : body.label,
      lenses: lenses.length > 0 ? lenses.map((lens) => lens.label) : null,
      crop_factor: body.cropFactor,
      ibis_stops: body.ibisStops,
      iso_base: body.isoBase,
      iso_mode: body.isoMode,
      iso_value: body.isoValue,
      iso_max: body.isoMax,
      ...styleColumns,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" }
  );
  if (profileError) throw profileError;

  await writeLensRows(supabase, userId, lenses);
}
