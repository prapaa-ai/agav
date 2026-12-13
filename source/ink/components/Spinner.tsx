import React, {useSyncExternalStore} from "react";
import Text from "./Text.js";

// The braille "dots" spinner from cli-spinners, inlined. The previous
// `ink-spinner` dependency imported `Text` from the npm `ink` package, which
// pulled a second copy of Ink — reconciler, yoga instance and all — into the
// bundle just to animate one character, and rendered that foreign `Text`
// through this fork's reconciler.
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const INTERVAL = 80;

// One animation clock shared by every mounted spinner (and anything else that
// subscribes). Separate intervals drift out of phase, so N spinners meant N
// React updates per frame; one clock advances them all in a single update. It
// runs only while something is subscribed.
const listeners = new Set<() => void>();
let frame = 0;
let timer: ReturnType<typeof setInterval> | undefined;

/** Calls `listener` on every spinner frame. Returns the unsubscribe function. */
export function subscribeToAnimationClock(listener: () => void): () => void {
	listeners.add(listener);
	timer ??= setInterval(() => {
		frame = (frame + 1) % FRAMES.length;
		for (const notify of listeners) notify();
	}, INTERVAL);

	return () => {
		listeners.delete(listener);
		if (listeners.size === 0 && timer) {
			clearInterval(timer);
			timer = undefined;
			frame = 0;
		}
	};
}

const getFrame = (): number => frame;

/** An animated single-character spinner. Inherits color from its parent. */
export default function Spinner(): React.ReactNode {
	const current = useSyncExternalStore(subscribeToAnimationClock, getFrame);
	return React.createElement(Text, null, FRAMES[current]);
}
