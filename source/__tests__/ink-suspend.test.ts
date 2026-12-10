import {EventEmitter} from "node:events";
import {createElement} from "react";
import {describe, it, expect, vi} from "vitest";
import render, {type Instance} from "../ink/render.js";
import Text from "../ink/components/Text.js";
import useApp from "../ink/hooks/use-app.js";
import usePaste from "../ink/hooks/use-paste.js";
import {
	DISABLE_BRACKETED_PASTE,
	DISABLE_MOUSE_TRACKING,
	ENABLE_BRACKETED_PASTE,
	ENABLE_MOUSE_TRACKING,
	ENTER_ALT_SCREEN,
	ERASE_SCROLLBACK,
	EXIT_ALT_SCREEN,
	SHOW_CURSOR,
} from "../ink/termio/dec.js";

// A raw-stdout picker (/model, /resume) draws to the terminal itself. Ink has
// to stop repainting *before* the picker's first write, otherwise the frame
// React already scheduled lands on top and erases the picker by line count.
// These tests pin that ordering.

type FakeStdout = NodeJS.WriteStream & {chunks: string[]; text: () => string};

const makeStdout = (): FakeStdout => {
	const emitter = new EventEmitter() as unknown as FakeStdout;
	const chunks: string[] = [];
	emitter.chunks = chunks;
	emitter.text = () => chunks.join("");
	emitter.isTTY = true;
	emitter.columns = 80;
	emitter.rows = 24;
	emitter.write = ((data: string) => {
		chunks.push(data);
		return true;
	}) as FakeStdout["write"];
	return emitter;
};

const makeStdin = (): NodeJS.ReadStream => {
	const emitter = new EventEmitter() as unknown as NodeJS.ReadStream;
	emitter.isTTY = true;
	emitter.setRawMode = (() => emitter) as NodeJS.ReadStream["setRawMode"];
	emitter.resume = (() => emitter) as NodeJS.ReadStream["resume"];
	emitter.pause = (() => emitter) as NodeJS.ReadStream["pause"];
	emitter.setEncoding = (() =>
		emitter) as unknown as NodeJS.ReadStream["setEncoding"];
	emitter.read = (() => null) as NodeJS.ReadStream["read"];
	return emitter;
};

const mount = (
	text: string,
	options: {alternateScreen?: boolean} = {},
): {instance: Instance; stdout: FakeStdout; stdin: NodeJS.ReadStream} => {
	const stdout = makeStdout();
	const stdin = makeStdin();
	const instance = render(createElement(Text, null, text), {
		stdout,
		stdin,
		patchConsole: false,
		exitOnCtrlC: false,
		...options,
	});
	return {instance, stdout, stdin};
};

// RIS ("ESC c") is a full terminal reset: it drops the alternate screen buffer,
// mouse tracking, bracketed paste and the kitty keyboard flags. Ink only arms
// those on mount, so a single RIS anywhere in the app permanently hands the
// viewport back to the terminal — native scrollbar returns, agav's own
// wheel-driven ScrollBox goes dead. Nothing may emit it.
const RIS = String.fromCharCode(27) + "c";

