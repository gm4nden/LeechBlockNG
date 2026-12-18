/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const TIMER_SIZES = ["10px", "12px", "14px", "16px"];
const TIMER_SNAP_DISTANCE = 12;
const TIMER_EDGE_INSET = 2;
const TIMER_TOP_INSET = 3;
const TIMER_MOVE_HINT = "Drag to move; arrows: 1 px; Shift+arrows: 10 px; Escape: deselect";
const BREAK_POSITION = "websiteBreakPosition";

var gTimers = new Map();
var gTimerGroups = new Map();
var gHiddenTimers = new Set();
var gBreakControl = null;
var gTimerDrag = null;
var gTimerLayoutFrame = null;
var gAlert;
var gMediaRestore;
var gMediaHold;
let mediaHoldVersion = 0, mediaPageHidden = false;
// The background can restart while this document is still open. A token
// scoped to this content-script instance identifies that document without
// putting a referrer, URL or page text in extension session storage.
const gWebsiteDocumentId = crypto.getRandomValues(new Uint32Array(4)).join("-");

// Notify background script that page has loaded
//
function notifyLoaded() {
	browser.runtime.sendMessage({type:"website-loaded",url:document.URL,documentId:gWebsiteDocumentId,focus:document.hasFocus()});
}


// Timer positions are saved anchor offsets, never the viewport-clamped coordinates.
//
function timerViewport() {
	let viewport = window.visualViewport;
	let top = viewport ? viewport.offsetTop : 0;
	let height = Math.max(1, viewport ? viewport.height : window.innerHeight);
	// Keep the top loading strip visible without shifting the saved anchor origins.
	let inset = Math.min(TIMER_TOP_INSET, height - 1);
	return {
		left: viewport ? viewport.offsetLeft : 0,
		top, height,
		width: Math.max(1, viewport ? viewport.width : window.innerWidth),
		minTop: top + inset,
		maxHeight: height - inset
	};
}

function timerPosition(timer) {
	return { anchor: String(timer.anchor), x: Number(timer.x), y: Number(timer.y) };
}

function sameTimerPosition(a, b) {
	return a.anchor == b.anchor && a.x == b.x && a.y == b.y;
}

function effectiveTimerPosition(timer) {
	if (gTimerDrag && gTimerDrag.timer == timer && gTimerDrag.active) {
		return gTimerDrag.position;
	}
	if (timer === gBreakControl) return timer.position;
	return timer.pending ? timer.pending.position : timerPosition(timer.data);
}

function snapTimerPosition(left, top, width, height, viewport) {
	let right = Math.max(viewport.left, viewport.left + viewport.width - width);
	let bottom = Math.max(viewport.top, viewport.top + viewport.height - height);
	let xs = [
		Math.min(right, viewport.left + TIMER_EDGE_INSET),
		(viewport.left + right) / 2,
		Math.max(viewport.left, right - TIMER_EDGE_INSET)
	];
	let ys = [
		viewport.minTop,
		(viewport.top + bottom) / 2,
		Math.max(viewport.minTop, bottom - TIMER_EDGE_INSET)
	];
	let snapped = null;
	let bestDistance = Infinity;
	function consider(anchor, x, y) {
		if (x < viewport.left || x > right || y < viewport.minTop || y > bottom) return;
		let distance = (left - x) ** 2 + (top - y) ** 2;
		if (distance <= TIMER_SNAP_DISTANCE ** 2 && distance < bestDistance) {
			snapped = { anchor: String(anchor), left: x, top: y };
			bestDistance = distance;
		}
	}
	for (let anchor = 0; anchor < 9; anchor++) {
		consider(anchor, xs[anchor % 3], ys[Math.floor(anchor / 3)]);
	}
	for (let group of gTimerGroups.values()) {
		if (group.dragging) continue;
		let bounds = group.element.getBoundingClientRect();
		for (let row of group.rows) {
			let rect = row.getBoundingClientRect();
			// Scrolled-out rows are not visible snap targets.
			if (rect.width <= 0 || rect.height <= 0 || rect.top < bounds.top - 0.5
					|| rect.bottom > bounds.bottom + 0.5) continue;
			let anchor = group.position.anchor;
			for (let x of [rect.left, rect.right - width, (rect.left + rect.right - width) / 2]) {
				consider(anchor, x, rect.top - height);
				consider(anchor, x, rect.bottom);
			}
			for (let y of [rect.top, rect.bottom - height, (rect.top + rect.bottom - height) / 2]) {
				consider(anchor, rect.left - width, y);
				consider(anchor, rect.right, y);
			}
		}
	}
	return snapped;
}

function createTimer(data) {
	let row = document.createElement("div");
	row.className = "leechblock-timer-row";
	let handle = document.createElement("button");
	handle.className = "leechblock-timer-handle";
	handle.type = "button";
	handle.title = TIMER_MOVE_HINT;
	handle.setAttribute("aria-label", `Move ${data.name}`);
	handle.setAttribute("aria-description", handle.title);
	let name = document.createElement("span");
	name.className = "leechblock-timer-name";
	let time = document.createElement("span");
	time.className = "leechblock-timer-time";
	let text = document.createElement("div");
	text.className = "leechblock-timer-text";
	text.append(name, time);
	row.append(handle, text);
	let timer = { data, row, handle, name, time, pending: null, suppressClickUntil: 0 };
	bindTimerMovement(timer);
	row.addEventListener("click", event => {
		if (performance.now() < timer.suppressClickUntil) {
			event.preventDefault();
			event.stopImmediatePropagation();
		}
	});
	row.addEventListener("dblclick", event => {
		event.preventDefault();
		event.stopPropagation();
		if (performance.now() < timer.suppressClickUntil) {
			return;
		}
		gHiddenTimers.add(timer.data.id);
		if (gTimerDrag && gTimerDrag.timer == timer) {
			finishTimerDrag(false);
		}
		renderTimers();
	});
	return timer;
}

