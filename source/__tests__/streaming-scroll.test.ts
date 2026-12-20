import {EventEmitter} from "node:events";
import {createElement as h, useCallback, useRef, useState} from "react";
import {describe, it, expect, vi} from "vitest";
import render from "../ink/render.js";
import Box from "../ink/components/Box.js";
import Text from "../ink/components/Text.js";
import ScrollBox, {type ScrollBoxControls} from "../ink/components/ScrollBox.js";

// A streamed response is rendered in full inside the app's single scrolling
// document, so that document grows a line at a time while the user is looking
// at it. Two things have to hold at once: parked at the bottom it must follow
// the tail, and scrolled up it must not drift — the incoming lines have to push
// the offset instead of the view.

const ROWS = 24;
const COLS = 80;
const VIEWPORT = 6;

type FakeStdout = NodeJS.WriteStream & {chunks: string[]};

const makeStdout = (): FakeStdout => {
	const emitter = new EventEmitter() as unknown as FakeStdout;
	emitter.chunks = [];
	emitter.isTTY = true;
	emitter.columns = COLS;
	emitter.rows = ROWS;
	emitter.write = ((data: string) => {
		emitter.chunks.push(data);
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
	emitter.read = (() => null) as NodeJS.ReadStream["read"];
	return emitter;
};

const stripAnsi = (s: string): string =>
	s.replaceAll(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

const visibleRows = (chunks: string[]): string[] => {
	const painted = chunks.filter(chunk => /[a-z0-9]/i.test(stripAnsi(chunk)));
	return stripAnsi(painted.at(-1) ?? "")
		.split("\n")
		.map(l => l.trimEnd())
		.filter(l => l !== "");
};

const settle = async (instance: {waitUntilRenderFlush: () => Promise<void>}) => {
	for (let i = 0; i < 5; i++) {
		// eslint-disable-next-line no-await-in-loop
		await new Promise(resolve => {
			setTimeout(resolve, 40);
		});
		// eslint-disable-next-line no-await-in-loop
		await instance.waitUntilRenderFlush();
	}
};

/** The document's shape while streaming: a growing body in a fixed viewport. */
const pane = (lines: number) =>
	h(
		Box,
		{flexDirection: "column"},
		h(ScrollBox, {
			height: VIEWPORT,
			stickToBottom: false,
			children: Array.from({length: lines}, (_, i) =>
				h(Text, {key: i}, `line ${i}`),
			),
		}),
	);

const wheelUp = (row: number) => `\x1b[<64;10;${row}M`;
const wheelDown = (row: number) => `\x1b[<65;10;${row}M`;

const mount = async (lines: number) => {
	const stdout = makeStdout();
	const stdin = makeStdin();
	const instance = render(pane(lines), {
		stdout,
		stdin,
		patchConsole: false,
		exitOnCtrlC: false,
	});
	await settle(instance);
	return {instance, stdout, stdin};
};

describe("document while streaming", () => {
	it("stays capped at its height no matter how much arrives", async () => {
		const {instance, stdout} = await mount(200);
		expect(visibleRows(stdout.chunks)).toHaveLength(VIEWPORT);
		instance.unmount();
	});

	it("follows the tail while parked at the bottom", async () => {
		const {instance, stdout} = await mount(20);
		expect(visibleRows(stdout.chunks).at(-1)).toBe("line 19");

		instance.rerender(pane(30));
		await settle(instance);
		expect(visibleRows(stdout.chunks).at(-1)).toBe("line 29");

		instance.unmount();
	});

	it("survives a terminal resize while scrolled up during active streaming", async () => {
		const {instance, stdout, stdin} = await mount(30);

		// Scroll up a few ticks so we're no longer at the tail.
		stdin.emit("data", Buffer.from(wheelUp(2)));
		stdin.emit("data", Buffer.from(wheelUp(2)));
		await settle(instance);

		const beforeResize = visibleRows(stdout.chunks);
		expect(beforeResize.length).toBe(VIEWPORT);

		// Simulate a terminal resize: shrink rows and widen columns.
		stdout.rows = 16;
		stdout.columns = 120;
		stdout.emit("resize");
		await settle(instance);

		const afterResize = visibleRows(stdout.chunks);
		// The viewport should still render exactly VIEWPORT rows (height is
		// fixed by the ScrollBox, not by the terminal), and the content should
		// consist of valid "line N" entries — i.e. it didn't crash or garble.
		expect(afterResize.length).toBe(VIEWPORT);
		for (const row of afterResize) {
			expect(row).toMatch(/^line \d+$/);
		}

		instance.unmount();
	});

	it("holds its place when new lines arrive after the user scrolls up", async () => {
		const {instance, stdout, stdin} = await mount(20);

		// One tick up: WHEEL_STEP is 3, so the tail moves off by three lines.
		stdin.emit("data", Buffer.from(wheelUp(2)));
		await settle(instance);
		const parked = visibleRows(stdout.chunks);
		expect(parked.at(-1)).toBe("line 16");

		// Ten more lines stream in. The same ten rows must still be on screen.
		instance.rerender(pane(30));
		await settle(instance);
		expect(visibleRows(stdout.chunks)).toEqual(parked);

		instance.unmount();
	});
});

const clickAt = (col: number, row: number) => [
	`\x1b[<0;${col};${row}M`,
	`\x1b[<0;${col};${row}m`,
];

describe("new output marker", () => {
	it("shows when content grows while scrolled up and clears on scroll to bottom or click", async () => {
		const stdout = makeStdout();
		const stdin = makeStdin();
		const controlsRef = {current: null as ScrollBoxControls | null};

		const Harness = ({lines}: {lines: number}) => {
			const [hasNewOutput, setHasNewOutput] = useState(false);
			const controls = useRef<ScrollBoxControls | null>(null);
			controlsRef.current = controls.current;
			const onNewContent = useCallback(() => setHasNewOutput(true), []);
			const onBottom = useCallback(() => setHasNewOutput(false), []);

			return h(
				Box,
				{flexDirection: "column"},
				h(ScrollBox, {
					height: VIEWPORT,
					stickToBottom: false,
					controls,
					onNewContentWhileScrolledUp: onNewContent,
					onScrollToBottom: onBottom,
					marker: hasNewOutput
						? h(
								Box,
								{
									flexGrow: 1,
									justifyContent: "center",
									onMouseDown: event => {
										if (event.button === 0) event.stopPropagation?.();
									},
									onClick: () => {
										controls.current?.scrollToBottom();
									},
								},
								h(Text, null, "↓ New output"),
						  )
						: undefined,
					children: Array.from({length: lines}, (_, i) =>
						h(Text, {key: i}, `line ${i}`),
					),
				}),
			);
		};

		const instance = render(h(Harness, {lines: 20}), {
			stdout,
			stdin,
			patchConsole: false,
			exitOnCtrlC: false,
		});
		await settle(instance);

		// Growing while at the bottom must not trigger the marker.
		instance.rerender(h(Harness, {lines: 22}));
		await settle(instance);
		expect(visibleRows(stdout.chunks).join("\n")).not.toContain("↓ New output");

		// Scroll up and grow content: marker must appear at the bottom row.
		stdin.emit("data", Buffer.from(wheelUp(2)));
		await settle(instance);
		instance.rerender(h(Harness, {lines: 26}));
		await settle(instance);
		const rowsWithMarker = visibleRows(stdout.chunks);
		expect(rowsWithMarker).toHaveLength(VIEWPORT);
		expect(rowsWithMarker.at(-1)).toContain("↓ New output");

		// Clicking the marker row scrolls back to the newest line and clears it.
		for (const packet of clickAt(10, VIEWPORT)) {
			stdin.emit("data", Buffer.from(packet));
		}
		await settle(instance);
		const rowsAfterClick = visibleRows(stdout.chunks);
		expect(rowsAfterClick.at(-1)).toBe("line 25");
		expect(rowsAfterClick.join("\n")).not.toContain("↓ New output");

		instance.unmount();
	});

	it("clears when content shrinks to fit without needing a scroll event", async () => {
		const stdout = makeStdout();
		const stdin = makeStdin();
		const onNewContent = vi.fn();
		const onBottom = vi.fn();

		const makeTree = (lines: number) =>
			h(
				Box,
				{flexDirection: "column"},
				h(ScrollBox, {
					height: VIEWPORT,
					stickToBottom: false,
					onNewContentWhileScrolledUp: onNewContent,
					onScrollToBottom: onBottom,
					children: Array.from({length: lines}, (_, i) =>
						h(Text, {key: i}, `line ${i}`),
					),
				}),
			);

		const instance = render(makeTree(20), {
			stdout,
			stdin,
			patchConsole: false,
			exitOnCtrlC: false,
		});
		await settle(instance);

		stdin.emit("data", Buffer.from(wheelUp(2)));
		await settle(instance);

		instance.rerender(makeTree(25));
		await settle(instance);
		expect(onNewContent).toHaveBeenCalledTimes(1);
		expect(onBottom).not.toHaveBeenCalled();

		// Shrinking below viewport height puts the bottom back in view.
		instance.rerender(makeTree(4));
		await settle(instance);
		expect(onBottom).toHaveBeenCalledTimes(1);

		instance.unmount();
	});
});

type ScrollCallbacks = {
	onScrollStateSync?: (scrolledAway: boolean) => void;
	onAway?: () => void;
	onNewContent?: () => void;
	onBottom?: () => void;
};

const scrollChildren = (lines: number) =>
	Array.from({length: lines}, (_, i) => h(Text, {key: i}, `line ${i}`));

const callbackPane = (lines: number, callbacks: ScrollCallbacks = {}) =>
	h(
		Box,
		{flexDirection: "column"},
		h(ScrollBox, {
			height: VIEWPORT,
			stickToBottom: false,
			onScrollAwayFromBottom: callbacks.onAway,
			onNewContentWhileScrolledUp: callbacks.onNewContent,
			onScrollToBottom: callbacks.onBottom,
			children: scrollChildren(lines),
		}),
	);

type MarkerHarnessProps = ScrollCallbacks & {
	lines: number;
	shortcut?: string;
	show?: boolean;
};

const MarkerHarness = ({
	lines,
	shortcut,
	show = true,
	onScrollStateSync,
	onAway,
	onNewContent,
	onBottom,
}: MarkerHarnessProps) => {
	const controls = useRef<ScrollBoxControls | null>(null);
	const [scrolledAway, setScrolledAway] = useState(false);
	const [hasNewOutput, setHasNewOutput] = useState(false);
	const handleScrollStateSync = useCallback((away: boolean) => {
		setScrolledAway(away);
		if (!away) setHasNewOutput(false);
		onScrollStateSync?.(away);
	}, [onScrollStateSync]);
	const handleAway = useCallback(() => {
		setScrolledAway(true);
		onAway?.();
	}, [onAway]);
	const handleNewContent = useCallback(() => {
		setHasNewOutput(true);
		onNewContent?.();
	}, [onNewContent]);
	const handleBottom = useCallback(() => {
		setScrolledAway(false);
		setHasNewOutput(false);
		onBottom?.();
	}, [onBottom]);
	const label = [hasNewOutput ? "↓ New output" : "↓ Jump to bottom", shortcut]
		.filter((part): part is string => Boolean(part))
		.join(" · ");

	if (!show) {
		return h(
			Box,
			{flexDirection: "column"},
			h(Text, null, "another full-screen view"),
		);
	}

	return h(
		Box,
		{flexDirection: "column"},
		h(ScrollBox, {
			height: VIEWPORT,
			stickToBottom: false,
			controls,
			onScrollStateSync: handleScrollStateSync,
			onScrollAwayFromBottom: handleAway,
			onNewContentWhileScrolledUp: handleNewContent,
			onScrollToBottom: handleBottom,
			marker: scrolledAway
				? h(
						Box,
						{
							flexGrow: 1,
							justifyContent: "center",
							onMouseDown: event => {
								if (event.button === 0) event.stopPropagation?.();
							},
							onClick: () => {
								controls.current?.scrollToBottom();
							},
						},
						h(Text, null, label),
				  )
				: undefined,
			children: scrollChildren(lines),
		}),
	);
};

const mountMarkerHarness = async (lines: number, props: Omit<MarkerHarnessProps, "lines"> = {}) => {
	const stdout = makeStdout();
	const stdin = makeStdin();
	const instance = render(h(MarkerHarness, {lines, ...props}), {
		stdout,
		stdin,
		patchConsole: false,
		exitOnCtrlC: false,
	});
	await settle(instance);
	const rerender = async (nextLines: number, nextProps: Partial<MarkerHarnessProps> = {}) => {
		instance.rerender(h(MarkerHarness, {lines: nextLines, ...props, ...nextProps}));
		await settle(instance);
	};
	return {instance, stdout, stdin, rerender};
};

describe("jump to bottom control", () => {
	it("appears immediately after scrolling up while idle, with no content growth", async () => {
		const {instance, stdout, stdin} = await mountMarkerHarness(20);
		try {
			expect(visibleRows(stdout.chunks).join("\n")).not.toContain("Jump to bottom");

			stdin.emit("data", Buffer.from(wheelUp(2)));
			await settle(instance);

			const rows = visibleRows(stdout.chunks);
			expect(rows).toHaveLength(VIEWPORT);
			expect(rows.at(-1)).toContain("↓ Jump to bottom");
		} finally {
			instance.unmount();
		}
	});

	it("omits the control while following the tail, including as output arrives", async () => {
		const {instance, stdout, rerender} = await mountMarkerHarness(20);
		try {
			expect(visibleRows(stdout.chunks).join("\n")).not.toContain("Jump to bottom");

			await rerender(30);
			const frame = visibleRows(stdout.chunks);
			expect(frame.at(-1)).toBe("line 29");
			expect(frame.join("\n")).not.toContain("Jump to bottom");
			expect(frame.join("\n")).not.toContain("New output");
		} finally {
			instance.unmount();
		}
	});

	it("switches to New output when content arrives while still scrolled up", async () => {
		const {instance, stdout, stdin, rerender} = await mountMarkerHarness(20, {
			shortcut: "Shift+Alt+Down",
		});
		try {
			stdin.emit("data", Buffer.from(wheelUp(2)));
			await settle(instance);
			expect(visibleRows(stdout.chunks).at(-1)).toContain("↓ Jump to bottom · Shift+Alt+Down");

			await rerender(26);
			const rows = visibleRows(stdout.chunks);
			expect(rows).toHaveLength(VIEWPORT);
			expect(rows.at(-1)).toContain("↓ New output · Shift+Alt+Down");
		} finally {
			instance.unmount();
		}
	});

	it("hides and returns to the newest line when clicked", async () => {
		const {instance, stdout, stdin} = await mountMarkerHarness(20);
		try {
			stdin.emit("data", Buffer.from(wheelUp(2)));
			await settle(instance);
			expect(visibleRows(stdout.chunks).at(-1)).toContain("↓ Jump to bottom");

			for (const packet of clickAt(10, VIEWPORT)) {
				stdin.emit("data", Buffer.from(packet));
			}
			await settle(instance);

			const rows = visibleRows(stdout.chunks);
			expect(rows.at(-1)).toBe("line 19");
			expect(rows.join("\n")).not.toContain("Jump to bottom");
		} finally {
			instance.unmount();
		}
	});

	it("hides when scrolling back to the bottom manually", async () => {
		const {instance, stdout, stdin} = await mountMarkerHarness(20);
		try {
			stdin.emit("data", Buffer.from(wheelUp(2)));
			await settle(instance);
			expect(visibleRows(stdout.chunks).at(-1)).toContain("↓ Jump to bottom");

			stdin.emit("data", Buffer.from(wheelDown(2)));
			await settle(instance);

			const rows = visibleRows(stdout.chunks);
			expect(rows.at(-1)).toBe("line 19");
			expect(rows.join("\n")).not.toContain("Jump to bottom");
		} finally {
			instance.unmount();
		}
	});

	it("clears when content shrinks back to the bottom without another scroll event", async () => {
		const {instance, stdout, stdin, rerender} = await mountMarkerHarness(20);
		try {
			stdin.emit("data", Buffer.from(wheelUp(2)));
			await settle(instance);
			expect(visibleRows(stdout.chunks).at(-1)).toContain("↓ Jump to bottom");

			await rerender(4);
			expect(visibleRows(stdout.chunks).join("\n")).not.toContain("Jump to bottom");
		} finally {
			instance.unmount();
		}
	});

	it("clears stale parent state when ScrollBox remounts at the bottom", async () => {
		const onScrollStateSync = vi.fn();
		const onNewContent = vi.fn();
		const {instance, stdout, stdin, rerender} = await mountMarkerHarness(20, {
			onScrollStateSync,
			onNewContent,
		});
		try {
			expect(onScrollStateSync).toHaveBeenCalledTimes(1);
			expect(onScrollStateSync).toHaveBeenLastCalledWith(false);

			stdin.emit("data", Buffer.from(wheelUp(2)));
			await settle(instance);
			expect(visibleRows(stdout.chunks).at(-1)).toContain("↓ Jump to bottom");

			await rerender(26);
			expect(visibleRows(stdout.chunks).at(-1)).toContain("↓ New output");
			expect(onNewContent).toHaveBeenCalledTimes(1);

			// A full-screen TUI unmounts only the document; this parent stays alive.
			await rerender(26, {show: false});
			await rerender(26, {show: true});

			const remountedRows = visibleRows(stdout.chunks);
			expect(remountedRows.at(-1)).toBe("line 25");
			expect(remountedRows.join("\n")).not.toContain("Jump to bottom");
			expect(remountedRows.join("\n")).not.toContain("New output");
			expect(onScrollStateSync).toHaveBeenCalledTimes(2);
			expect(onScrollStateSync).toHaveBeenLastCalledWith(false);
			expect(onNewContent).toHaveBeenCalledTimes(1);

			// Ordinary rerenders must not repeat the mount synchronization.
			await rerender(28);
			expect(onScrollStateSync).toHaveBeenCalledTimes(2);
			expect(onNewContent).toHaveBeenCalledTimes(1);

			// Clicking the old marker position at the bottom must not revive it.
			for (const packet of clickAt(10, VIEWPORT)) {
				stdin.emit("data", Buffer.from(packet));
			}
			await settle(instance);
			const afterClick = visibleRows(stdout.chunks);
			expect(afterClick.at(-1)).toBe("line 27");
			expect(afterClick.join("\n")).not.toContain("Jump to bottom");

			// A subsequent scroll-up shows the plain control, not stale new output.
			stdin.emit("data", Buffer.from(wheelUp(2)));
			await settle(instance);
			const scrolledUp = visibleRows(stdout.chunks);
			expect(scrolledUp.at(-1)).toContain("↓ Jump to bottom");
			expect(scrolledUp.join("\n")).not.toContain("New output");
		} finally {
			instance.unmount();
		}
	});
});

describe("scroll away transition", () => {
	it("reports one away transition and preserves scroll anchoring across content growth", async () => {
		const onAway = vi.fn();
		const onNewContent = vi.fn();
		const onBottom = vi.fn();
		const stdout = makeStdout();
		const stdin = makeStdin();
		const tree = (lines: number) =>
			callbackPane(lines, {onAway, onNewContent, onBottom});

		const instance = render(tree(20), {
			stdout,
			stdin,
			patchConsole: false,
			exitOnCtrlC: false,
		});
		try {
			await settle(instance);
			expect(onAway).not.toHaveBeenCalled();

			stdin.emit("data", Buffer.from(wheelUp(2)));
			await settle(instance);
			expect(onAway).toHaveBeenCalledTimes(1);

			// Further wheel ticks while already away must not repeat the transition.
			stdin.emit("data", Buffer.from(wheelUp(2)));
			await settle(instance);
			expect(onAway).toHaveBeenCalledTimes(1);

			const parked = visibleRows(stdout.chunks);
			instance.rerender(tree(30));
			await settle(instance);
			expect(visibleRows(stdout.chunks)).toEqual(parked);
			expect(onAway).toHaveBeenCalledTimes(1);
			expect(onNewContent).toHaveBeenCalledTimes(1);

			// Shrinking to the bottom clears once, with no extra away transition.
			instance.rerender(tree(4));
			await settle(instance);
			expect(onBottom).toHaveBeenCalledTimes(1);
			expect(onAway).toHaveBeenCalledTimes(1);
		} finally {
			instance.unmount();
		}
	});

	it("syncs a controlled mount at a nonzero offset as away without reporting new output", async () => {
		const onScrollStateSync = vi.fn();
		const onAway = vi.fn();
		const onNewContent = vi.fn();
		const onBottom = vi.fn();
		const onScrollChange = vi.fn();
		const stdout = makeStdout();
		const stdin = makeStdin();

		const ControlledHarness = ({lines}: {lines: number}) => {
			const [offset, setOffset] = useState(6);
			const [away, setAway] = useState(false);
			const handleScrollChange = useCallback((next: number) => {
				onScrollChange(next);
				setOffset(next);
			}, []);
			const handleSync = useCallback((nextAway: boolean) => {
				setAway(nextAway);
				onScrollStateSync(nextAway);
			}, []);
			return h(ScrollBox, {
				height: VIEWPORT,
				stickToBottom: false,
				scrollOffset: offset,
				onScrollChange: handleScrollChange,
				onScrollStateSync: handleSync,
				onScrollAwayFromBottom: onAway,
				onNewContentWhileScrolledUp: onNewContent,
				onScrollToBottom: onBottom,
				marker: away ? h(Text, null, "↓ Jump to bottom") : undefined,
				children: scrollChildren(lines),
			});
		};

		const instance = render(h(ControlledHarness, {lines: 20}), {
			stdout,
			stdin,
			patchConsole: false,
			exitOnCtrlC: false,
		});
		try {
			await settle(instance);
			expect(onScrollStateSync).toHaveBeenCalledTimes(1);
			expect(onScrollStateSync).toHaveBeenLastCalledWith(true);
			expect(onAway).not.toHaveBeenCalled();
			expect(onNewContent).not.toHaveBeenCalled();
			expect(onBottom).not.toHaveBeenCalled();
			expect(onScrollChange).not.toHaveBeenCalled();

			const rows = visibleRows(stdout.chunks);
			expect(rows.join("\n")).toContain("line 12");
			expect(rows.join("\n")).not.toContain("line 19");
			expect(rows.at(-1)).toContain("↓ Jump to bottom");

			instance.rerender(h(ControlledHarness, {lines: 20}));
			await settle(instance);
			expect(onScrollStateSync).toHaveBeenCalledTimes(1);
			expect(onAway).not.toHaveBeenCalled();
			expect(onNewContent).not.toHaveBeenCalled();
			expect(onBottom).not.toHaveBeenCalled();
		} finally {
			instance.unmount();
		}
	});

	it("tracks away and bottom transitions once each in controlled mode", async () => {
		const onAway = vi.fn();
		const onNewContent = vi.fn();
		const onBottom = vi.fn();
		const stdout = makeStdout();
		const stdin = makeStdin();

		const ControlledHarness = ({lines}: {lines: number}) => {
			const [offset, setOffset] = useState(0);
			return h(ScrollBox, {
				height: VIEWPORT,
				stickToBottom: false,
				scrollOffset: offset,
				onScrollChange: setOffset,
				onScrollAwayFromBottom: onAway,
				onNewContentWhileScrolledUp: onNewContent,
				onScrollToBottom: onBottom,
				children: scrollChildren(lines),
			});
		};

		const instance = render(h(ControlledHarness, {lines: 20}), {
			stdout,
			stdin,
			patchConsole: false,
			exitOnCtrlC: false,
		});
		try {
			await settle(instance);

			stdin.emit("data", Buffer.from(wheelUp(2)));
			await settle(instance);
			expect(onAway).toHaveBeenCalledTimes(1);

			stdin.emit("data", Buffer.from(wheelUp(2)));
			await settle(instance);
			expect(onAway).toHaveBeenCalledTimes(1);

			instance.rerender(h(ControlledHarness, {lines: 26}));
			await settle(instance);
			expect(onAway).toHaveBeenCalledTimes(1);
			expect(onNewContent).toHaveBeenCalledTimes(1);

			stdin.emit("data", Buffer.from(wheelDown(2)));
			stdin.emit("data", Buffer.from(wheelDown(2)));
			await settle(instance);
			expect(onBottom).toHaveBeenCalledTimes(1);
			expect(onAway).toHaveBeenCalledTimes(1);

			stdin.emit("data", Buffer.from(wheelDown(2)));
			await settle(instance);
			expect(onBottom).toHaveBeenCalledTimes(1);
		} finally {
			instance.unmount();
		}
	});
});