describe("ink terminal suspension", () => {
	it("swallows frames committed while suspended, then repaints on resume", async () => {
		const {instance, stdout} = mount("first");
		await instance.waitUntilRenderFlush();
		expect(stdout.text()).toContain("first");

		const resume = instance.suspendTerminal();
		stdout.chunks.length = 0;

		// This is the commit that used to race the picker: it is scheduled before
		// the picker draws and flushes afterwards.
		instance.rerender(createElement(Text, null, "second"));
		await instance.waitUntilRenderFlush();
		expect(stdout.text()).not.toContain("second");

		// The picker's own output survives untouched.
		stdout.write("PICKER");

		resume();
		expect(stdout.text()).toContain("second");

		instance.unmount();
	});

	it("stops listening to stdin while suspended and listens again after", async () => {
		const {instance, stdin} = mount("hello");
		await instance.waitUntilRenderFlush();

		const before = stdin.listenerCount("data");
		expect(before).toBeGreaterThan(0);

		const resume = instance.suspendTerminal();
		expect(stdin.listenerCount("data")).toBe(before - 1);

		resume();
		expect(stdin.listenerCount("data")).toBe(before);

		instance.unmount();
	});

	it("re-resumes stdin, which raw-stdout pickers pause on their way out", async () => {
		const {instance, stdin} = mount("hello");
		await instance.waitUntilRenderFlush();

		const resume = instance.suspendTerminal();
		const resumeSpy = vi.spyOn(stdin, "resume");
		resume();

		expect(resumeSpy).toHaveBeenCalled();
		instance.unmount();
	});

	it("only repaints once nested suspensions have all resumed", async () => {
		const {instance, stdout} = mount("first");
		await instance.waitUntilRenderFlush();

		const outer = instance.suspendTerminal();
		const inner = instance.suspendTerminal();
		instance.rerender(createElement(Text, null, "second"));
		await instance.waitUntilRenderFlush();
		stdout.chunks.length = 0;

		inner();
		expect(stdout.text()).not.toContain("second");

		outer();
		expect(stdout.text()).toContain("second");

		instance.unmount();
	});

	it("clears the alternate screen on resume, since the picker's leftovers are unknowable", async () => {
		const {instance, stdout} = mount("first", {alternateScreen: true});
		await instance.waitUntilRenderFlush();

		const resume = instance.suspendTerminal();
		stdout.write("PICKER LEFTOVERS");
		stdout.chunks.length = 0;
		resume();

		const written = stdout.text();
		expect(written).toContain("\x1b[2J");
		expect(written).toContain("first");
		// Never by dropping back to the main buffer.
		expect(written).not.toContain("\x1b[?1049l");

		instance.unmount();
	});

	it("resuming twice is a no-op", async () => {
		const {instance, stdout, stdin} = mount("first");
		await instance.waitUntilRenderFlush();

		const resume = instance.suspendTerminal();
		resume();
		const listeners = stdin.listenerCount("data");
		stdout.chunks.length = 0;

		resume();
		expect(stdin.listenerCount("data")).toBe(listeners);
		expect(stdout.chunks).toHaveLength(0);

		instance.unmount();
	});
});

