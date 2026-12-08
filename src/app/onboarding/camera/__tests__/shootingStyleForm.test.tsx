// @vitest-environment jsdom
// Shooting-style step: the four rows, their defaults, off-list values, and the
// save, skip, load-failure and offline states — on the form itself, and through
// the onboarding page so the PUT body is checked where it is built.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import ShootingStyleForm, { type StyleLoad } from "../ShootingStyleForm";
import { DEFAULT_SHOOTING_STYLE, type ShootingStyle } from "@/lib/contract/types";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  push.mockReset();
});

const DEFAULTS: ShootingStyle = { ...DEFAULT_SHOOTING_STYLE };
const ready = (resolved: ShootingStyle = DEFAULTS): StyleLoad => ({ status: "ready", resolved });

function isDisabled(el: HTMLElement): boolean {
  return (el as HTMLButtonElement).disabled;
}

function group(name: string) {
  return screen.getByRole("radiogroup", { name });
}

function radio(groupName: string, name: string) {
  return within(group(groupName)).getByRole("radio", { name });
}

function checkedIn(groupName: string): string | null {
  const el = within(group(groupName))
    .getAllByRole("radio")
    .find((r) => r.getAttribute("aria-checked") === "true");
  return el?.textContent ?? null;
}

describe("ShootingStyleForm", () => {
  it("nothing saved → the four defaults are selected", () => {
    render(<ShootingStyleForm mode="onboarding" isoBase={100} load={ready()} onSubmit={vi.fn()} online />);
    expect(checkedIn("Your usual look")).toBe("General");
    expect(checkedIn("Starting ISO")).toBe("100");
    expect(checkedIn("Raise ISO freely up to")).toBe("800");
    expect(checkedIn("Slowest handheld shutter")).toBe("1/80");
  });

  it("choosing Landscape sends 8, 5.6 and 11 together", async () => {
    const onSubmit = vi.fn().mockResolvedValue({ ok: true });
    render(<ShootingStyleForm mode="onboarding" isoBase={100} load={ready()} onSubmit={onSubmit} online />);
    fireEvent.click(radio("Your usual look", "Landscape"));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toEqual({
      aperturePreferred: 8,
      apertureBandWide: 5.6,
      apertureBandNarrow: 11,
      isoPreferred: null,
      isoSoftMax: 800,
      handheldFloorMinS: 1 / 80,
    });
  });

  it("Skip calls onSkip and never submits", () => {
    const onSubmit = vi.fn();
    const onSkip = vi.fn();
    render(
      <ShootingStyleForm mode="onboarding" isoBase={100} load={ready()} onSubmit={onSubmit} onSkip={onSkip} online />,
    );
    fireEvent.click(radio("Your usual look", "Portrait"));
    fireEvent.click(screen.getByRole("button", { name: "Skip this step" }));
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("starting ISO 400 disables soft-max options below it; 400 stays enabled", () => {
    // An off-list soft max of 200 gives the row something below 400 to disable.
    render(
      <ShootingStyleForm
        mode="settings"
        isoBase={100}
        load={ready({ ...DEFAULTS, isoSoftMax: 200 })}
        onSubmit={vi.fn()}
        online
      />,
    );
    expect(isDisabled(radio("Raise ISO freely up to", "200"))).toBe(false);
    fireEvent.click(radio("Starting ISO", "400"));
    expect(isDisabled(radio("Raise ISO freely up to", "200"))).toBe(true);
    expect(isDisabled(radio("Raise ISO freely up to", "400"))).toBe(false);
    expect(isDisabled(radio("Raise ISO freely up to", "800"))).toBe(false);
    // The selection moved off the now-invalid 200 instead of sitting disabled.
    expect(checkedIn("Raise ISO freely up to")).toBe("400");
  });

  it("body with isoBase 200 hides nothing above it and shows Base as 200", () => {
    render(
      <ShootingStyleForm
        mode="settings"
        isoBase={200}
        load={ready({ ...DEFAULTS, isoPreferred: 200 })}
        onSubmit={vi.fn()}
        online
      />,
    );
    const labels = within(group("Starting ISO")).getAllByRole("radio").map((r) => r.textContent);
    expect(labels).toEqual(["200", "400"]);
    expect(checkedIn("Starting ISO")).toBe("200");
    expect(within(group("Raise ISO freely up to")).getAllByRole("radio").every((r) => !r.hasAttribute("disabled"))).toBe(
      true,
    );
  });

  it("an off-list saved value renders as its own selected segment and is sent back unchanged", async () => {
    const onSubmit = vi.fn().mockResolvedValue({ ok: true });
    const offList: ShootingStyle = {
      aperturePreferred: 3.2,
      apertureBandWide: 2,
      apertureBandNarrow: 5.6,
      isoPreferred: 100,
      isoSoftMax: 1000,
      handheldFloorMinS: 1 / 100,
    };
    render(<ShootingStyleForm mode="onboarding" isoBase={100} load={ready(offList)} onSubmit={onSubmit} online />);
    expect(checkedIn("Your usual look")).toBe("f/3.2");
    expect(checkedIn("Raise ISO freely up to")).toBe("1000");
    expect(checkedIn("Slowest handheld shutter")).toBe("1/100");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      aperturePreferred: 3.2,
      apertureBandWide: 2,
      apertureBandNarrow: 5.6,
      isoSoftMax: 1000,
      handheldFloorMinS: 1 / 100,
    });
  });

  it("save failure keeps selections and shows the server message with Try again", async () => {
    const onSubmit = vi.fn().mockResolvedValue({ ok: false, message: "isoSoftMax must be at least isoPreferred." });
    render(<ShootingStyleForm mode="settings" isoBase={100} load={ready()} onSubmit={onSubmit} online />);
    const save = screen.getByRole("button", { name: "Save" });
    expect(isDisabled(save)).toBe(true);
    fireEvent.click(radio("Slowest handheld shutter", "1/250"));
    expect(isDisabled(save)).toBe(false);
    fireEvent.click(save);
    expect((await screen.findByRole("alert")).textContent).toContain("isoSoftMax must be at least isoPreferred.");
    expect(isDisabled(screen.getByRole("button", { name: "Try again" }))).toBe(false);
    expect(checkedIn("Slowest handheld shutter")).toBe("1/250");
  });

  it("load failure renders the card and a usable form from defaults", async () => {
    const onSubmit = vi.fn().mockResolvedValue({ ok: true });
    const onRetry = vi.fn();
    render(
      <ShootingStyleForm
        mode="onboarding"
        isoBase={100}
        load={{ status: "failed" }}
        onRetryLoad={onRetry}
        onSubmit={onSubmit}
        online
      />,
    );
    expect(screen.getByText(/couldn.t load your style/i)).toBeTruthy();
    expect(checkedIn("Your usual look")).toBe("General");
    fireEvent.click(radio("Your usual look", "Portrait"));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ aperturePreferred: 2, apertureBandWide: 1.4, apertureBandNarrow: 2.8 });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("settings after a load failure won't save defaults over an unread style", () => {
    render(<ShootingStyleForm mode="settings" isoBase={100} load={{ status: "failed" }} onSubmit={vi.fn()} online />);
    fireEvent.click(radio("Your usual look", "Portrait"));
    expect(isDisabled(screen.getByRole("button", { name: "Save" }))).toBe(true);
    expect(screen.getByText(/saving is paused/i)).toBeTruthy();
  });

  it("offline disables Save with a reason, and Skip still works", () => {
    const onSkip = vi.fn();
    const { unmount } = render(
      <ShootingStyleForm mode="settings" isoBase={100} load={ready()} onSubmit={vi.fn()} online={false} />,
    );
    fireEvent.click(radio("Your usual look", "Portrait"));
    expect(isDisabled(screen.getByRole("button", { name: "Save" }))).toBe(true);
    expect(screen.getByText(/you.re offline/i)).toBeTruthy();
    unmount();

    render(
      <ShootingStyleForm
        mode="onboarding"
        isoBase={100}
        load={ready()}
        onSubmit={vi.fn()}
        onSkip={onSkip}
        online={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Skip this step" }));
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it("loading shows four skeleton rows and no controls", () => {
    render(<ShootingStyleForm mode="onboarding" isoBase={100} load={{ status: "loading" }} onSubmit={vi.fn()} online />);
    expect(screen.queryAllByRole("radiogroup")).toHaveLength(0);
    expect(screen.getByLabelText("Loading your shooting style").children).toHaveLength(4);
  });

  it("arrow keys move the selection within a row", () => {
    render(<ShootingStyleForm mode="onboarding" isoBase={100} load={ready()} onSubmit={vi.fn()} online />);
    fireEvent.keyDown(group("Slowest handheld shutter"), { key: "ArrowRight" });
    expect(checkedIn("Slowest handheld shutter")).toBe("1/125");
    expect(document.activeElement).toBe(radio("Slowest handheld shutter", "1/125"));
  });
});

// ─── Through the onboarding page ─────────────────────────────────────────────

const STYLE_FIELDS = [
  "aperturePreferred",
  "apertureBandWide",
  "apertureBandNarrow",
  "isoPreferred",
  "isoSoftMax",
  "handheldFloorMinS",
];

function stubFetch() {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") return new Response("{}", { status: 200 });
    return new Response(
      JSON.stringify({
        profile: null,
        structured: null,
        style: Object.fromEntries(STYLE_FIELDS.map((f) => [f, null])),
        styleResolved: DEFAULTS,
      }),
      { status: 200 },
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function reachStyleStep() {
  const { default: CameraOnboardingPage } = await import("../page");
  render(<CameraOnboardingPage />);
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByRole("radiogroup", { name: "Your usual look" });
}

function putBody(fetchMock: ReturnType<typeof stubFetch>) {
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
  return JSON.parse(String(call?.[1]?.body)) as { structured: Record<string, unknown> };
}

describe("onboarding style step", () => {
  it("Skip sends no style fields", async () => {
    const fetchMock = stubFetch();
    await reachStyleStep();
    fireEvent.click(screen.getByRole("button", { name: "Skip this step" }));
    expect(screen.getByText("Recommended")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save and start shooting" }));
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/app"));
    const { structured } = putBody(fetchMock);
    for (const field of STYLE_FIELDS) expect(structured).not.toHaveProperty(field);
  });

  it("Continue carries all six fields flat on structured, and the confirm step summarises them", async () => {
    const fetchMock = stubFetch();
    await reachStyleStep();
    fireEvent.click(radio("Your usual look", "Landscape"));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("Landscape · ISO 100–800 · 1/80 handheld")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save and start shooting" }));
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/app"));
    const { structured } = putBody(fetchMock);
    expect(structured).toMatchObject({
      aperturePreferred: 8,
      apertureBandWide: 5.6,
      apertureBandNarrow: 11,
      isoPreferred: null,
      isoSoftMax: 800,
      handheldFloorMinS: 1 / 80,
    });
    expect(structured).not.toHaveProperty("style");
  });
});
