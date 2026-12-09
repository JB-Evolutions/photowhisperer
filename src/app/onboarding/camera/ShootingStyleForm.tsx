"use client";

// Shooting style: four rows of choices that set how the exposure solve leans.
// Used as an onboarding step and in the account camera tab. The host owns
// loading and saving; this owns the selection, its states and the actions.
import { useEffect, useId, useImperativeHandle, useRef, useState, type RefObject } from "react";
import Button from "@/components/shared/Button";
import type { ShootingStyle } from "@/lib/contract/types";
import type { StoredShootingStyle } from "@/api/types";
import Segmented, { type SegmentOption } from "./Segmented";
import {
  FLOOR_STEPS_S,
  LOOK_ORDER,
  LOOK_PRESETS,
  SOFT_MAX_STEPS,
  DEFAULT_FLOOR_S,
  DEFAULT_LOOK,
  DEFAULT_SOFT_MAX,
  effectiveStartIso,
  formatAperture,
  formatIso,
  formatShutter,
  lookApertures,
  same,
  sameSelection,
  selectionFromResolved,
  startIsoSteps,
  styleFromSelection,
  type LookPreset,
  type OffList,
  type StyleSelection,
} from "./styleOptions";

export type StyleLoad =
  | { status: "loading" }
  | { status: "failed" }
  // resolved is the GET's styleResolved: saved values with defaults filled in.
  | { status: "ready"; resolved: ShootingStyle | null };

export type StyleSubmitResult = { ok: true } | { ok: false; message?: string };

export type ShootingStyleFormHandle = {
  submit: () => Promise<boolean>;
  reset: () => void;
};

interface ShootingStyleFormProps {
  mode: "onboarding" | "settings";
  isoBase: number;
  load: StyleLoad;
  onSubmit: (style: StoredShootingStyle) => Promise<StyleSubmitResult> | StyleSubmitResult;
  // Shown on the load-failed card when given.
  onRetryLoad?: () => void;
  // Onboarding only: advance without sending any style field.
  onSkip?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  // Settings: the tab's save bar is the only save, through this handle.
  controlRef?: RefObject<ShootingStyleFormHandle | null>;
}

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-accent)]";

// ─── Copy ────────────────────────────────────────────────────────────────────

const LOOK_LINE: Record<LookPreset, string> = {
  general: "A bit of everything in focus — the safe choice when you\u2019re not sure.",
  portrait: "Your subject sharp, the background soft. Less of the scene in focus.",
  landscape: "Sharp from front to back. Shutters run slower to make up for it.",
};

function lookLine(selection: StyleSelection, offList: OffList): string {
  if (selection.look !== "custom") return LOOK_LINE[selection.look];
  const a = lookApertures(selection, offList);
  return `Your own setting: around ${formatAperture(a.preferred)}, kept between ${formatAperture(a.wide)} and ${formatAperture(a.narrow)}.`;
}

function startIsoLine(selection: StyleSelection, isoBase: number): string {
  if (selection.startIso === "base") {
    return `ISO ${formatIso(isoBase)} is your camera\u2019s cleanest. We only go higher when the light asks.`;
  }
  return `Starts a little grainier than ISO ${formatIso(isoBase)}, in exchange for a faster shutter.`;
}

function softMaxLine(selection: StyleSelection): string {
  return `We\u2019ll go up to ISO ${formatIso(selection.softMax)} without a word. Past that, we\u2019ll tell you why first.`;
}

function floorLine(selection: StyleSelection): string {
  const s = selection.floorS;
  if (same(s, 1 / 80)) return "Enough light for most scenes, steady enough for most hands.";
  if (s > 1 / 80) return "Lets in more light, but shaky hands can blur the shot.";
  if (same(s, 1 / 250)) return "Freezes most movement, but needs brighter light or a higher ISO.";
  return "Sharper handheld and with people moving, at the cost of some light.";
}

// ─── Pieces ──────────────────────────────────────────────────────────────────

interface StyleRowProps<T extends string> {
  id: string;
  label: string;
  recommended: string;
  recommendedMono?: boolean;
  options: readonly SegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  consequence: string;
  locked: boolean;
}

function StyleRow<T extends string>({
  id,
  label,
  recommended,
  recommendedMono,
  options,
  value,
  onChange,
  consequence,
  locked,
}: StyleRowProps<T>) {
  const lineId = `${id}-line`;
  return (
    <div className="flex flex-col gap-2">
      {/* Wraps rather than overlapping when a long label meets a narrow column. */}
      <div className="flex min-h-5 flex-wrap items-baseline justify-between gap-x-3">
        <span id={`${id}-label`} className="min-w-0 text-[13px] font-medium leading-5 text-text-muted">
          {label}
        </span>
        <span className="flex-shrink-0 text-[11px] leading-5 text-text-dim">
          Recommended:{" "}
          <span className={recommendedMono ? "font-mono" : ""}>{recommended}</span>
        </span>
      </div>
      <Segmented
        label={label}
        options={options}
        value={value}
        onChange={onChange}
        locked={locked}
        wrapNarrow
        describedBy={lineId}
      />
      <p id={lineId} aria-live="polite" className="line-clamp-2 min-h-10 text-[13px] leading-5 text-text-muted">
        {consequence}
      </p>
    </div>
  );
}