function bindTimerMovement(timer) {
	let { handle } = timer;
	handle.addEventListener("pointerdown", event => {
		if (event.isTrusted) startTimerDrag(event, timer);
	});
	handle.addEventListener("keydown", event => {
		if (event.isTrusted) nudgeTimer(event, timer);
	});
	handle.addEventListener("blur", () => {
		// Moving a focused row between stacks briefly blurs it; render restores focus.
		queueMicrotask(() => {
			if (document.activeElement != handle && gTimerDrag?.keyboard && gTimerDrag.timer == timer) {
				finishTimerDrag(true);
			}
		});
	});
}

// A break leaves the whole tab, even when several allowances are counting.
function createBreakControl(ruleId) {
	let button = document.createElement("button");
	button.type = "button";
	button.className = "leechblock-timer-break";
	let label = browser.i18n.getMessage("gateTakeBreak");
	button.title = `${label} — ${TIMER_MOVE_HINT}`;
	button.setAttribute("aria-label", label);
	button.setAttribute("aria-description", TIMER_MOVE_HINT);
	let control = { ruleId, row: button, handle: button, position: null, suppressClickUntil: 0 };
	bindTimerMovement(control);
	function activationKey(event) {
		if (event.key !== "Enter" && event.key !== " ") return;
		event.stopPropagation();
		if (event.repeat) event.preventDefault();
	}
	button.addEventListener("keydown", activationKey);
	button.addEventListener("keyup", activationKey);
	button.addEventListener("click", async event => {
		event.preventDefault();
		event.stopPropagation();
		if (!event.isTrusted || control !== gBreakControl || button.disabled
				|| event.detail > 1 || (event.detail && performance.now() < control.suppressClickUntil)) return;
		button.disabled = true;
		try {
			const response = await browser.runtime.sendMessage({
				type: "website-take-break", ruleId: control.ruleId,
				url: location.href, documentId: gWebsiteDocumentId
			});
			if (!response?.started) button.disabled = false;
		} catch (error) {
			button.disabled = false;
			console.warn(error.message);
		}
	});
	button.addEventListener("dblclick", event => event.stopPropagation());
	loadBreakPosition(control);
	return control;
}

// This is one local UI preference, not part of any rule or settings revision.
async function loadBreakPosition(control) {
	let initial = control.position;
	let saved = await browser.storage.local.get(BREAK_POSITION).catch(error => console.warn(error.message));
	if (control !== gBreakControl || control.position !== initial) return;
	let position = saved?.[BREAK_POSITION] ?? { anchor: "5", x: -8, y: 0 };
	if (!initial || !sameTimerPosition(position, initial)) {
		control.position = position;
		renderTimers();
	}
}

// Update rows by stable ID so ticks never replace a dragged or hidden countdown.
//
function updateTimer(timers) {
	let present = new Set();
	let breakRule = null;
	for (let data of timers) {
		present.add(data.id);
		if (data.canTakeBreak) breakRule ??= data.ruleId;
		let timer = gTimers.get(data.id);
		if (!timer) {
			timer = createTimer(data);
			gTimers.set(data.id, timer);
		}
		timer.data = data;
		if (timer.pending) {
			timer.pending.confirmed = sameTimerPosition(timer.pending.position, timerPosition(data));
			if (timer.pending.saved === true && timer.pending.confirmed) {
				timer.pending = null;
			}
		}
		if (timer.name.textContent != data.name) {
			timer.name.textContent = data.name;
			timer.name.title = data.name;
			timer.handle.setAttribute("aria-label", `Move ${data.name}`);
		}
		timer.row.classList.toggle("leechblock-timer-no-label", data.showLabel === false);
		timer.time.textContent = data.text;
		timer.row.style.fontSize = TIMER_SIZES[data.size] || TIMER_SIZES[1];
	}
	for (let [id, timer] of gTimers) {
		if (!present.has(id)) {
			timer.row.remove();
			gTimers.delete(id);
		}
	}
	if (breakRule == null) {
		gBreakControl = null;
	} else if (gBreakControl) {
		gBreakControl.ruleId = breakRule;
	} else {
		gBreakControl = createBreakControl(breakRule);
	}
	if (gTimerDrag && gTimerDrag.timer !== gBreakControl && !present.has(gTimerDrag.timer.data?.id)) {
		finishTimerDrag(false);
	} else {
		renderTimers();
	}
}

// A saved button position can land on a countdown on a different site or
// screen. Slide it just clear of the stack without changing either preference.
function clearCountdowns(button, left, top, width, height, viewport) {
	let above = top, below = top;
	let changed;
	do {
		changed = false;
		for (let group of gTimerGroups.values()) {
			if (group === button || group.dragging) continue;
			let rect = group.bounds;
			if (left >= rect.right || left + width <= rect.left) continue;
			let edge = rect.top - height;
			if (above < rect.bottom && above > edge) {
				above = edge;
				changed = true;
			}
			if (below < rect.bottom && below > edge) {
				below = rect.bottom;
				changed = true;
			}
		}
	} while (changed);
	let fitsBelow = below + height <= viewport.top + viewport.height;
	if (above >= viewport.minTop && (!fitsBelow || top - above < below - top)) return above;
	return fitsBelow ? below : top;
}

