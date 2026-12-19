import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createElement as h } from "react";
import stringWidth from "string-width";
import { afterEach, beforeEach, describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import render from "../ink/render.js";
import { LoginTUI } from "../components/login-tui.js";
import { signInWithApiKey } from "../account/account-login.js";
import { signInWithBrowser } from "../account/browser-auth.js";

vi.mock("../utils/clipboard-text.js", () => ({ getClipboardText: vi.fn() }));
import { getClipboardText } from "../utils/clipboard-text.js";
import { setKeyLabelStyle } from "../utils/key-labels.js";

// Pin how keys are written so these assertions read the same on every platform.
beforeAll(() => setKeyLabelStyle({ platform: "mac", glyphs: true }));
afterAll(() => setKeyLabelStyle());

vi.mock("../account/account-login.js", () => ({ signInWithApiKey: vi.fn() }));
vi.mock("../account/browser-auth.js", async original => ({
  ...await original<typeof import("../account/browser-auth.js")>(), signInWithBrowser: vi.fn(),
}));
const signIn = vi.mocked(signInWithApiKey);
const browserSignIn = vi.mocked(signInWithBrowser);
const cleanups: (() => void)[] = [];
beforeEach(() => {
  signIn.mockReset().mockResolvedValue({ accountId: "acct", email: "you@example.test", status: "active" });
  browserSignIn.mockReset().mockResolvedValue({ accountId: "acct", email: "you@example.test", status: "active" });
});
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

async function mount(openBrowser = vi.fn(async (_url: string) => true)) {
  const chunks: string[] = [];
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, columns: 100, rows: 30,
    write: (s: string) => { chunks.push(s); return true; } }) as unknown as NodeJS.WriteStream;
  const stream = Object.assign(new PassThrough(), { isTTY: true, isRaw: false,
    setRawMode(value: boolean) { this.isRaw = value; return this; } });
  const onDone = vi.fn();
  const instance = render(h(LoginTUI, { accountService: "https://staging.example/base/", openBrowser, onDone }),
    { stdout, stdin: stream as unknown as NodeJS.ReadStream, patchConsole: false, exitOnCtrlC: false });
  cleanups.push(() => { instance.unmount(); stream.end(); stream.destroy(); });
  const settle = async () => { await new Promise(r => setTimeout(r, 80)); await instance.waitUntilRenderFlush(); };
  const key = async (s: string) => { stream.write(s); await settle(); };
  await settle();
  const mouse = (label: string, button: number, suffix: "M" | "m" = "M") => {
    const frame = chunks.map(s => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")).filter(s => s.includes("Sign in to your Agav account")).at(-1) ?? "";
    const lines = frame.split("\n");
    const row = lines.findIndex(line => line.includes(label));
    expect(row, `rendered position of ${label}`).toBeGreaterThanOrEqual(0);
    const line = lines[row]!;
    const column = stringWidth(line.slice(0, line.indexOf(label))) + 1;
    return `\x1b[<${button};${column};${row + 1}${suffix}`;
  };
  const clickSequence = (label: string) => mouse(label, 0) + mouse(label, 0, "m");
  return { instance, stream, key, settle, onDone, openBrowser, mouse, clickSequence, output: () => chunks.join("") };
}
const START = "\x1b[200~", END = "\x1b[201~";
const KEY = "agav_sk_mykey123456";

async function pasteScreen(ui: Awaited<ReturnType<typeof mount>>) {
  await ui.key("2"); await ui.key("\r");
  expect(ui.output()).toContain("Paste your Agav API key");
}