function SkeletonRow({ wraps }: { wraps: boolean }) {
  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      <div className="flex h-5 items-center">
        <div className="h-3 w-32 animate-pulse rounded bg-surface-3" />
      </div>
      <div
        className={`h-[54px] animate-pulse rounded-xl bg-surface-2 ${wraps ? "max-[359px]:h-[102px]" : ""}`}
      />
      <div className="flex h-10 flex-col gap-2 pt-1">
        <div className="h-3 w-full animate-pulse rounded bg-surface-3" />
      </div>
    </div>
  );
}

function LoadFailedCard({ mode, onRetry }: { mode: "onboarding" | "settings"; onRetry?: () => void }) {
  return (
    <div className="rounded-xl border border-border bg-surface p-4">
      <div className="mb-3 flex items-center gap-1.5">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-shrink-0 text-text-muted">
          <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
          <circle cx="12" cy="13" r="4" />
        </svg>
        <span className="text-[11px] font-medium uppercase tracking-widest text-text-muted">
          Couldn&rsquo;t load your style
        </span>
      </div>
      <p className="text-[15px] leading-relaxed text-text">
        {mode === "onboarding"
          ? "Your saved style couldn’t be loaded, so these are the recommended choices. Change anything you like."
          : "Your saved style couldn’t be loaded, so these are the recommended choices. Load it before saving, so nothing you set earlier is overwritten."}
      </p>
      {onRetry && (
        <div className="mt-3">
          <Button variant="outline" onClick={onRetry} className={`min-h-[44px] ${focusRing}`}>
            Try again
          </Button>
        </div>
      )}
    </div>
  );
}

// ─── Form ────────────────────────────────────────────────────────────────────

