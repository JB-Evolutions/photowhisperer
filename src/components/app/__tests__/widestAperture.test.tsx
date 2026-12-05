// @vitest-environment jsdom
// Unknown-lens aperture. The route sends a known aperture as "f/<number>"
// (formatAperture) and an unknown one as the label "widest your lens allows"
// (orchestrate.ts WIDEST_APERTURE_LABEL). The UI shows the widest-aperture
// copy only for null, so the client must turn the label into null, both on a
// live response and on a reloaded history row.
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import AssistantResponse from "../AssistantResponse";
import SessionView, { type SessionViewHandle } from "../SessionView";
import { ToastProvider } from "../useToast";
import {
  normaliseAperture,
  requestSettings,
  type ExposureSettingsResponseOk,
} from "@/lib/settingsClient";

const LABEL = "widest your lens allows";
const WIDEST_HINT = "Open your lens up as far as it goes.";
const NARROW_HINT = "Narrow aperture, deep focus; diffraction softens past f/16.";

function okBody(aperture: unknown) {
  return {
    status: "ok",
    iso: 100,
    aperture,
    shutter_speed: "1/2500",
    white_balance: "daylight",
    color_temperature: "5500K",
    scene_summary: "Outdoor portrait in direct sun.",
    assumptions: [],
    warnings: [],
    floorExplain: "Shutter floor set by focal length.",
    shortfallStops: 0,
    credits_used: false,
    monthly_count: 1,
    credits_remaining: 0,
    session_id: "sess-1",
  };
}

function fakeResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function expectWidestRender(container: HTMLElement) {
  expect(screen.getByText(LABEL)).not.toBeNull();
  expect(screen.getByText(WIDEST_HINT)).not.toBeNull();
  expect(screen.queryByText(NARROW_HINT)).toBeNull();
  expect(container.textContent ?? "").not.toMatch(/f\/\s*widest/i);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("normaliseAperture", () => {
  it("turns the unknown-lens label into null", () => {
    expect(normaliseAperture(LABEL)).toBeNull();
  });

  it("keeps a real aperture in the wire format unchanged", () => {
    expect(normaliseAperture("f/5.6")).toBe("f/5.6");
    expect(normaliseAperture("f/1.8")).toBe("f/1.8");
    expect(normaliseAperture("f/2")).toBe("f/2");
    expect(normaliseAperture("f/16")).toBe("f/16");
  });

  it("keeps null as null", () => {
    expect(normaliseAperture(null)).toBeNull();
  });

  it("rejects anything that is not a finite positive f-number in the wire format", () => {
    for (const value of [undefined, "", "5.6", "f/", "f/0", "f/-2", "f/NaN", "f/Infinity", "F/5.6", " f/5.6", 5.6]) {
      expect(normaliseAperture(value)).toBeNull();
    }
  });
});

describe("requestSettings — aperture on an ok response", () => {
  it("the label comes back as null", async () => {
    vi.spyOn(global, "fetch").mockResolvedValue(fakeResponse(200, okBody(LABEL)));
    const result = await requestSettings("sunny portrait", null);
    expect(result).toMatchObject({ status: "ok", aperture: null });
  });

  it("a real aperture in the wire format comes back unchanged", async () => {
    vi.spyOn(global, "fetch").mockResolvedValue(fakeResponse(200, okBody("f/5.6")));
    const result = await requestSettings("sunny portrait", null);
    expect(result).toMatchObject({ status: "ok", aperture: "f/5.6" });
  });

  it("null stays null", async () => {
    vi.spyOn(global, "fetch").mockResolvedValue(fakeResponse(200, okBody(null)));
    const result = await requestSettings("sunny portrait", null);
    expect(result).toMatchObject({ status: "ok", aperture: null });
  });
});

describe("render — unknown-lens aperture", () => {
  it("the raw server label through the client renders the widest copy, no f/ prefix", async () => {
    vi.spyOn(global, "fetch").mockResolvedValue(fakeResponse(200, okBody(LABEL)));
    const result = await requestSettings("sunny portrait", null);

    const { container } = render(
      <ToastProvider>
        <AssistantResponse response={result} />
      </ToastProvider>,
    );

    expectWidestRender(container);
  });

  it("a reloaded history row holding the label renders the same way", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      expect(String(input)).toBe("/api/sessions/sess-1");
      return fakeResponse(200, {
        messages: [
          {
            message_id: "m1",
            role: "user",
            content: { text: "sunny portrait" },
            created_at: "2026-12-01T10:00:00Z",
          },
          {
            message_id: "m2",
            role: "assistant",
            content: okBody(LABEL),
            created_at: "2026-12-01T10:00:01Z",
          },
        ],
      });
    });

    const ref = createRef<SessionViewHandle>();
    const { container } = render(
      <ToastProvider>
        <SessionView ref={ref} />
      </ToastProvider>,
    );

    await act(async () => {
      await ref.current!.loadSession("sess-1");
    });

    await waitFor(() => expect(screen.getByText(LABEL)).not.toBeNull());
    expectWidestRender(container);
  });
});

describe("copy-all — null aperture", () => {
  it("reads the widest copy with no f/ prefix", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const response = { ...okBody(null) } as unknown as ExposureSettingsResponseOk;
    render(
      <ToastProvider>
        <AssistantResponse response={response} />
      </ToastProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy all" }));
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0][0] as string;
    expect(copied.startsWith(`ISO 100 · ${LABEL} · 1/2500 · `)).toBe(true);
    expect(copied).not.toMatch(/f\//);
  });
});
