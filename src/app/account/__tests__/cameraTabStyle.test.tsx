// @vitest-environment jsdom
// The account Camera tab saves the gear fields and the shooting style through
// the one sticky save bar. Each save stands on its own: a failure in one keeps
// only that part unsaved, and says which part it was.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import AccountSettings from "../AccountSettings";
import { DEFAULT_SHOOTING_STYLE } from "@/lib/contract/types";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ auth: { getUser: async () => ({ data: { user: null } }) } }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const PLAIN = "Those choices don’t work together. Check that your starting ISO isn’t higher than your ISO limit.";
const NULLS = {
  aperturePreferred: null,
  apertureBandWide: null,
  apertureBandNarrow: null,
  isoPreferred: null,
  isoSoftMax: null,
  handheldFloorMinS: null,
};

type PutReply = { status: number; body: unknown };

function stubFetch({ isoBase = 100, structuredPut = { status: 200, body: {} } as PutReply } = {}) {
  const structured = { cropFactor: 1, ibisStops: null, isoBase, isoMode: "auto", isoValue: null, isoMax: null, lenses: [] };
  const profile = { body: "Canon R6", lenses: null, flash: null, notes: null };
  let reply = structuredPut;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/camera-profile" && init?.method === "PUT") {
      const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
      if ("structured" in sent) return new Response(JSON.stringify(reply.body), { status: reply.status });
      return new Response(JSON.stringify({ ...profile, ...sent }), { status: 200 });
    }
    if (url === "/api/camera-profile") {
      return new Response(
        JSON.stringify({
          profile,
          structured,
          style: NULLS,
          styleResolved: { ...DEFAULT_SHOOTING_STYLE, isoPreferred: isoBase },
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    setStructuredPut(next: PutReply) {
      reply = next;
    },
  };
}

function puts(fetchMock: ReturnType<typeof stubFetch>["fetchMock"]) {
  return fetchMock.mock.calls
    .filter(([url, init]) => url === "/api/camera-profile" && init?.method === "PUT")
    .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
}

async function openCameraTab() {
  render(<AccountSettings email="person@example.com" newEmail={null} />);
  fireEvent.click(screen.getByRole("tab", { name: "Camera" }));
  await screen.findByRole("radiogroup", { name: "Your usual look" });
}

function editGearAndStyle() {
  fireEvent.change(document.getElementById("camera-body") as HTMLInputElement, { target: { value: "Canon R5" } });
  fireEvent.click(within(screen.getByRole("radiogroup", { name: "Your usual look" })).getByRole("radio", { name: "Portrait" }));
}

async function clickSaveBar() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  });
}

describe("account Camera tab: one save bar for gear and style", () => {
  it("has one save bar, and saving sends both the legacy fields and the style", async () => {
    const { fetchMock } = stubFetch();
    await openCameraTab();
    editGearAndStyle();

    expect(screen.getAllByRole("button", { name: /^save/i })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    await clickSaveBar();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());

    const sent = puts(fetchMock);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ body: "Canon R5" });
    expect(sent[0]).not.toHaveProperty("structured");
    expect(sent[1].structured).toMatchObject({ aperturePreferred: 2, apertureBandWide: 1.4, apertureBandNarrow: 2.8 });
  });

  it("style save fails while the legacy save succeeds → only the style stays unsaved, named", async () => {
    const { fetchMock, setStructuredPut } = stubFetch({ structuredPut: { status: 500, body: { error: "server_error" } } });
    await openCameraTab();
    editGearAndStyle();
    await clickSaveBar();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/shooting style wasn.t saved/i);
    expect(screen.queryByText(/camera and lenses weren.t saved/i)).toBeNull();
    expect(screen.getByText(/camera saved .* shooting style wasn.t/i)).toBeTruthy();
    // The bar stays for the style; the style choice is kept.
    expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy();
    expect(
      within(screen.getByRole("radiogroup", { name: "Your usual look" }))
        .getByRole("radio", { name: "Portrait" })
        .getAttribute("aria-checked"),
    ).toBe("true");

    // Saving again sends only the style: the gear is no longer unsaved.
    setStructuredPut({ status: 200, body: {} });
    await clickSaveBar();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());
    const sent = puts(fetchMock);
    expect(sent).toHaveLength(3);
    expect(sent.filter((b) => !("structured" in b))).toHaveLength(1);
  });

  it("a server validation error shows the plain sentence, not the server text", async () => {
    const serverText = "isoSoftMax must be at least isoPreferred.";
    stubFetch({ structuredPut: { status: 400, body: { error: "validation", message: serverText } } });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    await openCameraTab();
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Your usual look" })).getByRole("radio", { name: "Landscape" }));
    await clickSaveBar();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(PLAIN);
    expect(screen.queryByText(serverText, { exact: false })).toBeNull();
    expect(consoleError).toHaveBeenCalledWith(expect.any(String), serverText);
  });

  it("base ISO 200 → Starting ISO offers Base (200) and 400, with no second 200", async () => {
    stubFetch({ isoBase: 200 });
    await openCameraTab();
    const radios = within(screen.getByRole("radiogroup", { name: "Starting ISO" })).getAllByRole("radio");
    expect(radios.map((r) => r.textContent)).toEqual(["Base 200", "400"]);
    expect(radios.filter((r) => r.textContent?.includes("200"))).toHaveLength(1);
  });

  it("offline disables the save bar with its one-line reason", async () => {
    stubFetch();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await openCameraTab();
    editGearAndStyle();
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/you.re offline/i)).toBeTruthy();
  });
});