export default function ShootingStyleForm({
  mode,
  isoBase,
  load,
  onSubmit,
  onRetryLoad,
  onSkip,
  onDirtyChange,
  controlRef,
}: ShootingStyleFormProps) {
  const id = useId();

  const resolved = load.status === "ready" ? load.resolved : null;
  const initial = selectionFromResolved(resolved, isoBase);
  const [baseline, setBaseline] = useState<StyleSelection>(initial.selection);
  const [selection, setSelection] = useState<StyleSelection>(initial.selection);
  const [offList, setOffList] = useState<OffList>(initial.offList);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Re-seed when the load settles (loading → ready/failed) or a retry lands.
  const loadKey = load.status === "ready" ? `ready:${JSON.stringify(load.resolved)}:${isoBase}` : `${load.status}:${isoBase}`;
  const seededKey = useRef(loadKey);
  useEffect(() => {
    if (seededKey.current === loadKey) return;
    seededKey.current = loadKey;
    const next = selectionFromResolved(load.status === "ready" ? load.resolved : null, isoBase);
    setBaseline(next.selection);
    setSelection(next.selection);
    setOffList(next.offList);
    setSaveError(null);
  }, [loadKey, load, isoBase]);

  const dirty = !sameSelection(selection, baseline);
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const loading = load.status === "loading";
  const loadFailed = load.status === "failed";
  // Settings must not save defaults over a style it never read, so the rows
  // stay locked until it loads: nothing unsaveable can become a change.
  const blockedByLoad = mode === "settings" && loadFailed;
  const locked = saving || loading || blockedByLoad;
  // Onboarding's Continue only records the choice — the confirm step sends
  // it — so it needs no network. Settings has no button here: the tab's save
  // bar saves the style, and disables itself when offline.
  const canContinue = !saving && !loading;

  function update(next: Partial<StyleSelection>) {
    setSelection((prev) => ({ ...prev, ...next }));
    setSaveError(null);
  }

  async function submit(): Promise<boolean> {
    if (saving || blockedByLoad) return false;
    setSaving(true);
    setSaveError(null);
    let result: StyleSubmitResult;
    try {
      result = await onSubmit(styleFromSelection(selection, offList));
    } catch {
      result = { ok: false };
    }
    setSaving(false);
    if (!result.ok) {
      setSaveError(result.message ?? "Your shooting style wasn\u2019t saved. Your choices are still here \u2014 try again.");
      return false;
    }
    setBaseline(selection);
    return true;
  }

  function reset() {
    setSelection(baseline);
    setSaveError(null);
  }

  // No deps: refreshed every render so the tab's save bar calls the latest closure.
  useImperativeHandle(controlRef, () => ({ submit, reset }));

  // ─── Options ──────────────────────────────────────────────────────────────

  const lookOptions: SegmentOption<string>[] = LOOK_ORDER.map((key) => ({
    value: key,
    label: LOOK_PRESETS[key].label,
  }));
  if (offList.look) {
    lookOptions.push({ value: "custom", label: formatAperture(offList.look.preferred), mono: true });
  }

  const startIsoOptions: SegmentOption<string>[] = [
    // Base is the body's own ISO, so a listed step equal to it is not repeated.
    { value: "base", prefix: "Base", label: formatIso(isoBase), mono: true },
    ...startIsoSteps(isoBase).map((iso) => ({ value: String(iso), label: formatIso(iso), mono: true })),
  ];
  if (offList.startIso !== null && !startIsoOptions.some((o) => o.value === String(offList.startIso))) {
    startIsoOptions.push({ value: String(offList.startIso), label: formatIso(offList.startIso), mono: true });
  }

  const startIso = effectiveStartIso(selection, isoBase);
  const softMaxValues: number[] = [...SOFT_MAX_STEPS];
  if (offList.softMax !== null) softMaxValues.push(offList.softMax);
  const softMaxOptions: SegmentOption<string>[] = softMaxValues
    .sort((a, b) => a - b)
    .map((iso) => ({ value: String(iso), label: formatIso(iso), mono: true, disabled: iso < startIso }));

  const floorValues: number[] = [...FLOOR_STEPS_S];
  if (offList.floorS !== null) floorValues.push(offList.floorS);
  const floorOptions: SegmentOption<string>[] = floorValues
    .sort((a, b) => b - a)
    .map((s) => ({ value: String(s), label: formatShutter(s), mono: true }));

  const startIsoValue = selection.startIso === "base" ? "base" : String(selection.startIso);

  function chooseStartIso(value: string) {
    const nextStart = value === "base" ? isoBase : Number(value);
    // A soft max below the new start is no longer valid; raise it to the
    // lowest listed one that fits rather than leaving a save that will fail.
    const softMax =
      selection.softMax < nextStart
        ? (SOFT_MAX_STEPS.find((iso) => iso >= nextStart) ?? selection.softMax)
        : selection.softMax;
    update({ startIso: value === "base" ? "base" : Number(value), softMax });
  }

  const primaryLabel = saveError ? "Try again" : "Continue";

  return (
    <div className="flex flex-1 flex-col gap-6" data-shot="shooting-style">
      {loadFailed && <LoadFailedCard mode={mode} onRetry={onRetryLoad} />}

      {loading ? (
        <div className="flex flex-col gap-6" aria-busy="true" aria-label="Loading your shooting style">
          <SkeletonRow wraps={false} />
          <SkeletonRow wraps={false} />
          <SkeletonRow wraps />
          <SkeletonRow wraps />
        </div>
      ) : (
        <div className="flex flex-col gap-6" aria-busy={saving || undefined}>
          <StyleRow
            id={`${id}-look`}
            label="Your usual look"
            recommended={LOOK_PRESETS[DEFAULT_LOOK].label}
            options={lookOptions}
            value={selection.look}
            onChange={(v) => update({ look: v as StyleSelection["look"] })}
            consequence={lookLine(selection, offList)}
            locked={locked}
          />
          <StyleRow
            id={`${id}-start-iso`}
            label="Starting ISO"
            recommended="Base"
            options={startIsoOptions}
            value={startIsoValue}
            onChange={chooseStartIso}
            consequence={startIsoLine(selection, isoBase)}
            locked={locked}
          />
          <StyleRow
            id={`${id}-soft-max`}
            label="Raise ISO freely up to"
            recommended={formatIso(DEFAULT_SOFT_MAX)}
            recommendedMono
            options={softMaxOptions}
            value={String(selection.softMax)}
            onChange={(v) => update({ softMax: Number(v) })}
            consequence={softMaxLine(selection)}
            locked={locked}
          />
          <StyleRow
            id={`${id}-floor`}
            label="Slowest handheld shutter"
            recommended={formatShutter(DEFAULT_FLOOR_S)}
            recommendedMono
            options={floorOptions}
            value={String(selection.floorS)}
            onChange={(v) => update({ floorS: Number(v) })}
            consequence={floorLine(selection)}
            locked={locked}
          />
        </div>
      )}

      {saveError && (
        <div role="alert" className="rounded-[14px] border border-danger/40 bg-danger/10 p-4">
          <p className="text-sm text-danger">{saveError}</p>
        </div>
      )}

      {mode === "onboarding" && (
        <div className="mt-auto flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-end">
          <Button
            size="lg"
            fullWidth
            className="sm:order-2 sm:w-auto"
            onClick={() => void submit()}
            disabled={!canContinue}
            pending={saving}
            pendingLabel="Saving…"
          >
            {primaryLabel}
          </Button>
          {onSkip && (
            <Button
              variant="ghost"
              size="lg"
              fullWidth
              className="sm:order-1 sm:w-auto"
              onClick={onSkip}
              disabled={saving}
            >
              Skip this step
            </Button>
          )}
        </div>
      )}

      {blockedByLoad && (
        <p className="-mt-3 text-[13px] leading-5 text-text-muted">
          Your style can be changed once your saved choices load.
        </p>
      )}
    </div>
  );
}
