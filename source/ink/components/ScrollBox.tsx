import React, {useCallback, useEffect, useRef, useState} from "react";
import {type WheelEventData} from "../types.js";
import {type DOMElement} from "../dom.js";
import {measureElement} from "../measure-element.js";
import Box from "./Box.js";

/**
 * Imperative handle onto an uncontrolled `<ScrollBox>`, for parents that need
 * to drive it from outside — a keybinding, or a wheel event that landed on a
 * sibling. Controlled mode can't serve those callers: the parent would have to
 * know `maxScroll`, which only the box can measure.
 */
export type ScrollBoxControls = {
	/** Move by `lines`, positive towards older content. Clamped both ends. */
	scrollBy: (lines: number) => void;
	/** Jump to the oldest content. */
	scrollToTop: () => void;
	/** Jump to the newest content. */
	scrollToBottom: () => void;
	/** Jump so `contentRow` (0-based from top of content) is visible in the viewport. */
	scrollToRow: (contentRow: number) => void;
	/** Current scroll offset in lines-from-bottom. */
	getOffset: () => number;
	/** Jump directly to a lines-from-bottom offset (clamped). */
	setOffset: (offset: number) => void;
};

export type ScrollBoxProps = {
	/** Number of visible rows in the viewport. */
	readonly height: number;
	/** Row groups to render. Each child is treated as a self-contained block. */
	readonly children: React.ReactNode;
	/**
	 * Controlled scroll offset in lines-from-bottom. `0` means pinned to the
	 * newest content. When provided together with `onScrollChange`, the
	 * component runs in controlled mode.
	 */
	readonly scrollOffset?: number;
	/** Called with the next offset when the user scrolls (controlled mode). */
	readonly onScrollChange?: (offset: number) => void;
	/**
	 * When false, the viewport position is anchored during content growth:
	 * if the user has scrolled up, new lines at the bottom shift the offset
	 * so the same content stays on screen. When true (default), the offset
	 * is left unchanged and the viewport follows the newest content.
	 */
	readonly stickToBottom?: boolean;
	/**
	 * Called when content grows below the viewport while the user is scrolled
	 * up (offset > 0). Signals that new output has arrived out of view.
	 */
	readonly onNewContentWhileScrolledUp?: () => void;
	/**
	 * Populated with a {@link ScrollBoxControls} while mounted, and nulled on
	 * unmount. Uncontrolled mode only.
	 */
	readonly controls?: React.MutableRefObject<ScrollBoxControls | null>;
	/**
	 * Optional marker rendered at the bottom edge of the viewport, for example
	 * a "new output below" indicator. Shown only when provided.
	 */
	readonly marker?: React.ReactNode;
	/**
	 * Reports the effective scrolled-away state once after the initial layout
	 * measurement, including when a controlled offset starts away from the
	 * bottom. Does not report new output.
	 */
	readonly onScrollStateSync?: (scrolledAway: boolean) => void;
	/**
	 * Called when the effective scroll state transitions away from the bottom
	 * (offset > 0). Covers user scrolling, controlled offset changes, and
	 * content changes that leave the clamped offset above 0. Used to show a
	 * jump-to-bottom control.
	 */
	readonly onScrollAwayFromBottom?: () => void;
	/**
	 * Called when the effective scroll state returns to the bottom (offset 0).
	 * Covers user scrolling, controlled offset changes, and content shrink or
	 * clamping that brings the clamped offset back to 0. Used to clear
	 * new-output indicators.
	 */
	readonly onScrollToBottom?: () => void;
};

/** Number of lines to move per wheel tick. */
const WHEEL_STEP = 3;

/**
 * `<ScrollBox>` renders a vertically scrollable viewport over its children.
 *
 * The content is laid out at its natural height inside a clipped viewport and
 * moved with a negative top margin, so the scroll range comes from the real
 * yoga layout rather than a guess. An earlier version walked the element tree
 * to estimate row counts, which silently returned 0 for anything wrapped in a
 * function component (a component element carries no `children` prop): the
 * scroll range collapsed to zero and the wheel did nothing.
 */