// A full-screen editor (vim, nano) leaves the alternate screen and turns
// bracketed paste off when it exits, and reads the tty in cooked mode. Ink must
// hand it a normal terminal and re-arm its own modes afterwards; the raw-stdout
// pickers above keep drawing on Ink's screen and must not see any of that.
describe("ink terminal suspension for a child process", () => {
	// Mounts like the app does: alternate screen, kitty flags, bracketed paste.
	const mountApp = () => {
		const stdout = makeStdout();
		const stdin = makeStdin();
		const setRawMode = vi.spyOn(stdin, "setRawMode");
		const pause = vi.spyOn(stdin, "pause");
		const Pasting = () => {
			usePaste(() => {});
			return createElement(Text, null, "app");
		};
		const instance = render(createElement(Pasting), {
			stdout,
			stdin,
			patchConsole: false,
			exitOnCtrlC: false,
			alternateScreen: true,
			kittyKeyboard: {mode: "enabled"},
		});
		return {instance, stdout, stdin, setRawMode, pause};
	};

	it("leaves the alternate screen with bracketed paste, mouse tracking and kitty flags off and a cooked, paused tty", async () => {
		const {instance, stdout, setRawMode, pause} = mountApp();
		await instance.waitUntilRenderFlush();
		expect(stdout.text()).toContain(ENABLE_BRACKETED_PASTE);
		stdout.chunks.length = 0;
		setRawMode.mockClear();
		pause.mockClear();

		const resume = instance.suspendTerminal({childProcess: true});

		const written = stdout.text();
		expect(written).toContain(EXIT_ALT_SCREEN);
		expect(written).toContain(DISABLE_BRACKETED_PASTE);
		expect(written).toContain(DISABLE_MOUSE_TRACKING);
		expect(written).toContain("\x1b[<u");
		expect(written).toContain(SHOW_CURSOR);
		// Modes go off before leaving, so the main screen never sees them.
		expect(written.indexOf(DISABLE_MOUSE_TRACKING)).toBeLessThan(written.indexOf(EXIT_ALT_SCREEN));
		expect(setRawMode).toHaveBeenLastCalledWith(false);
		expect(pause).toHaveBeenCalled();

		resume();
		instance.unmount();
	});

	it("re-enters the alternate screen and re-arms bracketed paste, mouse tracking, kitty flags and raw mode on resume", async () => {
		const {instance, stdout, stdin, setRawMode} = mountApp();
		await instance.waitUntilRenderFlush();
		const listeners = stdin.listenerCount("data");

		const resume = instance.suspendTerminal({childProcess: true});
		// What vim and nano write on exit.
		stdout.write(EXIT_ALT_SCREEN + DISABLE_BRACKETED_PASTE);
		stdout.chunks.length = 0;
		setRawMode.mockClear();
		resume();

		const written = stdout.text();
		expect(written).toContain(ENTER_ALT_SCREEN);
		expect(written).toContain(ENABLE_BRACKETED_PASTE);
		expect(written).toContain(ENABLE_MOUSE_TRACKING);
		expect(written).toMatch(/\x1b\[>\d+u/);
		expect(written).toContain("app");
		// The repaint's scrollback erase lands on the alternate screen, not on
		// the user's shell history.
		expect(written.indexOf(ENTER_ALT_SCREEN)).toBeLessThan(written.indexOf(ERASE_SCROLLBACK));
		expect(setRawMode).toHaveBeenLastCalledWith(true);
		expect(stdin.listenerCount("data")).toBe(listeners);

		instance.unmount();
	});

	it("leaves screen, paste and raw mode alone for a raw-stdout picker", async () => {
		const {instance, stdout, setRawMode} = mountApp();
		await instance.waitUntilRenderFlush();
		stdout.chunks.length = 0;
		setRawMode.mockClear();

		const resume = instance.suspendTerminal();
		resume();

		const written = stdout.text();
		expect(written).not.toContain(EXIT_ALT_SCREEN);
		expect(written).not.toContain(ENTER_ALT_SCREEN);
		expect(written).not.toContain(DISABLE_BRACKETED_PASTE);
		expect(written).not.toContain(ENABLE_BRACKETED_PASTE);
		expect(setRawMode).not.toHaveBeenCalled();

		instance.unmount();
	});

	it("takes the option through useApp().suspendTerminal's callback form", async () => {
		const stdout = makeStdout();
		const stdin = makeStdin();
		let suspendTerminal: ReturnType<typeof useApp>["suspendTerminal"] | undefined;
		const Grab = () => {
			suspendTerminal = useApp().suspendTerminal;
			return createElement(Text, null, "app");
		};
		const instance = render(createElement(Grab), {stdout, stdin, patchConsole: false, exitOnCtrlC: false, alternateScreen: true});
		await instance.waitUntilRenderFlush();
		stdout.chunks.length = 0;

		let during = "";
		await suspendTerminal!(() => {
			during = stdout.text();
		}, {childProcess: true});

		expect(during).toContain(EXIT_ALT_SCREEN);
		expect(stdout.text().slice(during.length)).toContain(ENTER_ALT_SCREEN);
		instance.unmount();
	});
});

describe("resetDisplay", () => {
	it("erases and repaints without resetting the terminal", async () => {
		const {instance, stdout} = mount("hello", {alternateScreen: true});
		await instance.waitUntilRenderFlush();
		stdout.chunks.length = 0;

		instance.resetDisplay();

		const written = stdout.text();
		expect(written).toContain("[2J"); // erase display
		expect(written).toContain("[H"); // cursor home
		expect(written).toContain("hello"); // repainted straight away
		expect(written).not.toContain(RIS);
		expect(written).not.toContain("[?1049l"); // still on the alt screen
		expect(written).not.toContain("[?1000l"); // mouse tracking still armed

		instance.unmount();
	});

	it("does not emit eraseLines for a frame it just erased", async () => {
		const {instance, stdout} = mount("hello", {alternateScreen: true});
		await instance.waitUntilRenderFlush();
		stdout.chunks.length = 0;

		instance.resetDisplay();

		// ansi-escapes' eraseLines is a run of "[2K" + "[1A". Cursor-up after a
		// full clear would drag the repaint off the top of the screen.
		expect(stdout.text()).not.toContain("[1A");

		instance.unmount();
	});
});

describe("the app never hard-resets the terminal", () => {
	it("no source file emits RIS", async () => {
		const {execFileSync} = await import("node:child_process");
		// Matches the source text `\x1Bc` / `\x1bc`, plus a real ESC byte followed
		// by `c`. grep exits 1 when nothing matches, which is the passing case.
		let hits = "";
		try {
			hits = execFileSync(
				"grep",
				[
					"-rlE",
					String.raw`\\x1[Bb]c|` + String.fromCharCode(27) + "c",
					"source",
					"--include=*.ts",
					"--include=*.tsx",
				],
				{encoding: "utf8"},
			);
		} catch {
			hits = "";
		}

		const offenders = hits
			.split("\n")
			.filter(Boolean)
			.filter(file => !file.endsWith("ink-suspend.test.ts"));

		expect(offenders).toEqual([]);
	});
});
