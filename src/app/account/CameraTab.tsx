"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import AutocompleteField from "@/app/onboarding/camera/AutocompleteField";
import { BODY_SUGGESTIONS, LENS_SUGGESTIONS } from "@/app/onboarding/camera/suggestions";
import ShootingStyleForm, {
  type ShootingStyleFormHandle,
  type StyleLoad,
  type StyleSubmitResult,
} from "@/app/onboarding/camera/ShootingStyleForm";
import { STYLE_CONFLICT_MESSAGE, withStyleFields } from "@/app/onboarding/camera/styleOptions";
import type { StructuredProfileRead } from "@/app/api/camera-profile/structured";
import type { StoredShootingStyle } from "@/api/types";
import type { ShootingStyle } from "@/lib/contract/types";
import TextField from "@/components/shared/TextField";
import { useToastContext } from "@/components/app/useToast";
import type { TabActions } from "./AccountSettings";

type FlashValue = "" | "none" | "speedlight" | "studio";

interface ProfileSnapshot {
  body: string;
  lenses: string[];
  flash: FlashValue;
  notes: string;
}

function normalize(raw: {
  body: string | null;
  lenses: string[] | null;
  flash: string | null;
  notes: string | null;
} | null): ProfileSnapshot {
  if (!raw) return { body: "", lenses: [], flash: "", notes: "" };
  return {
    body: raw.body ?? "",
    lenses: raw.lenses ?? [],
    flash: (raw.flash ?? "") as FlashValue,
    notes: raw.notes ?? "",
  };
}

type CameraProfileResponse = {
  profile: {
    body: string | null;
    lenses: string[] | null;
    flash: string | null;
    notes: string | null;
  } | null;
  structured: StructuredProfileRead | null;
  style: StoredShootingStyle | null;
  styleResolved: ShootingStyle | null;
};

// A user with no profile row: 015's column defaults, no lenses.
const NO_ROW_STRUCTURED: StructuredProfileRead = {
  cropFactor: null,
  ibisStops: null,
  isoBase: 100,
  isoMode: "auto",
  isoValue: null,
  isoMax: null,
  lenses: [],
};

// styleResolved is null only when the structured half of the GET failed.
function styleLoadFrom(data: CameraProfileResponse): StyleLoad {
  return data.styleResolved ? { status: "ready", resolved: data.styleResolved } : { status: "failed" };
}

interface CameraTabProps {
  onDirtyChange: (dirty: boolean) => void;
  registerActions: (actions: TabActions | null) => void;
}