export default function ScrollBox({
	height,
	children,
	scrollOffset,
	onScrollChange,
	stickToBottom = true,
	onNewContentWhileScrolledUp,
	controls,
	marker,
	onScrollStateSync,
	onScrollAwayFromBottom,
	onScrollToBottom,
}: ScrollBoxProps): React.ReactNode {
	const isControlled =
		scrollOffset !== undefined && onScrollChange !== undefined;

	const [internalOffset, setInternalOffset] = useState(0);
	const offset = isControlled ? scrollOffset : internalOffset;

	const contentRef = useRef<DOMElement | null>(null);
	const viewportRef = useRef<DOMElement | null>(null);
	const [contentHeight, setContentHeight] = useState(0);
	const [hasMeasured, setHasMeasured] = useState(false);

	// Measure after every commit. Ink lays the yoga tree out during
	// `resetAfterCommit`, which runs before passive effects, so the computed
	// height is already available here. The measurement cannot feed back into
	// itself: the content column is `flexShrink={0}` and its height does not
	// depend on the viewport or on the scroll offset.
	useEffect(() => {
		const measured = measureElement(contentRef.current).height;
		if (!hasMeasured) setHasMeasured(true);
		if (measured !== contentHeight) {
			setContentHeight(measured);
		}
	});

	// The viewport is every row it was given — nothing is reserved for chrome.
	const viewport = Math.max(1, height);
	const maxScroll = Math.max(0, contentHeight - viewport);
	const clampedOffset = Math.min(Math.max(0, offset), maxScroll);

	// Rows of content hidden above the top edge of the viewport.
	const topSkip = Math.max(0, contentHeight - viewport - clampedOffset);

	// When `stickToBottom` is false and the user has scrolled up, growing
	// content at the bottom would visually push their view. Because offset is
	// measured from the bottom, we bump the offset by the number of new lines
	// so the on-screen position stays anchored to the same content.
	const prevContentHeight = useRef(contentHeight);
	if (!isControlled) {
		const grew = contentHeight - prevContentHeight.current;
		if (grew > 0 && !stickToBottom && clampedOffset > 0) {
			setInternalOffset(clampedOffset + grew);
		}
	}

	prevContentHeight.current = contentHeight;

	// Track contentHeight across commits in an effect rather than reusing
	// `grew` from render: adjusting `internalOffset` during render triggers an
	// immediate synchronous re-render where `prevContentHeight` already matches,
	// which would collapse `grew` to 0 before effects ever run.
	const lastSeenContentHeight = useRef(contentHeight);
	const wasScrolledAway = useRef(false);
	const hasSyncedScrollState = useRef(false);

	useEffect(() => {
		if (!hasMeasured) return;

		const prev = lastSeenContentHeight.current;
		lastSeenContentHeight.current = contentHeight;

		if (!isControlled && internalOffset > maxScroll) {
			setInternalOffset(maxScroll);
		}

		if (!hasSyncedScrollState.current) {
			hasSyncedScrollState.current = true;
			const scrolledAway = clampedOffset > 0;
			wasScrolledAway.current = scrolledAway;
			onScrollStateSync?.(scrolledAway);
			return;
		}

		if (clampedOffset === 0) {
			if (wasScrolledAway.current) {
				wasScrolledAway.current = false;
				onScrollToBottom?.();
			}
		} else {
			if (!wasScrolledAway.current) {
				wasScrolledAway.current = true;
				onScrollAwayFromBottom?.();
			}
			if (prev > 0 && contentHeight > prev && !stickToBottom) {
				onNewContentWhileScrolledUp?.();
			}
		}
	}, [
		hasMeasured,
		contentHeight,
		clampedOffset,
		internalOffset,
		isControlled,
		maxScroll,
		stickToBottom,
		onScrollStateSync,
		onNewContentWhileScrolledUp,
		onScrollAwayFromBottom,
		onScrollToBottom,
	]);

	// Wheel ticks arrive faster than Ink repaints, so several land between two
	// renders. Deriving each one from `clampedOffset` would make them all start
	// from the same stale value and collapse a fast scroll into a single step;
	// this tracks the latest intent instead. Assigning during render keeps it
	// pinned to whatever was last painted.
	const offsetRef = useRef(clampedOffset);
	offsetRef.current = clampedOffset;
	const maxScrollRef = useRef(maxScroll);
	maxScrollRef.current = maxScroll;
	const viewportHeightRef = useRef(viewport);
	viewportHeightRef.current = viewport;

	const setOffset = useCallback(
		(next: number) => {
			const clamped = Math.min(Math.max(0, next), maxScroll);
			offsetRef.current = clamped;
			if (clamped === 0) {
				if (wasScrolledAway.current) {
					onScrollToBottom?.();
					wasScrolledAway.current = false;
				}
			} else if (!wasScrolledAway.current) {
				wasScrolledAway.current = true;
				onScrollAwayFromBottom?.();
			}
			if (isControlled) {
				onScrollChange(clamped);
			} else {
				setInternalOffset(prev => (prev === clamped ? prev : clamped));
			}
		},
		[isControlled, maxScroll, onScrollChange, onScrollAwayFromBottom, onScrollToBottom],
	);

	useEffect(() => {
		if (!controls) return;
		controls.current = {
			scrollBy: (lines: number) => {
				setOffset(offsetRef.current + lines);
			},
			// Clamped by `setOffset`, so the caller doesn't need `maxScroll`.
			scrollToTop: () => {
				setOffset(Number.POSITIVE_INFINITY);
			},
			scrollToBottom: () => {
				setOffset(0);
			},
			scrollToRow: (contentRow: number) => {
				const max = maxScrollRef.current;
				const top = Math.max(0, Math.min(max, contentRow - Math.floor(viewportHeightRef.current / 2)));
				setOffset(max - top);
			},
			getOffset: () => offsetRef.current,
			setOffset: (next: number) => {
				setOffset(next);
			},
		};
		return () => {
			controls.current = null;
		};
	}, [controls, setOffset]);

	useEffect(() => {
		const node = viewportRef.current;
		const content = contentRef.current;
		if (!node || !content) return;
		node.internal_scroll = {
			content,
			scrollBy: lines => {
				const next = Math.min(Math.max(0, offsetRef.current + lines), maxScroll);
				if (next === offsetRef.current) return false;
				setOffset(next);
				return true;
			},
			// The marker covers content rows; selection must not treat its text as content.
			// Read it from the DOM rather than a ref: Ink renders during commit, before
			// refs attach, so a ref would miss the frame on which the marker appears.
			overlay: () => (node.childNodes.find(child => child !== content) as DOMElement | undefined) ?? null,
		};
		return () => { delete node.internal_scroll; };
	}, [maxScroll, setOffset]);

	// Consume the event only when this viewport can actually act on it, the way
	// a browser chains an over-scroll out to the nearest scrollable ancestor.
	// Swallowing it unconditionally makes an unscrollable box — one whose content
	// already fits — a dead zone: the pointer sits over a short panel in the
	// chrome and the transcript underneath never moves. Stopping propagation when
	// we *do* scroll still matters, or a controlled parent that also handles the
	// wheel scrolls a second time on the way up.
	const handleWheel = useCallback(
		(event: WheelEventData) => {
			const step = event.ctrl
				? Math.max(1, Math.floor(viewport / 2))
				: WHEEL_STEP;
			const next = Math.min(
				Math.max(0, offsetRef.current + (event.direction === "up" ? step : -step)),
				maxScroll,
			);
			if (next === offsetRef.current) return;
			event.stopPropagation?.();
			setOffset(next);
		},
		[viewport, maxScroll, setOffset],
	);

	// In controlled mode the parent can hand us an offset past the end of the
	// content — it has no way to know `maxScroll`. Report the clamped value back
	// so repeated scroll-ups don't build a debt of downs to undo.
	useEffect(() => {
		if (!hasMeasured) return;
		if (isControlled) {
			// Keep the initial top anchor while there is no scrollable content.
			if (offset === Number.POSITIVE_INFINITY && maxScroll === 0) return;
			if (offset > maxScroll) onScrollChange(maxScroll);
			else if (offset < 0) onScrollChange(0);
		}
	}, [hasMeasured, isControlled, offset, maxScroll, onScrollChange]);

	return (
		<Box
			ref={viewportRef}
			flexDirection="column"
			height={viewport}
			overflow="hidden"
			onWheel={handleWheel}
		>
			<Box
				ref={contentRef}
				flexDirection="column"
				flexShrink={0}
				marginTop={-topSkip}
			>
				{children}
			</Box>
			{marker && (
				<Box
					position="absolute"
					bottom={0}
					left={0}
					right={0}
					height={1}
					overflow="hidden"
				>
					{marker}
				</Box>
			)}
		</Box>
	);
}
