// Per arch-spec-v3.1.md §2.5. Inputs into the classifier — not part of the
// OrchestrateResult contract.
import type { BodyProfile, LensProfile } from "../lib/contract/types";
import type { ExifExposure, Histogram } from "../lib/exposure/types";

// Legacy free-text profile shape, still served by /api/camera-profile.
export type CameraProfile = {
  body: string | null;
  lenses: string[] | null;
  flash: string | null;
  notes: string | null;
};

// The user's stored shooting style (camera_profiles, 016). Every field null
// means "not chosen": resolveShootingStyle in src/lib/camera-profile.ts fills
// each one from DEFAULT_SHOOTING_STYLE (isoPreferred from body.isoBase).
export type StoredShootingStyle = {
  aperturePreferred: number | null;
  apertureBandWide: number | null;
  apertureBandNarrow: number | null;
  isoPreferred: number | null;
  isoSoftMax: number | null;
  handheldFloorMinS: number | null;
};

// Structured profile the exposure ladder consumes. style is absent on a
// profile built without one (legacy free text, no row, 016 not applied).
export type GearProfile = {
  body: BodyProfile;
  lenses: LensProfile[];
  style?: StoredShootingStyle;
};

export type PriorContext = {
  user_msg: string;
  assistant_summary: string;
};

// A photo of the scene, prepared client-side by src/lib/image/prepare.ts.
// exif is null when the file carried no usable exposure tags.
export type ImageInput = {
  jpegBase64: string;
  exif: ExifExposure | null;
  rawExifFlags: { hdrSuspect: boolean };
  histogram: Histogram;
};