export default function CameraTab({ onDirtyChange, registerActions }: CameraTabProps) {
  const showToast = useToastContext();

  const [loadState, setLoadState] = useState<"loading" | "ok" | "empty" | "error">("loading");
  const [body, setBody] = useState("");
  const [lenses, setLenses] = useState<string[]>([]);
  const [lensQuery, setLensQuery] = useState("");
  const [flash, setFlash] = useState<FlashValue>("");
  const [notes, setNotes] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [styleLoad, setStyleLoad] = useState<StyleLoad>({ status: "loading" });
  const [isoBase, setIsoBase] = useState(NO_ROW_STRUCTURED.isoBase);
  const [legacyDirty, setLegacyDirty] = useState(false);
  const [styleDirty, setStyleDirty] = useState(false);
  // Bumped when savedRef changes, so the dirty check reruns even when the
  // field values themselves did not change.
  const [savedVersion, setSavedVersion] = useState(0);

  const savedRef = useRef<ProfileSnapshot | null>(null);
  const styleRef = useRef<ShootingStyleFormHandle | null>(null);
  const saveRef = useRef<() => Promise<void>>(async () => {});
  const discardRef = useRef<() => void>(() => {});

  // ─── Load ────────────────────────────────────────────────────────────────

  // Style only: retrying it must not overwrite unsaved edits to the gear above.
  const loadStyle = useCallback(async () => {
    setStyleLoad({ status: "loading" });
    try {
      const res = await fetch("/api/camera-profile");
      if (!res.ok) throw new Error("load failed");
      const data = await res.json() as CameraProfileResponse;
      setIsoBase(data.structured?.isoBase ?? NO_ROW_STRUCTURED.isoBase);
      setStyleLoad(styleLoadFrom(data));
    } catch {
      setStyleLoad({ status: "failed" });
    }
  }, []);

  const load = useCallback(async () => {
    setLoadState("loading");
    try {
      const res = await fetch("/api/camera-profile");
      if (!res.ok) { setLoadState("error"); return; }
      const data = await res.json() as CameraProfileResponse;
      const { profile } = data;
      setIsoBase(data.structured?.isoBase ?? NO_ROW_STRUCTURED.isoBase);
      setStyleLoad(styleLoadFrom(data));
      const snap = normalize(profile);
      savedRef.current = snap;
      setSavedVersion((v) => v + 1);
      setBody(snap.body);
      setLenses(snap.lenses);
      setFlash(snap.flash);
      setNotes(snap.notes);
      setLoadState(profile ? "ok" : "empty");
    } catch {
      setLoadState("error");
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // ─── Dirty tracking ───────────────────────────────────────────────────────
  // lensQuery.trim() !== "" counts as dirty: typed-but-uncommitted text is an
  // unsaved change, so DirtyGuard fires if the user tries to switch tabs.

  useEffect(() => {
    if (!savedRef.current) return;
    const s = savedRef.current;
    const dirty =
      body !== s.body ||
      flash !== s.flash ||
      notes !== s.notes ||
      lensQuery.trim() !== "" ||
      JSON.stringify(lenses) !== JSON.stringify(s.lenses);
    setLegacyDirty(dirty);
  }, [body, lenses, lensQuery, flash, notes, savedVersion]);

  // The style section's unsaved choices count too, so DirtyGuard covers them.
  useEffect(() => {
    onDirtyChange(legacyDirty || styleDirty);
  }, [legacyDirty, styleDirty, onDirtyChange]);

  // ─── Style save ───────────────────────────────────────────────────────────
  // The style rides on the structured PUT, which rewrites body and lenses too.
  // So it re-reads them first and sends them back unchanged: a gear save made
  // earlier in this visit is never reverted by a stale copy from the load.

  async function saveStyle(style: StoredShootingStyle): Promise<StyleSubmitResult> {
    try {
      const current = await fetch("/api/camera-profile");
      if (!current.ok) throw new Error("read failed");
      const data = await current.json() as CameraProfileResponse;
      if (!data.styleResolved) {
        return { ok: false, message: "Your shooting style wasn\u2019t saved \u2014 your saved gear couldn\u2019t be read first. Try again." };
      }
      const res = await fetch("/api/camera-profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          body: data.profile?.body ?? null,
          structured: withStyleFields(data.structured ?? NO_ROW_STRUCTURED, style),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as Record<string, unknown>;
        if (res.status === 400 && typeof err.message === "string") {
          console.error("Shooting style save rejected:", err.message);
          return { ok: false, message: STYLE_CONFLICT_MESSAGE };
        }
        // Undefined: the form's own "Your shooting style wasn't saved" line.
        return { ok: false };
      }
      return { ok: true };
    } catch {
      return {
        ok: false,
        message: "Your shooting style wasn\u2019t saved \u2014 couldn\u2019t reach the server. Check your connection and try again.",
      };
    }
  }

  // ─── Save / Discard ───────────────────────────────────────────────────────
  // Updated each render via ref so AccountSettings always calls the latest
  // closure through the stable wrappers registered once on mount.

  // One save bar, two saves. Each runs whatever the other does, so a failure
  // in one never holds back the other: the part that saved stops being dirty,
  // the part that failed keeps its changes and says so beside its fields.
  saveRef.current = async () => {
    const gear = legacyDirty ? await saveLegacy() : null;
    const style = styleDirty && styleRef.current ? await styleRef.current.submit() : null;

    if (gear !== false && style !== false) {
      showToast(gear && style ? "Camera and shooting style saved" : style ? "Shooting style saved" : "Camera profile saved");
      return;
    }
    if (gear === true) showToast("Camera saved \u2014 shooting style wasn\u2019t");
    if (style === true) showToast("Shooting style saved \u2014 camera wasn\u2019t");
    throw new Error("save failed");
  };

  // Resolves false (with saveError set) instead of throwing, so the style save
  // still runs after it.
  async function saveLegacy(): Promise<boolean> {
    setSaveError(null);

    // Compute finalLenses locally — no setState before the await.
    // If the PUT fails, lenses/lensQuery state is untouched.
    const pendingLens = lensQuery.trim();
    const finalLenses =
      pendingLens && !lenses.includes(pendingLens)
        ? [...lenses, pendingLens]
        : lenses;

    let res: Response;
    try {
      res = await fetch("/api/camera-profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          body: body.trim() || null,
          lenses: finalLenses.length > 0 ? finalLenses : null,
          flash: flash || null,
          notes: notes.trim() || null,
        }),
      });
    } catch {
      setSaveError("Your camera and lenses weren\u2019t saved \u2014 couldn\u2019t reach the server. Check your connection and try again.");
      return false;
    }

    if (!res.ok) {
      const err = await res.json().catch(() => ({})) as Record<string, unknown>;
      const msg = typeof err.message === "string" ? err.message : "Try again?";
      setSaveError(`Your camera and lenses weren\u2019t saved. ${msg}`);
      return false;
    }

    const updated = await res.json() as {
      body: string | null;
      lenses: string[] | null;
      flash: string | null;
      notes: string | null;
    };
    const snap = normalize(updated);
    savedRef.current = snap;
    // Sync all four fields from server echo — source of truth after successful PUT.
    setBody(snap.body);
    setLenses(snap.lenses);
    setFlash(snap.flash);
    setNotes(snap.notes);
    setLensQuery("");
    setSavedVersion((v) => v + 1);
    return true;
  }

  discardRef.current = () => {
    if (!savedRef.current) return;
    const s = savedRef.current;
    setBody(s.body);
    setLenses(s.lenses);
    setLensQuery("");
    setFlash(s.flash);
    setNotes(s.notes);
    setSaveError(null);
    setSavedVersion((v) => v + 1);
    styleRef.current?.reset();
  };

  // Register stable wrappers once on mount; cleanup on unmount.
  // Wrappers delegate to saveRef/discardRef so they never go stale.
  // LIVE TEST REQUIRED: after saving, switch away and back to Camera,
  // edit, and save again — confirm PUT fires the second time too.
  useEffect(() => {
    registerActions({
      save: () => saveRef.current(),
      discard: () => discardRef.current(),
    });
    return () => registerActions(null);
  }, [registerActions]);

  // ─── Lens helpers ─────────────────────────────────────────────────────────

  function addLens(text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;
    setLenses((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
    setLensQuery("");
  }

  function removeLens(lens: string) {
    setLenses((prev) => prev.filter((l) => l !== lens));
  }

  const availableLenses = LENS_SUGGESTIONS.filter((l) => !lenses.includes(l));

  // ─── Render ───────────────────────────────────────────────────────────────

  if (loadState === "loading") {
    return (
      <div className="flex max-w-lg flex-col gap-6 px-6 py-8">
        {[1, 2, 3].map((n) => (
          <div key={n} className="h-[52px] animate-pulse rounded-[10px] bg-surface-2" />
        ))}
      </div>
    );
  }

  if (loadState === "error") {
    return (
      <div className="flex items-center gap-3 px-6 py-8">
        <span className="text-sm text-text-muted">Couldn&rsquo;t load camera profile.</span>
        <button
          type="button"
          onClick={load}
          className="pw-pressable rounded text-sm text-accent transition-colors duration-[250ms] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-accent)]"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="flex max-w-lg flex-col gap-6 px-6 py-8">
      <h2 className="font-display text-base text-text">Camera</h2>

      {loadState === "empty" && (
        <p className="text-sm text-text-dim">
          Add your camera and lenses so recommendations match your kit.
        </p>
      )}

      {/* Body */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="camera-body" className="text-sm font-medium text-text-muted">
          Camera body
        </label>
        <AutocompleteField
          id="camera-body"
          value={body}
          onChange={setBody}
          onCommit={setBody}
          pool={BODY_SUGGESTIONS}
          placeholder="e.g. Canon R6"
          sheetTitle="Choose your camera"
        />
      </div>

      {/* Lenses */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="camera-lens" className="text-sm font-medium text-text-muted">
          Lenses
        </label>
        {lenses.length > 0 && (
          <ul className="flex flex-wrap gap-2">
            {lenses.map((lens) => (
              <li key={lens}>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-border-accent bg-surface-2 py-1.5 pl-3 pr-2 text-sm text-text">
                  {lens}
                  <button
                    type="button"
                    onClick={() => removeLens(lens)}
                    aria-label={`Remove ${lens}`}
                    className="pw-pressable flex h-5 w-5 items-center justify-center rounded-full text-text-muted transition-colors duration-200 hover:bg-surface-3 hover:text-text"
                  >
                    ×
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
        <AutocompleteField
          id="camera-lens"
          value={lensQuery}
          onChange={setLensQuery}
          onCommit={addLens}
          pool={availableLenses}
          placeholder="e.g. RF 50mm f/1.8"
          sheetTitle="Choose a lens"
        />
      </div>

      {/* Flash — classes match TextField: same border, bg, height, focus treatment */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor="camera-flash" className="text-sm font-medium text-text-muted">
          Flash
        </label>
        <select
          id="camera-flash"
          value={flash}
          onChange={(e) => setFlash(e.target.value as FlashValue)}
          className="min-h-[52px] rounded-[10px] border border-border-strong bg-surface px-4 text-base text-text outline-none transition-colors focus:border-accent"
        >
          <option value="">Not specified</option>
          <option value="none">None</option>
          <option value="speedlight">Speedlight</option>
          <option value="studio">Studio strobe</option>
        </select>
      </div>

      {/* Notes — multiline */}
      <TextField
        id="camera-notes"
        label="Notes"
        value={notes}
        onChange={setNotes}
        multiline
        rows={3}
        placeholder="e.g. I always shoot handheld in low light"
        helpText="Additional context the AI will factor into every recommendation."
      />

      {/* Disclosure */}
      <details className="text-sm text-text-dim">
        <summary className="cursor-pointer select-none transition-colors duration-[250ms] hover:text-text-muted">
          What is this used for?
        </summary>
        <p className="mt-2 pl-4">
          We send your gear to the AI on each request to keep recommendations executable on your kit.
        </p>
      </details>

      {saveError && (
        <p role="alert" className="text-sm text-danger">{saveError}</p>
      )}

      {/* Shooting style — saved by the tab's save bar with the fields above. */}
      <section aria-labelledby="shooting-style-heading" className="flex flex-col gap-4 border-t border-border pt-6">
        <div className="flex flex-col gap-1">
          <h2 id="shooting-style-heading" className="font-display text-base text-text">Shooting style</h2>
          <p className="text-sm text-text-dim">
            Where recommendations start. Every answer still fits the light in front of you.
          </p>
        </div>
        <ShootingStyleForm
          mode="settings"
          isoBase={isoBase}
          load={styleLoad}
          onRetryLoad={() => void loadStyle()}
          onSubmit={saveStyle}
          onDirtyChange={setStyleDirty}
          controlRef={styleRef}
        />
      </section>
    </div>
  );
}