function renderTimers() {
	let focusedControl = document.activeElement;
	let fullscreen = !!document.fullscreenElement;
	let groups = new Map();
	let timers = Array.from(gTimers.values())
		.filter(timer => !gHiddenTimers.has(timer.data.id))
		.sort((a, b) => b.data.secsLeft - a.data.secsLeft || a.data.set - b.data.set);
	if (gBreakControl?.position) timers.push(gBreakControl);
	for (let timer of timers) {
		let position = effectiveTimerPosition(timer);
		let dragging = gTimerDrag && gTimerDrag.timer == timer && gTimerDrag.active;
		let key = timer === gBreakControl ? "break" : dragging ? "drag:" + timer.data.id
			: JSON.stringify([position.anchor, position.x, position.y]);
		let group = groups.get(key);
		if (!group) {
			group = gTimerGroups.get(key);
			if (!group) {
				let element = document.createElement("div");
				element.className = "leechblock-timer";
				group = { element, atBottom: true, scrollTop: 0 };
				let scrollGroup = group;
				element.addEventListener("scroll", () => {
					scrollGroup.atBottom = element.scrollTop + element.clientHeight >= element.scrollHeight - 1;
					scrollGroup.scrollTop = element.scrollTop;
				});
			}
			group.position = position;
			group.dragging = dragging;
			group.rows = [];
			groups.set(key, group);
		}
		group.rows.push(timer.row);
	}
	// Reuse rows and containers, including their scroll position, on every tick.
	for (let group of groups.values()) {
		let element = group.element;
		element.hidden = fullscreen;
		if (!document.documentElement.contains(element)) {
			document.documentElement.appendChild(element);
		}
		for (let i = 0; i < group.rows.length; i++) {
			if (element.children[i] != group.rows[i]) {
				element.insertBefore(group.rows[i], element.children[i] || null);
			}
		}
	}
	for (let timer of gTimers.values()) {
		if (gHiddenTimers.has(timer.data.id)) {
			timer.row.remove();
		}
	}
	for (let [key, group] of gTimerGroups) {
		if (!groups.has(key)) {
			group.element.remove();
		}
	}
	gTimerGroups = groups;
	if (fullscreen) return;
	let viewport = timerViewport();
	// Lay out stationary groups first so peer snapping reads their current bounds.
	let button = groups.get("break");
	let layoutGroups = Array.from(groups.values())
			.sort((a, b) => Number(a.dragging) - Number(b.dragging));
	for (let group of layoutGroups) {
		let element = group.element;
		element.style.maxWidth = viewport.width + "px";
		element.style.maxHeight = viewport.maxHeight + "px";
		let bounds = element.getBoundingClientRect();
		let width = bounds.width;
		let height = bounds.height;
		let anchorX = (Number(group.position.anchor) % 3) / 2;
		let anchorY = Math.floor(Number(group.position.anchor) / 3) / 2;
		let left = viewport.left + (viewport.width - width) * anchorX + group.position.x;
		let top = viewport.top + (viewport.height - height) * anchorY + group.position.y;
		if (group.dragging) {
			left = gTimerDrag.left + gTimerDrag.dx;
			top = gTimerDrag.top + gTimerDrag.dy;
		}
		left = Math.max(viewport.left, Math.min(left, viewport.left + viewport.width - width));
		top = Math.max(viewport.minTop, Math.min(top, viewport.top + viewport.height - height));
		let snap = null;
		if (group.dragging && !gTimerDrag.keyboard) {
			snap = snapTimerPosition(left, top, width, height, viewport);
			if (snap) {
				left = snap.left;
				top = snap.top;
			}
			gTimerDrag.timer.row.classList.toggle("leechblock-timer-snapping", !!snap);
		}
		if (button && !group.dragging) {
			if (group === button) {
				top = clearCountdowns(button, left, top, width, height, viewport);
			} else {
				bounds.x = left;
				bounds.y = top;
				group.bounds = bounds;
			}
		}
		element.style.left = left + "px";
		element.style.top = top + "px";
		element.scrollTop = group.atBottom ? element.scrollHeight : group.scrollTop;
		group.scrollTop = element.scrollTop;
		if (group.dragging) {
			// Only explicit movement changes offsets; layout clamping never does.
			let anchor = gTimerDrag.keyboard ? group.position.anchor
					: snap ? snap.anchor : gTimerDrag.anchor;
			let savedAnchorX = (Number(anchor) % 3) / 2;
			let savedAnchorY = Math.floor(Number(anchor) / 3) / 2;
			gTimerDrag.position = {
				anchor,
				x: left - viewport.left - (viewport.width - width) * savedAnchorX,
				y: top - viewport.top - (viewport.height - height) * savedAnchorY
			};
		}
	}
	if (focusedControl && focusedControl.isConnected && document.activeElement != focusedControl
			&& (focusedControl.classList.contains("leechblock-timer-handle")
				|| focusedControl.classList.contains("leechblock-timer-break"))) {
		focusedControl.focus({ preventScroll: true });
	}
}

