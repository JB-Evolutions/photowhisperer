// @vitest-environment jsdom
// The ±1 stop nudge on the ISO cube, driven through the rendered card. ISO is
// the only setting with a nudge; it moves ISO alone, so ISO's own limits (the
// camera's base and the user's ceiling) are the only ones it can reach.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import AppShell from "../AppShell";
import AssistantResponse from "../AssistantResponse";
import { ToastProvider } from "../useToast";
import type { BodyProfile } from "@/lib/contract/types";
import type { ExposureSettingsResponseOk } from "@/lib/settingsClient";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {}, refresh() {} }),
  usePathname: () => "/app",
}));

const BRIGHTER = "one stop brighter";
const DARKER = "one stop darker";
const LOCKED = "ISO is locked in your camera settings";

const AUTO: BodyProfile = {
  label: "",
  cropFactor: 1,
  ibisStops: null,
  isoBase: 100,
  isoMode: "auto",
  isoValue: null,
  isoMax: null,
};
const capped = (isoMax: number): BodyProfile => ({ ...AUTO, isoMode: "capped", isoMax });

function okResponse(iso: number) {
  return {
    status: "ok",
    iso,
    aperture: "f/4",
    shutter_speed: "1/80",
    white_balance: "daylight",
    color_temperature: "5500K",
    assumptions: [],
    warnings: [],
    credits_used: false,
    monthly_count: 1,
    credits_remaining: 0,
    session_id: "sess-1",
  } as unknown as ExposureSettingsResponseOk;
}

function card(iso: number, body?: BodyProfile | null) {
  return (
    <ToastProvider>
      <AssistantResponse response={okResponse(iso)} body={body} />
    </ToastProvider>
  );
}

const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const click = (name: string) => fireEvent.click(button(name));
const expectIso = (iso: number) => expect(screen.getByText(String(iso))).not.toBeNull();

function expectBlocked(reason: string) {
  const el = button(reason);
  expect(el.disabled).toBe(true);
  expect(el.title).toBe(reason);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ISO nudge — third-stop starts", () => {
  it.each([
    [640, 1250, 320],
    [1250, 2500, 640],
    [500, 1000, 250],
    [2000, 4000, 1000],
  ])("ISO %i goes to %i and %i", (iso, up, down) => {
    render(card(iso, AUTO));
    click(BRIGHTER);
    expectIso(up);
    click(DARKER);
    expectIso(iso);
    click(DARKER);
    expectIso(down);
  });

  it("copy-all carries the nudged third-stop ISO and leaves aperture and shutter alone", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(card(640, AUTO));
    click(BRIGHTER);
    await act(async () => click("Copy all"));
    expect(writeText).toHaveBeenCalledWith("ISO 1250 (adjusted) · f/4 · 1/80 · 5500K (Daylight)");
  });

  it("a cap between two camera steps nudges from the nearest step", () => {
    render(card(3000, capped(3000)));
    expectBlocked("At ISO ceiling (3000)");
    click(DARKER);
    expectIso(1600);
  });
});

describe("ISO nudge — full-stop starts are unchanged", () => {
  it.each([
    [200, 400, 100],
    [400, 800, 200],
    [800, 1600, 400],
    [1600, 3200, 800],
    [3200, 6400, 1600],
  ])("ISO %i goes to %i and %i", (iso, up, down) => {
    render(card(iso));
    click(BRIGHTER);
    expectIso(up);
    click(DARKER);
    expectIso(iso);
    click(DARKER);
    expectIso(down);
  });

  it("stops at one stop either side of the metered value, and says so", () => {
    render(card(800, AUTO));
    click(BRIGHTER);
    expectBlocked("Already one stop brighter");
    click(DARKER);
    click(DARKER);
    expectBlocked("Already one stop darker");
  });

  it("arrow keys nudge, and do nothing at a limit", () => {
    render(card(100, AUTO));
    const cube = button("At base ISO (100)");
    fireEvent.keyDown(cube, { key: "ArrowLeft" });
    expectIso(100);
    fireEvent.keyDown(cube, { key: "ArrowRight" });
    expectIso(200);
  });
});

