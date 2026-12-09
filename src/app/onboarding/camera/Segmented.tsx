"use client";

// Radio-group segmented control. Selected state is neutral, not gold — gold
// is reserved for send and confirm.
import { useRef, type KeyboardEvent } from "react";

export type SegmentOption<T extends string> = {
  value: T;
  label: string;
  // Shown but not choosable; arrow keys step over it.
  disabled?: boolean;
  // Numbers (ISO, shutter, aperture) read in the mono face.
  mono?: boolean;
  // A word before the value, in the body face: "Base 200".
  prefix?: string;
};

interface SegmentedProps<T extends string> {
  label: string;
  options: readonly SegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  // Every option unclickable, e.g. while a save is in flight.
  locked?: boolean;
  // Below 360px, four or more options wrap to two columns instead of squeezing.
  wrapNarrow?: boolean;
  describedBy?: string;
}

export default function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  locked = false,
  wrapNarrow = false,
  describedBy,
}: SegmentedProps<T>) {
  const groupRef = useRef<HTMLDivElement>(null);
  const enabled = options.filter((o) => !o.disabled && !locked);
  // The selected option takes the tab stop; if it can't, the first enabled one does.
  const tabStop = enabled.some((o) => o.value === value) ? value : enabled[0]?.value;

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const keys = ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"];
    if (!keys.includes(e.key)) return;
    e.preventDefault();
    if (enabled.length === 0) return;
    const i = enabled.findIndex((o) => o.value === value);
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1;
    const from = i === -1 ? (step === 1 ? -1 : 0) : i;
    const next = enabled[(from + step + enabled.length) % enabled.length];
    onChange(next.value);
    groupRef.current?.querySelector<HTMLElement>(`[data-value="${next.value}"]`)?.focus();
  }

  const wrap = wrapNarrow && options.length >= 4;

  return (
    <div
      ref={groupRef}
      role="radiogroup"
      aria-label={label}
      aria-describedby={describedBy}
      aria-disabled={locked || undefined}
      onKeyDown={handleKeyDown}
      className={[
        "grid auto-cols-fr grid-flow-col gap-1 rounded-xl border border-border bg-surface-2 p-1",
        wrap ? "max-[359px]:grid-flow-row max-[359px]:grid-cols-2" : "",
      ].join(" ")}
    >
      {options.map((option) => {
        const selected = option.value === value;
        const disabled = locked || option.disabled === true;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-disabled={disabled || undefined}
            disabled={disabled}
            data-value={option.value}
            tabIndex={option.value === tabStop ? 0 : -1}
            onClick={() => onChange(option.value)}
            className={[
              "pw-pressable min-h-[44px] rounded-lg border px-2 text-[13px] leading-5",
              option.mono ? "font-mono" : "",
              "transition-colors duration-200 ease-[cubic-bezier(0.2,0,0,1)]",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-accent)]",
              selected
                ? "border-border-strong bg-surface-3 text-text"
                : "border-transparent text-text-muted hover:text-text",
              disabled ? `cursor-not-allowed ${selected ? "opacity-70" : "opacity-40 hover:text-text-muted"}` : "",
            ].join(" ")}
          >
            {option.prefix && <span className="font-body">{option.prefix} </span>}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
