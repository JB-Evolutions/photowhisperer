// Shooting style through the real save and read path: PUT /api/camera-profile
// → upsertGearProfile → camera_profiles, and getGearProfile → the solve. The
// database is an in-memory stand-in that can be put in its pre-016 shape (no
// style columns), where Postgres answers a select naming them with 42703 and
// PostgREST refuses a write naming them.
import { describe, it, expect, beforeEach, vi } from "vitest";

const STYLE_COLUMNS = [
  "aperture_preferred",
  "aperture_band_wide",
  "aperture_band_narrow",
  "iso_preferred",
  "iso_soft_max",
  "handheld_floor_min_s",
];

const { db, mockCreate } = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  const STYLE = [
    "aperture_preferred",
    "aperture_band_wide",
    "aperture_band_narrow",
    "iso_preferred",
    "iso_soft_max",
    "handheld_floor_min_s",
  ];
  const db = {
    camera_profiles: [] as Row[],
    camera_lenses: [] as Row[],
    has016: true,
    writes: 0,
    failLensRead: false,
  };

  function builder(table: "camera_profiles" | "camera_lenses") {
    let op: "select" | "upsert" | "delete" | "insert" = "select";
    let payload: unknown = null;
    let cols: string[] | null = null;
    const filters: Array<[string, unknown]> = [];

    const run = (): { data: Row[] | null; error: { code: string; message: string } | null } => {
      const match = (r: Row) => filters.every(([c, v]) => r[c] === v);
      const missing = (names: string[]) => !db.has016 && table === "camera_profiles" && names.some((c) => STYLE.includes(c));
      if (op === "select") {
        if (table === "camera_lenses" && db.failLensRead) {
          return { data: null, error: { code: "XX000", message: "read failed" } };
        }
        if (cols && missing(cols)) {
          return { data: null, error: { code: "42703", message: "column camera_profiles.aperture_preferred does not exist" } };
        }
        const rows = db[table].filter(match).map((r) => {
          if (!cols) return { ...r };
          const out: Row = {};
          for (const c of cols) out[c] = r[c] ?? null;
          return out;
        });
        return { data: rows, error: null };
      }
      db.writes++;
      if (op === "upsert") {
        const p = payload as Row;
        if (missing(Object.keys(p))) {
          return { data: null, error: { code: "PGRST204", message: "Could not find the column" } };
        }
        const existing = db[table].find((r) => r.user_id === p.user_id);
        if (existing) Object.assign(existing, p);
        else db[table].push({ ...p });
        return { data: null, error: null };
      }
      if (op === "delete") {
        db[table] = db[table].filter((r) => !match(r));
        return { data: null, error: null };
      }
      for (const r of payload as Row[]) db[table].push({ ...r });
      return { data: null, error: null };
    };

    const b: Record<string, unknown> = {
      select(c: string) { cols = c.split(",").map((s) => s.trim()); return b; },
      eq(c: string, v: unknown) { filters.push([c, v]); return b; },
      order() { return b; },
      upsert(p: unknown) { op = "upsert"; payload = p; return b; },
      delete() { op = "delete"; return b; },
      insert(p: unknown) { op = "insert"; payload = p; return b; },
      async maybeSingle() { const r = run(); return { data: r.data?.[0] ?? null, error: r.error }; },
      then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
        return Promise.resolve(run()).then(resolve, reject);
      },
    };
    return b;
  }

  return { db: Object.assign(db, { builder }), mockCreate: vi.fn() };
});

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: "user-1" } } })) },
    from: (table: "camera_profiles" | "camera_lenses") => db.builder(table),
  })),
}));

vi.mock("@anthropic-ai/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/sdk")>();
  return { ...actual, default: vi.fn(() => ({ messages: { create: mockCreate } })) };
});

import { NextRequest } from "next/server";
import { GET, PUT } from "../route";
import { getGearProfile, resolveShootingStyle } from "@/lib/camera-profile";
import { getSettings } from "@/api/orchestrate";
import { DEFAULT_SHOOTING_STYLE, type BodyProfile } from "@/lib/contract/types";

const lens = {
  label: "RF 50mm f/1.8",
  focalMinMm: 50,
  focalMaxMm: 50,
  aperWide: 1.8,
  aperTele: 1.8,
  stabilised: false,
  stabStops: null,
  confidence: "high",
};

const structured = {
  cropFactor: 1,
  ibisStops: null,
  isoBase: 100,
  isoMode: "auto",
  isoValue: null,
  isoMax: null,
  lenses: [lens],
};