describe("ISO nudge — limits", () => {
  it("at the default ceiling, only brighter is disabled", () => {
    render(card(6400, AUTO));
    expectBlocked("At ISO ceiling (6400)");
    expect(button(DARKER).disabled).toBe(false);
  });

  it("the default limits apply when there is no profile", () => {
    render(card(6400, null));
    expectBlocked("At ISO ceiling (6400)");
    cleanup();
    render(card(100, null));
    expectBlocked("At base ISO (100)");
  });

  it("a higher cap lets the nudge past 6400, up to the cap", () => {
    render(card(6400, capped(12800)));
    click(BRIGHTER);
    expectIso(12800);
    expectBlocked("At ISO ceiling (12800)");
  });

  it("a lower cap stops the nudge at the cap", () => {
    render(card(3200, capped(3200)));
    expectBlocked("At ISO ceiling (3200)");
  });

  it("a whole stop that would overshoot the ceiling is disabled, not shortened", () => {
    render(card(5000, AUTO));
    expectBlocked("Within a stop of ISO ceiling (6400)");
  });

  it("at base ISO, only darker is disabled", () => {
    render(card(100, AUTO));
    expectBlocked("At base ISO (100)");
    expect(button(BRIGHTER).disabled).toBe(false);
  });

  it("a whole stop that would undershoot base ISO is disabled", () => {
    render(card(160, AUTO));
    expectBlocked("Within a stop of base ISO (100)");
  });

  it("the camera's own base ISO is used, not 100", () => {
    render(card(200, { ...AUTO, isoBase: 200 }));
    expectBlocked("At base ISO (200)");
    cleanup();
    render(card(100, { ...AUTO, isoBase: 50 }));
    click(DARKER);
    expectIso(50);
  });

  it("a locked ISO can't be nudged either way", () => {
    render(card(400, { ...AUTO, isoMode: "locked", isoValue: 400 }));
    const locked = screen.getAllByRole("button", { name: LOCKED }) as HTMLButtonElement[];
    expect(locked.map((el) => el.disabled)).toEqual([true, true]);
  });

  it("past the end of the camera scale the button is disabled with a reason", () => {
    render(card(102400, capped(204800)));
    expectBlocked("No standard ISO one stop brighter");
  });

  it("a nudge made before the profile loads is dropped if the profile rules it out", () => {
    const { rerender } = render(card(3200, null));
    click(BRIGHTER);
    expectIso(6400);
    rerender(card(3200, capped(3200)));
    expectIso(3200);
    expectBlocked("At ISO ceiling (3200)");
  });
});

describe("ISO nudge — the reason shows as a caption under the cube", () => {
  // Every reason a direction can be disabled for. The cube itself says "ISO".
  const ANY_REASON = /ISO ceiling|base ISO|ISO is locked|Already one stop|No standard ISO/;
  const captions = () => screen.queryAllByText(ANY_REASON).map((el) => el.textContent);

  it.each([
    ["at the ceiling", 6400, AUTO, "At ISO ceiling (6400)"],
    ["at the user's own ceiling", 3200, capped(3200), "At ISO ceiling (3200)"],
    ["at base", 100, AUTO, "At base ISO (100)"],
    ["at the camera's own base", 200, { ...AUTO, isoBase: 200 }, "At base ISO (200)"],
    ["within a stop of the ceiling", 5000, AUTO, "Within a stop of ISO ceiling (6400)"],
    ["within a stop of the user's own ceiling", 10000, capped(12800), "Within a stop of ISO ceiling (12800)"],
    ["within a stop of base", 160, AUTO, "Within a stop of base ISO (100)"],
    ["locked, shown once for both directions", 400, { ...AUTO, isoMode: "locked" as const, isoValue: 400 }, LOCKED],
  ])("%s", (_name, iso, body, reason) => {
    render(card(iso, body));
    expect(captions()).toEqual([reason]);
  });

  it("is absent when both directions are enabled, and comes and goes with the nudge", () => {
    render(card(3200, AUTO));
    expect(captions()).toEqual([]);
    click(BRIGHTER);
    expect(captions()).toEqual(["At ISO ceiling (6400)"]);
    click(DARKER);
    expect(captions()).toEqual([]);
  });

  it("gives both reasons, darker first, when they differ", () => {
    render(card(125, capped(200)));
    expect(captions()).toEqual(["Within a stop of base ISO (100) · Within a stop of ISO ceiling (200)"]);
  });
});

describe("ISO nudge — limits come from the saved camera profile", () => {
  it("the app shell passes the profile's cap down to the cube", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => ({
      ok: true,
      status: 200,
      json: async () =>
        String(input) === "/api/camera-profile"
          ? { structured: { ...capped(12800), lenses: [] } }
          : { messages: [{ message_id: "m1", role: "assistant", content: okResponse(6400), created_at: "" }] },
    }));
    render(
      <AppShell
        account={null}
        sessions={[{ session_id: "sess-1", title: "Dark street", updated_at: "2026-12-01T10:00:00Z" }]}
        hasMore={false}
        loading={false}
        userEmail=""
        accountError={false}
        sessionsError={false}
      />,
    );
    await act(async () => fireEvent.click(screen.getAllByText("Dark street")[0]));
    click(BRIGHTER);
    expectIso(12800);
    expectBlocked("At ISO ceiling (12800)");
  });
});