function scheduleTimerLayout() {
	if (gTimerLayoutFrame === null) {
		gTimerLayoutFrame = window.requestAnimationFrame(() => {
			gTimerLayoutFrame = null;
			renderTimers();
		});
	}
}

function onFullscreenChange() {
	if (document.fullscreenElement && gTimerDrag) {
		finishTimerDrag(!!gTimerDrag.keyboard);
	} else {
		renderTimers();
	}
}

function nudgeTimer(event, timer) {
	if (event.key == "Escape") {
		event.preventDefault();
		event.stopPropagation();
		finishTimerDrag(!!(gTimerDrag && gTimerDrag.keyboard));
		timer.handle.blur();
		return;
	}
	if (event.altKey || event.ctrlKey || event.metaKey) return;
	let dx = 0, dy = 0;
	let step = event.shiftKey ? 10 : 1;
	switch (event.key) {
		case "ArrowLeft": dx = -step; break;
		case "ArrowRight": dx = step; break;
		case "ArrowUp": dy = -step; break;
		case "ArrowDown": dy = step; break;
		default: return;
	}
	event.preventDefault();
	event.stopPropagation();
	if (gTimerDrag && !gTimerDrag.keyboard) return;
	let rect = timer.row.getBoundingClientRect();
	if (!gTimerDrag) {
		// Reuse drag geometry so detaching one row never jumps an entire stack.
		gTimerDrag = {
			timer, keyboard: true, pointerId: null, active: true,
			position: effectiveTimerPosition(timer)
		};
		window.addEventListener("keyup", endTimerNudge, true);
	}
	gTimerDrag.left = rect.left;
	gTimerDrag.top = rect.top;
	gTimerDrag.dx = dx;
	gTimerDrag.dy = dy;
	renderTimers();
}

function endTimerNudge(event) {
	if (gTimerDrag && gTimerDrag.keyboard && event.key.startsWith("Arrow")) {
		event.preventDefault();
		event.stopPropagation();
		// A held key previews every repeat, but saves only once on release.
		finishTimerDrag(true);
	}
}

function startTimerDrag(event, timer) {
	if (!event.isPrimary || event.button != 0 || (gTimerDrag && !gTimerDrag.keyboard)) {
		return;
	}
	if (gTimerDrag) finishTimerDrag(true);
	if (timer === gBreakControl) timer.suppressClickUntil = 0;
	timer.handle.focus({ preventScroll: true });
	let rect = timer.row.getBoundingClientRect();
	let position = effectiveTimerPosition(timer);
	gTimerDrag = {
		timer, pointerId: event.pointerId, active: false,
		startX: event.clientX, startY: event.clientY,
		left: rect.left, top: rect.top, dx: 0, dy: 0,
		position, anchor: position.anchor
	};
	window.addEventListener("pointermove", moveTimerDrag, true);
	window.addEventListener("pointerup", endTimerDrag, true);
	window.addEventListener("pointercancel", cancelTimerDrag, true);
	window.addEventListener("lostpointercapture", lostTimerCapture, true);
	window.addEventListener("blur", cancelTimerDrag);
}

function moveTimerDrag(event) {
	let drag = gTimerDrag;
	if (!drag || event.pointerId != drag.pointerId) {
		return;
	}
	if (event.pointerType == "mouse" && event.buttons == 0) {
		finishTimerDrag(false);
		return;
	}
	drag.dx = event.clientX - drag.startX;
	drag.dy = event.clientY - drag.startY;
	if (!drag.active && Math.hypot(drag.dx, drag.dy) < 4) {
		return;
	}
	if (!drag.active) {
		let rect = drag.timer.row.getBoundingClientRect();
		drag.left = rect.left;
		drag.top = rect.top;
		drag.active = true;
		drag.timer.row.classList.add("leechblock-timer-dragging");
		// Capture on a stable node: moving a row between stacks must not lose capture.
		document.documentElement.setPointerCapture(drag.pointerId);
	}
	event.preventDefault();
	event.stopPropagation();
	renderTimers();
}

function endTimerDrag(event) {
	if (gTimerDrag && event.pointerId == gTimerDrag.pointerId) {
		finishTimerDrag(true);
	}
}

function cancelTimerDrag(event) {
	if (gTimerDrag && (event.pointerId === undefined || event.pointerId == gTimerDrag.pointerId)) {
		finishTimerDrag(false);
	}
}

function lostTimerCapture(event) {
	if (gTimerDrag && event.pointerId == gTimerDrag.pointerId
			&& !document.documentElement.hasPointerCapture(event.pointerId)) {
		finishTimerDrag(false);
	}
}