function put(body: Record<string, unknown>) {
  return PUT(
    new NextRequest("http://localhost/api/camera-profile", {
      method: "PUT",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    })
  );
}

const BODY: BodyProfile = {
  label: "Canon R6",
  cropFactor: 1,
  ibisStops: null,
  isoBase: 100,
  isoMode: "auto",
  isoValue: null,
  isoMax: null,
};

describe("shooting style: save path", () => {
  beforeEach(() => {
    db.camera_profiles = [];
    db.camera_lenses = [];
    db.has016 = true;
    db.writes = 0;
  });

  it("band_wide greater than preferred → validation error, nothing saved", async () => {
    const res = await put({
      body: "Canon R6",
      structured: { ...structured, apertureBandWide: 5.6, aperturePreferred: 4 },
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "validation",
      message: "apertureBandWide must be at most aperturePreferred, and aperturePreferred at most apertureBandNarrow.",
    });
    expect(db.writes).toBe(0);
    expect(db.camera_profiles).toEqual([]);
  });

  it("a style is written to its six columns and read back", async () => {
    const style = {
      aperturePreferred: 5.6,
      apertureBandWide: 2.8,
      apertureBandNarrow: 8,
      isoPreferred: 200,
      isoSoftMax: 1600,
      handheldFloorMinS: 1 / 125,
    };
    const res = await put({ body: "Canon R6", structured: { ...structured, ...style } });

    expect(res.status).toBe(200);
    expect(db.camera_profiles[0]).toMatchObject({
      aperture_preferred: 5.6,
      aperture_band_wide: 2.8,
      aperture_band_narrow: 8,
      iso_preferred: 200,
      iso_soft_max: 1600,
      handheld_floor_min_s: 1 / 125,
    });
    const gear = await getGearProfile("user-1");
    expect(gear?.style).toEqual(style);
    expect(resolveShootingStyle(gear, gear!.body)).toEqual(style);
  });

  it("a save that says nothing about style leaves the stored style alone", async () => {
    await put({ body: "Canon R6", structured: { ...structured, isoPreferred: 200 } });
    await put({ body: "Canon R6", structured: { ...structured, cropFactor: 1.6 } });

    expect(db.camera_profiles[0].iso_preferred).toBe(200);
    expect(db.camera_profiles[0].crop_factor).toBe(1.6);
  });

  it("before 016 is applied, a save without style still works", async () => {
    db.has016 = false;

    const res = await put({ body: "Canon R6", structured });

    expect(res.status).toBe(200);
    for (const c of STYLE_COLUMNS) expect(c in db.camera_profiles[0]).toBe(false);
  });
});

describe("shooting style: a row without the six columns", () => {
  beforeEach(() => {
    db.camera_profiles = [];
    db.camera_lenses = [];
    db.has016 = false;
    mockCreate.mockReset();
  });

  it("resolveShootingStyle on nothing at all gives the defaults, isoPreferred from the body", () => {
    expect(resolveShootingStyle(null, BODY)).toEqual(DEFAULT_SHOOTING_STYLE);
    expect(resolveShootingStyle({}, { ...BODY, isoBase: 200 })).toEqual({ ...DEFAULT_SHOOTING_STYLE, isoPreferred: 200 });
    expect(resolveShootingStyle({ style: null }, BODY)).toEqual(DEFAULT_SHOOTING_STYLE);
  });

  it("each null column falls back on its own", () => {
    expect(
      resolveShootingStyle(
        {
          style: {
            aperturePreferred: 8,
            apertureBandWide: null,
            apertureBandNarrow: null,
            isoPreferred: null,
            isoSoftMax: 3200,
            handheldFloorMinS: null,
          },
        },
        { ...BODY, isoBase: 160 }
      )
    ).toEqual({ ...DEFAULT_SHOOTING_STYLE, aperturePreferred: 8, isoSoftMax: 3200, isoPreferred: 160 });
  });

  it("getGearProfile on a pre-016 database doesn't throw and carries no style", async () => {
    db.camera_profiles.push({ user_id: "user-1", body: "Canon R6", lenses: ["RF 50mm f/1.8"], iso_base: 100, iso_mode: "auto" });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const gear = await getGearProfile("user-1");

    expect(gear).not.toBeNull();
    expect(gear?.style).toBeUndefined();
    expect(gear?.lenses[0].aperWide).toBe(1.8);
    expect(resolveShootingStyle(gear, gear!.body)).toEqual(DEFAULT_SHOOTING_STYLE);
    errorSpy.mockRestore();
  });

  it("a profile row without the six columns solves with the defaults", async () => {
    db.camera_profiles.push({ user_id: "user-1", body: "Canon R6", lenses: ["RF 50mm f/1.8"], iso_base: 100, iso_mode: "auto" });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockCreate.mockResolvedValue({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "ok",
            motion: "static",
            support: "handheld",
            focal_length_mm: 50,
            white_balance: "cloudy",
            lighting_direction: "diffuse",
            highlight_risk: false,
            defaulted: [],
            scene_summary: "A portrait.",
          }),
        },
      ],
    });

    const gear = await getGearProfile("user-1");
    const result = await getSettings("a portrait", gear, null, { condition: "overcast" });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      // DEFAULT_SHOOTING_STYLE.aperturePreferred, not the lens's f/1.8.
      expect(result.aperture).toBe(`f/${DEFAULT_SHOOTING_STYLE.aperturePreferred}`);
      expect(result.iso).toBe(DEFAULT_SHOOTING_STYLE.isoPreferred);
    }
    errorSpy.mockRestore();
  });
});

