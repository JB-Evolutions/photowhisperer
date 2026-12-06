-- 016_shooting_style.sql
-- Shooting style on camera_profiles, matching ShootingStyle in
-- src/lib/contract/types.ts. The anchored exposure solve
-- (src/calculator/anchored.ts) holds aperture and ISO at these anchors and
-- lets the shutter follow.
--
-- Null rule (same as 015): every column is nullable with no default. NULL
-- means "the user has not chosen", and resolveShootingStyle in
-- src/lib/camera-profile.ts falls back per column to DEFAULT_SHOOTING_STYLE
-- (iso_preferred to the body's iso_base). Defaults live in code, never here,
-- so changing a default never needs a migration.
--
-- Only single-column ranges are checked here. The cross-column order
-- (band_wide <= preferred <= band_narrow, iso_preferred >= iso_base,
-- iso_soft_max >= iso_preferred) is validated by the save path, which sees the
-- whole profile; a CHECK on partially-null columns would be either too weak
-- or wrong.

ALTER TABLE public.camera_profiles
  ADD COLUMN IF NOT EXISTS aperture_preferred NUMERIC
    CHECK (aperture_preferred IS NULL OR (aperture_preferred >= 1 AND aperture_preferred <= 22)),
  ADD COLUMN IF NOT EXISTS aperture_band_wide NUMERIC
    CHECK (aperture_band_wide IS NULL OR (aperture_band_wide >= 1 AND aperture_band_wide <= 22)),
  ADD COLUMN IF NOT EXISTS aperture_band_narrow NUMERIC
    CHECK (aperture_band_narrow IS NULL OR (aperture_band_narrow >= 1 AND aperture_band_narrow <= 22)),
  ADD COLUMN IF NOT EXISTS iso_preferred NUMERIC
    CHECK (iso_preferred IS NULL OR iso_preferred > 0),
  ADD COLUMN IF NOT EXISTS iso_soft_max NUMERIC
    CHECK (iso_soft_max IS NULL OR iso_soft_max > 0),
  ADD COLUMN IF NOT EXISTS handheld_floor_min_s NUMERIC
    -- 1/250 to 1/15 s. Written as decimals a hair outside the exact bounds:
    -- the app sends 1/15 as the double 0.06666666666666667, which is above
    -- NUMERIC's 1.0/15 and would fail an exact CHECK. The save path holds the
    -- exact bounds.
    CHECK (handheld_floor_min_s IS NULL OR (handheld_floor_min_s >= 0.003999 AND handheld_floor_min_s <= 0.066667));