function finishTimerDrag(save) {
	let drag = gTimerDrag;
	if (!drag) {
		return;
	}
	gTimerDrag = null;
	window.removeEventListener("pointermove", moveTimerDrag, true);
	window.removeEventListener("pointerup", endTimerDrag, true);
	window.removeEventListener("pointercancel", cancelTimerDrag, true);
	window.removeEventListener("lostpointercapture", lostTimerCapture, true);
	window.removeEventListener("blur", cancelTimerDrag);
	window.removeEventListener("keyup", endTimerNudge, true);
	if (drag.pointerId !== null && document.documentElement.hasPointerCapture(drag.pointerId)) {
		document.documentElement.releasePointerCapture(drag.pointerId);
	}
	drag.timer.row.classList.remove("leechblock-timer-dragging", "leechblock-timer-snapping");
	if (drag.active && !drag.keyboard) {
		drag.timer.suppressClickUntil = performance.now() + 500;
	}
	if (drag.active && save && drag.timer === gBreakControl) {
		gBreakControl.position = drag.position;
		browser.storage.local.set({ [BREAK_POSITION]: drag.position }).catch(error => console.warn(error.message));
	} else if (drag.active && save) {
		let timer = drag.timer;
		let pending = { position: drag.position, saved: null, confirmed: false };
		timer.pending = pending;
		// Keep the dropped position through stale ticks until the saved update arrives.
		browser.runtime.sendMessage({
			type: "website-timer-position", ruleId: timer.data.ruleId,
			url: document.URL, documentId: gWebsiteDocumentId,
			anchor: pending.position.anchor, x: pending.position.x, y: pending.position.y
		}).then(response => {
			if (timer.pending != pending) {
				return; // A later move owns the presentation now.
			}
			pending.saved = !!(response && response.saved);
			if (!pending.saved || pending.confirmed) {
				timer.pending = null;
			}
			renderTimers();
		}, () => {
			if (timer.pending == pending) {
				timer.pending = null;
				renderTimers();
			}
		});
	}
	renderTimers();
}

// Show alert message
//
function showAlert(text) {
	let alertBox, alertIcon, alertText;

	if (!gAlert) {
		// Create container
		gAlert = document.createElement("div");
		gAlert.setAttribute("class", "leechblock-alert-container");
		document.documentElement.appendChild(gAlert);

		// Create message box
		alertBox = document.createElement("div");
		alertBox.setAttribute("class", "leechblock-alert-box");
		alertBox.addEventListener("click", hideAlert);
		alertIcon = document.createElement("div");
		alertIcon.setAttribute("class", "leechblock-alert-icon");
		alertBox.appendChild(alertIcon);
		alertText = document.createElement("div");
		alertText.setAttribute("class", "leechblock-alert-text");
		alertBox.appendChild(alertText);
		gAlert.appendChild(alertBox);
	}

	alertText = gAlert.querySelector(".leechblock-alert-text");
	// Set text
	alertText.innerText = text;

	// Show timer
	gAlert.style.display = "flex";
}

// Hide alert message
//
function hideAlert() {
	if (gAlert) {
		gAlert.style.display = "none";
	}
}



// Holding a document is separate from restoring playback after a real gate.
const MEDIA_FRAMES = "iframe,frame";
const MEDIA_ELEMENTS = "video,audio";
const MEDIA_SOURCES = ":scope > source[src]";