describe("GET /api/camera-profile: style and styleResolved", () => {
  const ALL_NULL = {
    aperturePreferred: null,
    apertureBandWide: null,
    apertureBandNarrow: null,
    isoPreferred: null,
    isoSoftMax: null,
    handheldFloorMinS: null,
  };

  beforeEach(() => {
    db.camera_profiles = [];
    db.camera_lenses = [];
    db.has016 = true;
    db.failLensRead = false;
  });

  async function get() {
    const res = await GET();
    expect(res.status).toBe(200);
    return res.json();
  }

  it("nothing saved: style all null, styleResolved all defaults", async () => {
    await put({ body: "Canon R6", structured });

    const body = await get();

    expect(body.style).toEqual(ALL_NULL);
    expect(body.styleResolved).toEqual(DEFAULT_SHOOTING_STYLE);
    expect(body.structured.isoBase).toBe(100);
  });

  it("nothing saved on a base-200 body: styleResolved.isoPreferred follows the body", async () => {
    await put({ body: "Canon R6", structured: { ...structured, isoBase: 200 } });

    const body = await get();

    expect(body.style).toEqual(ALL_NULL);
    expect(body.styleResolved).toEqual({ ...DEFAULT_SHOOTING_STYLE, isoPreferred: 200 });
  });

  it("no profile row at all: structured null, style all null, styleResolved all defaults", async () => {
    const body = await get();

    expect(body.profile).toBeNull();
    expect(body.structured).toBeNull();
    expect(body.style).toEqual(ALL_NULL);
    expect(body.styleResolved).toEqual(DEFAULT_SHOOTING_STYLE);
  });

  it("partly saved: the saved values come back, the rest null, and resolve over the defaults", async () => {
    await put({ body: "Canon R6", structured: { ...structured, aperturePreferred: 5.6, isoPreferred: 200 } });

    const body = await get();

    expect(body.style).toEqual({ ...ALL_NULL, aperturePreferred: 5.6, isoPreferred: 200 });
    expect(body.styleResolved).toEqual({ ...DEFAULT_SHOOTING_STYLE, aperturePreferred: 5.6, isoPreferred: 200 });
  });

  it("a pre-016 row: no throw, style all null, styleResolved all defaults", async () => {
    db.has016 = false;
    db.camera_profiles.push({ user_id: "user-1", body: "Canon R6", lenses: ["RF 50mm f/1.8"], iso_base: 100, iso_mode: "auto" });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const body = await get();

    expect(body.profile.body).toBe("Canon R6");
    expect(body.structured.lenses[0].aperWide).toBe(1.8);
    expect(body.style).toEqual(ALL_NULL);
    expect(body.styleResolved).toEqual(DEFAULT_SHOOTING_STYLE);
    errorSpy.mockRestore();
  });

  it("a failed structured read leaves the legacy profile and nulls all three", async () => {
    await put({ body: "Canon R6", structured: { ...structured, isoPreferred: 200 } });
    db.failLensRead = true;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const body = await get();

    expect(body.profile.body).toBe("Canon R6");
    expect(body.structured).toBeNull();
    expect(body.style).toBeNull();
    expect(body.styleResolved).toBeNull();
    errorSpy.mockRestore();
  });
});