describe("login wizard", () => {
  it("renders both options, subtitle and keyboard hints", async () => {
    const ui = await mount();
    expect(ui.output()).toContain("Sign in with your Agav account");
    expect(ui.output()).toContain("Paste an Agav API key");
    expect(ui.output()).toContain("1/2 Select");
    expect(ui.output()).toContain("Agav subscription");
  });

  it("numeric 2 opens secure entry without a browser and submits real framed paste", async () => {
    const ui = await mount(); await pasteScreen(ui);
    expect(ui.openBrowser).not.toHaveBeenCalled();
    await ui.key(START + KEY + END); await ui.key("\r");
    expect(signIn).toHaveBeenCalledExactlyOnceWith(KEY, { accountService: "https://staging.example/base/", signal: expect.any(AbortSignal) });
    expect(ui.output()).not.toContain(KEY);
    expect(ui.onDone).toHaveBeenCalledWith({ cancelled: false, message: expect.stringContaining("you@example.test") });
  });

  it("opens isolated key entry with a click and ignores other mouse reports during entry", async () => {
    const ui = await mount();
    expect(ui.output()).toContain("\x1b[?1003h");
    const browserRow = ui.clickSequence("1. Sign in with your Agav account");
    await ui.key(ui.clickSequence("2. Paste an Agav API key") + browserRow);
    expect(ui.output()).toContain("Paste your Agav API key");
    expect(ui.output().split("\x1b[?1003h").at(-1)).toContain("\x1b[?1003l");
    expect(ui.output()).toContain("\x1b[?1006l");
    await ui.key(browserRow + "\x1b[<35;15;10M"); // Reports arriving after Ink suspends stay out of the key.
    expect(browserSignIn).not.toHaveBeenCalled();
    expect(ui.onDone).not.toHaveBeenCalled();
    await ui.key(START + KEY + END + "\r");
    expect(signIn).toHaveBeenCalledExactlyOnceWith(KEY, { accountService: "https://staging.example/base/", signal: expect.any(AbortSignal) });
    expect(ui.output()).not.toContain(KEY);
  });

  it("navigates the menu by wheel without launching and cancels by click", async () => {
    const ui = await mount();
    await ui.key(ui.mouse("1. Sign in with your Agav account", 65));
    expect(ui.output()).toContain("❯ 2. Paste an Agav API key");
    expect(signIn).not.toHaveBeenCalled();
    expect(browserSignIn).not.toHaveBeenCalled();
    await ui.key(ui.clickSequence("Esc/⌃C Cancel"));
    expect(ui.onDone).toHaveBeenCalledExactlyOnceWith({ cancelled: true });
  });

  it("submits Windows Ctrl-V through the isolated reader, without exposing the key", async () => {
    vi.mocked(getClipboardText).mockResolvedValueOnce(KEY + "\r\n");
    const ui = await mount(); await pasteScreen(ui);
    await ui.key("\x16");
    expect(signIn).not.toHaveBeenCalled();
    expect(ui.output()).not.toContain(KEY);
    await ui.key("\r");
    expect(signIn).toHaveBeenCalledExactlyOnceWith(KEY, { accountService: "https://staging.example/base/", signal: expect.any(AbortSignal) });
    expect(ui.output()).not.toContain(KEY);
    expect(ui.onDone).toHaveBeenCalledWith({ cancelled: false, message: expect.stringContaining("you@example.test") });
  });

  it("delayed split opener remains isolated, including cancellation and split close", async () => {
    const ui = await mount(); await pasteScreen(ui);
    await ui.key("\x1b"); // > Ink's old 50ms timeout
    expect(ui.onDone).not.toHaveBeenCalled();
    await ui.key("[200~" + KEY);
    await ui.key("\x03");
    expect(ui.onDone).not.toHaveBeenCalled();
    await ui.key("secret_tail\x1b[20");
    expect(ui.onDone).not.toHaveBeenCalled();
    await ui.key("1~");
    expect(ui.onDone).toHaveBeenCalledExactlyOnceWith({ cancelled: true });
    expect(signIn).not.toHaveBeenCalled();
    expect(ui.output()).not.toContain(KEY);
    expect(ui.output()).not.toContain("secret_tail");
  });

  it("Esc then Enter cancels secure entry", async () => {
    const ui = await mount(); await pasteScreen(ui);
    await ui.key("\x1b"); expect(ui.onDone).not.toHaveBeenCalled();
    await ui.key("\r"); expect(ui.onDone).toHaveBeenCalledWith({ cancelled: true });
  });

  it("option 1 runs the browser flow: shows the code, waits, and signs in without a pasted key", async () => {
    browserSignIn.mockImplementation(async (o) => {
      o.onPrompt({ userCode: "ABCD-2345", verificationUrl: "https://staging.example/base/cli-auth", openedBrowser: true });
      return { accountId: "acct", email: "you@example.test", status: "active" };
    });
    const ui = await mount();
    await ui.key("\r"); // option 1 selected by default
    expect(signIn).not.toHaveBeenCalled();
    expect(browserSignIn).toHaveBeenCalledTimes(1);
    // The wizard passes the resolved service + its openBrowser into the flow.
    expect(browserSignIn.mock.calls[0]![0]).toMatchObject({ accountService: "https://staging.example/base/", openBrowser: ui.openBrowser });
    expect(ui.output()).toContain("ABCD-2345");
    expect(ui.onDone).toHaveBeenCalledWith({ cancelled: false, message: expect.stringContaining("you@example.test") });
  });

  it("option 1 shows the manual URL when the browser can't open, then cancels on Esc", async () => {
    browserSignIn.mockImplementation(async (o) => {
      o.onPrompt({ userCode: "WXYZ-6789", verificationUrl: "https://staging.example/base/cli-auth", openedBrowser: false });
      return await new Promise(() => {}); // stay waiting
    });
    const ui = await mount();
    await ui.key("\r");
    expect(ui.output()).toContain("Couldn't open a browser");
    expect(ui.output()).toContain("https://staging.example/base/cli-auth");
    await ui.key("\x1b");
    const signal = browserSignIn.mock.calls[0]![0].signal!;
    expect(signal.aborted).toBe(true);
    expect(ui.onDone).toHaveBeenCalledExactlyOnceWith({ cancelled: true });
  });

  it("option 1 surfaces a denial/timeout message and offers retry", async () => {
    const { AccountError } = await import("../account/types.js");
    browserSignIn.mockRejectedValueOnce(new AccountError("Sign-in was declined in the browser."));
    const ui = await mount();
    await ui.key("\r");
    expect(ui.output()).toContain("declined");
    browserSignIn.mockResolvedValueOnce({ accountId: "acct", email: "you@example.test", status: "active" });
    await ui.key("r"); // retry stays on option 1 (browser flow)
    expect(browserSignIn).toHaveBeenCalledTimes(2);
    expect(ui.onDone).toHaveBeenCalledWith({ cancelled: false, message: expect.stringContaining("you@example.test") });
  });

  it("shows acknowledgement failure and retry even after post-commit cancellation", async () => {
    const { AccountAcknowledgementError } = await import("../account/browser-auth.js");
    let fail!: (error: Error) => void;
    browserSignIn.mockImplementation(async o => {
      o.onStatus?.("saving");
      return new Promise((_resolve, reject) => { fail = reject; });
    });
    const ui = await mount();
    await ui.key("\r");
    await ui.key("\x03");
    expect(ui.onDone).not.toHaveBeenCalled();
    fail(new AccountAcknowledgementError());
    await ui.settle();
    expect(ui.onDone).not.toHaveBeenCalled();
    expect(ui.output()).toContain("could not confirm sign-in");
    browserSignIn.mockResolvedValueOnce({ accountId: "acct", email: null, status: "active" });
    await ui.key("r");
    expect(ui.onDone).toHaveBeenCalledWith({ cancelled: false, message: expect.stringContaining("Signed in") });
  });

  it("locks option-1 launch synchronously (coalesced Enters start one flow)", async () => {
    browserSignIn.mockImplementation(async () => new Promise(() => {})); // never resolves
    const ui = await mount();
    await ui.key("\r\r");
    expect(browserSignIn).toHaveBeenCalledTimes(1);
    await ui.key("\x1b");
    expect(ui.onDone).toHaveBeenCalledExactlyOnceWith({ cancelled: true });
  });

  it.each(["\x1b", "\x03"])("cancels validation with %j and forwards an abort signal", async cancel => {
    signIn.mockImplementation((_key, opts) => new Promise((_resolve, reject) => {
      opts!.signal!.addEventListener("abort", () => reject(Error("aborted")), { once: true });
    }));
    const ui = await mount(); await pasteScreen(ui);
    await ui.key(START + KEY + END + "\r");
    expect(ui.output()).toContain("Validating and saving your account");
    const signal = signIn.mock.calls[0]![1]!.signal!;
    await ui.key(cancel);
    expect(signal.aborted).toBe(true);
    expect(ui.onDone).toHaveBeenCalledExactlyOnceWith({ cancelled: true });
  });

  it("aborts on unmount and ignores a late result", async () => {
    let complete!: (identity: { accountId: string; email: null; status: string }) => void;
    signIn.mockImplementation(() => new Promise(r => { complete = r; }));
    const ui = await mount(); await pasteScreen(ui);
    await ui.key(KEY + "\r");
    const signal = signIn.mock.calls[0]![1]!.signal!;
    ui.instance.unmount(); expect(signal.aborted).toBe(true);
    complete({ accountId: "late", email: null, status: "active" }); await Promise.resolve();
    expect(ui.onDone).not.toHaveBeenCalled();
  });

  it("reports successful commit despite late cancellation", async () => {
    let complete!: (identity: { accountId: string; email: null; status: string }) => void;
    signIn.mockImplementation(() => new Promise(r => { complete = r; }));
    const ui = await mount(); await pasteScreen(ui); await ui.key(KEY + "\r");
    await ui.key("\x03"); expect(ui.onDone).not.toHaveBeenCalled();
    complete({ accountId: "committed", email: null, status: "active" }); await ui.settle();
    expect(ui.onDone).toHaveBeenCalledWith({ cancelled: false, message: expect.stringContaining("Signed in") });
  });

  it.each([
    "That isn't a valid Agav API key (it may be wrong or revoked).",
    "The Agav account service is temporarily unavailable. Please try again.",
    "Could not reach the Agav account service. Check your connection and try again.",
    "Signed in, but could not save your account locally. Check local storage permissions and try again.",
  ])("shows the specific account failure: %s", async message => {
    const { AccountError } = await import("../account/types.js");
    signIn.mockRejectedValueOnce(new AccountError(message));
    const ui = await mount(); await pasteScreen(ui); await ui.key(KEY + "\r");
    // The terminal wraps long messages; assert their text without frame padding.
    const text = ui.output().replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\s*│\s*\n\s*│\s*/g, "");
    expect(text).toContain(message);
    expect(ui.output()).not.toContain(KEY);
    expect(ui.onDone).not.toHaveBeenCalled();
  });

  it("shows safe retry guidance and collects a fresh key after failure", async () => {
    signIn.mockRejectedValueOnce(Error(KEY));
    const ui = await mount(); await pasteScreen(ui); await ui.key(KEY + "\r");
    expect(ui.output()).toContain("Could not connect your account");
    expect(ui.output()).not.toContain(KEY);
    await ui.key("r"); await ui.key("agav_sk_freshkey123\r");
    expect(signIn).toHaveBeenCalledTimes(2);
    expect(signIn.mock.calls[1]![0]).toBe("agav_sk_freshkey123");
  });
});