function mediaSourceKey(url) {
	// Blob URLs and streams don't identify a resource across page loads.
	// Don't copy or hash large inline media, or put any URL in the handoff.
	if (url.length > 4096 || !/^(?:https?|file):\/\//.test(url)) return;
	// Synchronous FNV-1a 64, split into 32-bit words. This is an equality
	// hint, not a credential or proof, and works on ordinary HTTP pages.
	let hi = 0xcbf29ce4, lo = 0x84222325;
	for (let i = 0; i < url.length; i++) {
		lo = (lo ^ url.charCodeAt(i)) >>> 0;
		const product = lo * 435;
		hi = (Math.imul(hi, 435) + Math.imul(lo, 256) + Math.floor(product / 0x100000000)) >>> 0;
		lo = product >>> 0;
	}
	return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}

function cancelMediaRestore() {
	if (gMediaRestore) {
		gMediaRestore();
		gMediaRestore = null;
	}
}

function watchMediaDocument(doc, changed, trackSources = false) {
	const observer = new MutationObserver(changed);
	observer.observe(doc, {childList:true, subtree:true,
		...(trackSources ? {attributes:true, attributeFilter:["src"]} : {})});
	const frameLoaded = event => {
		if (event.target.matches?.(MEDIA_FRAMES)) changed();
	};
	doc.addEventListener("load", frameLoaded, true);
	if (trackSources) doc.addEventListener("loadedmetadata", changed, true);
	return () => {
		observer.disconnect();
		doc.removeEventListener("load", frameLoaded, true);
		if (trackSources) doc.removeEventListener("loadedmetadata", changed, true);
	};
}

function releaseMediaHold() {
	if (!gMediaHold) return;
	gMediaHold.stop();
	gMediaHold = null;
}

function pauseWebsiteMedia(message) {
	if (mediaPageHidden || message.url !== document.URL ||
			(message.documentId && message.documentId !== gWebsiteDocumentId)) return;
	if (gMediaHold) return gMediaHold.capture;
	cancelMediaRestore();

	const entries = [], watched = new Map();
	const pause = media => { if (media.paused === false) media.pause(); };
	const stopPlay = event => {
		if (event.target.matches?.(MEDIA_ELEMENTS)) pause(event.target);
	};
	const hasFrame = node => node.matches?.(MEDIA_FRAMES) || node.querySelector?.(MEDIA_FRAMES);
	function changed(records) {
		let framesChanged = !records;
		for (const record of records ?? []) {
			for (const node of record.addedNodes) {
				if (node.matches?.(MEDIA_ELEMENTS)) pause(node);
				node.querySelectorAll?.(MEDIA_ELEMENTS).forEach(pause);
				framesChanged ||= hasFrame(node);
			}
			for (const node of record.removedNodes) framesChanged ||= hasFrame(node);
		}
		if (framesChanged) syncFrames();
	}
	function syncFrames(capture = false) {
		const present = new Set();
		function visit(doc, path) {
			present.add(doc);
			if (!watched.has(doc)) {
				doc.addEventListener("play", stopPlay, true);
				const stopWatching = watchMediaDocument(doc, changed);
				watched.set(doc, () => {
					stopWatching();
					doc.removeEventListener("play", stopPlay, true);
				});
				for (const kind of ["video", "audio"]) {
					doc.querySelectorAll(kind).forEach((media, index) => {
						const seconds = media.currentTime, playing = !media.paused && !media.ended;
						pause(media);
						if (capture && entries.length < 16 && Number.isFinite(seconds) && (seconds > 0 || playing)) {
							const sourceKey = !media.srcObject && mediaSourceKey(media.currentSrc || media.src);
							entries.push({kind, index, seconds, playing, ...(path.length ? {frame:path} : {}),
								...(sourceKey ? {sourceKey} : {})});
						}
					});
				}
			}
			doc.querySelectorAll(MEDIA_FRAMES).forEach((element, index) => {
				// contentDocument is null for inaccessible cross-origin frames.
				const child = element.contentDocument;
				if (child) visit(child, capture
					? [...path, {index, url:child.URL, id:element.id, name:element.getAttribute("name") ?? ""}]
					: null);
			});
		}
		visit(document, []);
		for (const [doc, stop] of watched) if (!present.has(doc)) {
			stop();
			watched.delete(doc);
		}
	}
	syncFrames(true);
	gMediaHold = {
		capture:{documentId:gWebsiteDocumentId, holdVersion:++mediaHoldVersion, media:entries},
		stop:() => { for (const stop of watched.values()) stop(); }
	};
	return gMediaHold.capture;
}

// A child player is not the top-level player of the same kind/index. If the
// expected embed is missing or its route changed, never substitute a neighbor.
function findWebsiteMedia(target, watch) {
	const {entry, frames} = target;
	let doc = document;
	for (let i = 0; i < (entry.frame?.length ?? 0); i++) {
		const step = entry.frame[i];
		watch?.(doc);
		const element = doc.querySelectorAll(MEDIA_FRAMES)[step.index];
		const child = element?.contentDocument;
		if (!child || child.URL !== step.url || element.id !== step.id ||
			(element.getAttribute("name") ?? "") !== step.name) return frames[i] ? null : undefined;
		if (frames[i] && frames[i] !== child) return null;
		frames[i] = doc = child;
	}
	watch?.(doc);
	return doc.querySelectorAll(entry.kind)[entry.index];
}

function matchesWebsiteMediaSource(media, key) {
	if (media.srcObject) return false;
	const src = media.getAttribute("src");
	if (src !== null) return src ? mediaSourceKey(media.src) === key : undefined;
	const current = media.currentSrc;
	if (current && media.readyState >= HTMLMediaElement.HAVE_METADATA) return mediaSourceKey(current) === key;
	const sources = media.querySelectorAll(MEDIA_SOURCES);
	// Firefox's standalone media document sets currentSrc directly, even
	// before metadata arrives. There is no src attribute or <source> list.
	if (!sources.length) return current ? mediaSourceKey(current) === key : undefined;
	for (const source of sources) {
		if (mediaSourceKey(source.src) === key) return null;
	}
	return false;
}

function watchWebsiteMediaSource(media) {
	// Keep raw source URLs local to this restore for post-binding changes.
	// currentSrc may be empty until a preload=none player selects a resource.
	const {src, srcObject} = media;
	let current = media.currentSrc;
	const sources = src || srcObject ? null : Array.from(media.querySelectorAll(MEDIA_SOURCES), node => node.src);
	if (!src && !srcObject && !current && !sources.length) return;
	return () => {
		const resolved = media.currentSrc;
		if (media.src !== src || media.srcObject !== srcObject || (current && resolved && current !== resolved)) return false;
		if (sources) {
			const nodes = media.querySelectorAll(MEDIA_SOURCES);
			if (nodes.length !== sources.length || sources.some((url, i) => url !== nodes[i].src)) return false;
		}
		current ||= resolved;
		return true;
	};
}

function restoreWebsiteMedia(message) {
	// At document_start the player may still be initializing or replacing its
	// media elements. Leave the handoff with the background until parsing ends.
	if (message.url !== document.URL || document.readyState === "loading") return false;
	releaseMediaHold();
	cancelMediaRestore();
	const targets = new Set();
	for (const entry of message.media) {
		if (entry.playing || entry.seconds > 0) targets.add({entry, frames:entry.frame ? [] : null});
	}
	if (!targets.size) return true;
	let button, routeCheck, waiting = true;
	const controller = new AbortController();
	const watchers = new Map();
	function onRoute() {
		if (controller.signal.aborted) return false;
		if (document.URL === message.url) return true;
		cancelMediaRestore();
		return false;
	}
	function updateButton() {
		let offer = false, active = false;
		for (const target of targets) {
			const opaquePending = target.entry.playing && !target.entry.sourceKey;
			offer ||= target.retry || (!waiting && !target.media && opaquePending);
			active ||= waiting || !!target.media || opaquePending;
		}
		if (!active) {
			cancelMediaRestore();
		} else if (!offer && button) {
			button.remove();
			button = null;
			clearInterval(routeCheck);
		} else if (offer && !button && document.documentElement) {
			button = document.createElement("button");
			button.type = "button";
			button.className = "leechblock-resume-media";
			button.textContent = "Resume playback";
			button.title = "Resume interrupted playback. If this fails, use the page’s own playback controls.";
			button.addEventListener("click", event => {
				if (event.currentTarget === button) attempt(true);
			}, {signal:controller.signal});
			document.documentElement.append(button);
			// Older Firefox doesn't emit an event for pushState. Check only
			// while a control is visible; every media action checks synchronously.
			if (!window.navigation) routeCheck = setInterval(refresh, 1000);
		}
	}
	function discard(target) {
		if (target.seek) target.media.removeEventListener("loadedmetadata", target.seek);
		target.releaseRange?.();
		targets.delete(target);
	}
	function complete(target) {
		if (!target.seek && !target.releaseRange && !target.playing && !target.retry) targets.delete(target);
	}
	function getMedia(target, watch) {
		const media = findWebsiteMedia(target, watch);
		if (target.candidate && media !== target.candidate) return null;
		if (target.media && (media !== target.media || !target.source())) return null;
		return media;
	}
	function stillSelected(target) {
		if (!onRoute() || !targets.has(target)) return false;
		if (getMedia(target) === target.media) return true;
		discard(target);
		updateButton();
		return false;
	}
	function seek(target) {
		const {media, entry:{seconds}} = target;
		// Without byte ranges Firefox can report metadata while only the first
		// part is seekable. Assigning currentTime then clamps it to that prefix.
		const canReach = () => {
			const ranges = media.seekable;
			return ranges.length && ranges.end(ranges.length - 1) >= seconds;
		};
		const partial = seconds > 0 && Number.isFinite(media.duration) && seconds < media.duration && !canReach();
		if (partial && waiting) {
			// The range can grow after the last progress and canplaythrough
			// events. Check only this pending seek until the handoff expires.
			const finish = () => {
				target.releaseRange();
				complete(target);
				updateButton();
			};
			const check = setInterval(() => {
				if (!stillSelected(target)) return;
				if (media.seeking || media.currentTime > 1) return finish();
				if (!canReach()) return;
				media.currentTime = seconds;
				finish();
			}, 150);
			target.releaseRange = () => {
				clearInterval(check);
				media.removeEventListener("seeking", finish);
				target.releaseRange = null;
			};
			media.addEventListener("seeking", finish);
			media.preload = "auto";
			return;
		}
		try { media.currentTime = seconds; } catch { /* Non-seekable streams. */ }
	}
	function play(target, fromButton) {
		target.playing = true;
		target.media.play().then(() => {
			if (!stillSelected(target)) return;
			target.playing = target.retry = false;
			complete(target);
			updateButton();
		}, () => {
			if (!stillSelected(target)) return;
			target.playing = false;
			target.retry = true;
			updateButton();
			if (fromButton && button) button.textContent = "Use the page’s playback controls";
		});
	}
	function refresh() { attempt(false); }
	function attempt(fromButton) {
		if (!onRoute()) return;
		const seen = new Set();
		const watch = doc => {
			seen.add(doc);
			if (watchers.has(doc)) return;
			const stop = watchMediaDocument(doc, refresh, true);
			const view = doc.defaultView, navigation = view?.navigation;
			navigation?.addEventListener("currententrychange", refresh);
			if (!navigation) {
				view?.addEventListener("popstate", refresh);
				view?.addEventListener("hashchange", refresh);
			}
			doc.addEventListener("emptied", refresh, true);
			doc.addEventListener("loadstart", refresh, true);
			watchers.set(doc, () => {
				stop();
				navigation?.removeEventListener("currententrychange", refresh);
				if (!navigation) {
					view?.removeEventListener("popstate", refresh);
					view?.removeEventListener("hashchange", refresh);
				}
				doc.removeEventListener("emptied", refresh, true);
				doc.removeEventListener("loadstart", refresh, true);
			});
		};
		for (const target of targets) {
			const media = getMedia(target, watch);
			if (media === null) {
				discard(target);
			} else if (target.media) {
				if (fromButton && target.retry && !target.playing) play(target, true);
			} else if (media && (waiting || fromButton)) {
				if (target.entry.sourceKey) {
					const matches = matchesWebsiteMediaSource(media, target.entry.sourceKey);
					if (matches === false) discard(target);
					if (matches === null) {
						// Let Firefox select a playable <source> without seeking
						// or playing. Don't let a neighbor take this one's place.
						target.candidate = media;
						if (media.preload !== "metadata") media.preload = "metadata";
					}
					if (!matches) continue;
				}
				const source = watchWebsiteMediaSource(media);
				if (!source) continue;
				target.media = media;
				target.source = source;
				if (media.readyState >= HTMLMediaElement.HAVE_METADATA) seek(target);
				else {
					// A preload=none player won't emit loadedmetadata on its own.
					target.seek = () => {
						if (!stillSelected(target)) return;
						target.seek = null;
						seek(target);
						complete(target);
						updateButton();
					};
					media.addEventListener("loadedmetadata", target.seek, {once:true, signal:controller.signal});
					if (media.preload === "none") media.preload = "metadata";
				}
				if (target.entry.playing) play(target, fromButton);
				else {
					media.pause();
					complete(target);
				}
			}
		}
		for (const [doc, stop] of watchers) if (!seen.has(doc)) {
			stop();
			watchers.delete(doc);
		}
		updateButton();
	}
	const timer = setTimeout(() => {
		waiting = false;
		for (const target of targets) if (target.releaseRange) {
			target.releaseRange();
			complete(target);
		}
		refresh();
	}, 30000);
	gMediaRestore = () => {
		controller.abort();
		for (const stop of watchers.values()) stop();
		watchers.clear();
		for (const target of targets) target.releaseRange?.();
		targets.clear();
		clearTimeout(timer);
		clearInterval(routeCheck);
		button?.remove();
	};
	refresh();
	return true;
}

const WEBSITE_FILTERS = {
	none:"none", blur:"blur(16px)", fade:"opacity(10%)",
	"blur (1px)":"blur(1px)", "blur (2px)":"blur(2px)", "blur (4px)":"blur(4px)",
	"blur (8px)":"blur(8px)", "blur (16px)":"blur(16px)", "blur (32px)":"blur(32px)",
	"fade (80%)":"opacity(20%)", "fade (90%)":"opacity(10%)", "fade (100%)":"opacity(0%)",
	grayscale:"grayscale(100%)", invert:"invert(100%)", sepia:"sepia(100%)"
};

function applyWebsiteFilter(name, custom, intensity) {
	const root = document.documentElement;
	if (!root) return false;
	if (name != null) {
		let value;
		if (name === "custom") value = custom;
		else if (intensity === undefined) value = WEBSITE_FILTERS[name];
		else if (name === "blur") value = `blur(${intensity}px)`;
		else if (name === "fade") value = `opacity(${100 - intensity}%)`;
		else if (name === "grayscale" || name === "invert" || name === "sepia") value = `${name}(${intensity}%)`;
		if (!value || !CSS.supports("filter", value)) return false;
		root.style.setProperty("--leechblock-website-filter", value);
		root.classList.add("leechblock-website-filter");
	} else {
		root.classList.remove("leechblock-website-filter");
		root.style.removeProperty("--leechblock-website-filter");
	}
	return true;
}
/*** EVENT HANDLERS BEGIN HERE ***/

function handleMessage(message, sender, sendResponse) {

	switch (message.type) {

		case "website-timer":
			updateTimer(message.timers);
			break;

		case "website-alert":
			if (message.text) showAlert(message.text);
			else hideAlert();
			sendResponse(true);
			break;

		case "website-page-info":
			if (message.url === document.URL) {
				const ready = document.readyState !== "loading";
				sendResponse({
					url: document.URL, documentId: gWebsiteDocumentId, referrer: document.referrer, focus: document.hasFocus(),
					...(ready ? { title: document.title, text: message.text ? document.body?.innerText ?? "" : "" } : {})
				});
			}
			break;

		case "website-document-id":
			if (message.url === document.URL) sendResponse(gWebsiteDocumentId);
			break;

		case "website-pause-media":
			sendResponse(pauseWebsiteMedia(message));
			break;

		case "website-check-media-hold":
			sendResponse(!!gMediaHold && message.documentId === gWebsiteDocumentId &&
				message.holdVersion === gMediaHold.capture.holdVersion);
			break;

		case "website-release-media":
			if (message.documentId === gWebsiteDocumentId) releaseMediaHold();
			sendResponse({accepted:true});
			break;

		case "website-resume-media":
			sendResponse({accepted: restoreWebsiteMedia(message)});
			break;

		case "website-filter":
			sendResponse({accepted: applyWebsiteFilter(message.filter,message.custom,message.intensity)});
			break;

	}

}

function onFocus(event) {
	if (gBreakControl && event.isTrusted) loadBreakPosition(gBreakControl);
	browser.runtime.sendMessage({type:"website-focus",url:document.URL,documentId:gWebsiteDocumentId,focus:true});
}

function onBlur(event) {
	if (gTimerDrag && gTimerDrag.keyboard) finishTimerDrag(true);
	browser.runtime.sendMessage({type:"website-focus",url:document.URL,documentId:gWebsiteDocumentId,focus:false});
}

function onPageHide(event) {
	if (!event.isTrusted) return;
	mediaPageHidden = true;
	releaseMediaHold();
	cancelMediaRestore();
	finishTimerDrag(!!(gTimerDrag && gTimerDrag.keyboard));
	if (gTimerLayoutFrame !== null) {
		window.cancelAnimationFrame(gTimerLayoutFrame);
		gTimerLayoutFrame = null;
	}
	for (let group of gTimerGroups.values()) {
		group.element.remove();
	}
	gTimerGroups.clear();
	gTimers.clear();
	gBreakControl = null;

	if (gAlert && gAlert.parentNode) {
		gAlert.parentNode.removeChild(gAlert);
		gAlert = null;
	}
}

browser.runtime.onMessage.addListener(handleMessage);

notifyLoaded();

window.addEventListener("focus", onFocus);
window.addEventListener("blur", onBlur);
window.addEventListener("pagehide", onPageHide);
window.addEventListener("pageshow", event => { if (event.isTrusted) mediaPageHidden = false; });
window.addEventListener("resize", scheduleTimerLayout);
window.addEventListener("scroll", scheduleTimerLayout);
document.addEventListener("fullscreenchange", onFullscreenChange);
if (window.visualViewport) {
	window.visualViewport.addEventListener("resize", scheduleTimerLayout);
	window.visualViewport.addEventListener("scroll", scheduleTimerLayout);
}
