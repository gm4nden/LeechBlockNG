/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

(() => {
	if (window === window.top) return;

	const players = "video,audio";
	let holding = 0, releasedThrough = 0, hidden = false, observer;
	const pause = media => { if (media.paused === false) media.pause(); };
	const stopPlay = event => {
		if (event.target.matches?.(players)) pause(event.target);
	};
	function reachableFromTop() {
		try {
			for (let child = window; child !== window.top; child = child.parent) {
				// An inaccessible intermediate document also blocks top-level traversal.
				if (!child.parent.document) return false;
			}
			return true;
		} catch { return false; }
	}
	function release() {
		if (!holding) return;
		holding = 0;
		observer.disconnect();
		observer = null;
		document.removeEventListener("play", stopPlay, true);
	}
	function ready() {
		if (!reachableFromTop()) browser.runtime.sendMessage({type:"website-child-media-ready"}).catch(() => {});
	}
	browser.runtime.onMessage.addListener((message, sender) => {
		if (message.type !== "website-child-media-hold" || sender.id !== browser.runtime.id) return;
		const {holdVersion} = message;
		if (!message.hold) {
			// Do not let a delayed ready reply reactivate a released hold.
			releasedThrough = Math.max(releasedThrough, holdVersion);
			if (holding <= releasedThrough) release();
			return;
		}
		if (hidden || holdVersion <= releasedThrough || holdVersion <= holding || reachableFromTop()) return;
		if (!holding) {
			document.addEventListener("play", stopPlay, true);
			observer = new MutationObserver(records => {
				for (const record of records) for (const node of record.addedNodes) {
					if (node.matches?.(players)) pause(node);
					node.querySelectorAll?.(players).forEach(pause);
				}
			});
			observer.observe(document, {childList:true, subtree:true});
		}
		holding = holdVersion;
		document.querySelectorAll(players).forEach(pause);
	});
	window.addEventListener("pagehide", event => {
		if (!event.isTrusted) return;
		hidden = true;
		release();
	});
	window.addEventListener("pageshow", event => {
		if (!event.isTrusted || !event.persisted) return;
		hidden = false;
		ready();
	});
	ready();
})();
