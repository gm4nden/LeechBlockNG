/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

let retryTimer;
const baseTitle = document.title;
const setLabel = document.getElementById("lbBlockedSet")?.innerText;
let infoRequest = 0;

function showCustomBlock(info) {
	if (!info) return;
	const get = id => document.getElementById(id);

	const url = get("lbBlockedURL");
	if (url && info.blockedURL) url.innerText = info.blockedURL.length > 60 ?
		info.blockedURL.substring(0, 57) + "..." : info.blockedURL;

	const link = get("lbBlockedURLLink");
	if (link && info.blockedURL) {
		if (info.disableLink) link.removeAttribute("href");
		else link.setAttribute("href", info.blockedURL);
	}

	const set = get("lbBlockedSet");
	if (set && info.blockedSet) {
		set.innerText = info.blockedSetName || (setLabel ?? set.innerText) + " " + info.blockedSet;
		document.title = baseTitle + " (" + set.innerText + ")";
	}

	function showText(container, label, text) {
		const section = get(container), value = get(label);
		if (section && value) {
			value.innerText = text || "";
			section.style.display = text ? "" : "none";
		}
	}
	showText("lbKeywordMatched", "lbKeywordMatch", info.keywordMatch);
	showText("lbCustomMsgDiv", "lbCustomMsg", info.customMsg);

	const unblock = get("lbUnblockTime");
	if (unblock && info.unblockTime) unblock.innerText = info.unblockTime;

	// A remote page has no authority to admit or restore a tab. Retry only
	// through the live adapter, which checks the original redirect proof and
	// configured deadline before revisiting the restricted destination.
	window.clearTimeout(retryTimer);
	if (info.reloadSecs > 0) retryTimer = window.setTimeout(() =>
		browser.runtime.sendMessage({ type: "custom-block-retry" }).catch(reportError),
		info.reloadSecs * 1000);
}

function reportError(error) {
	console.warn("[LBNG] Cannot recover blocked tab: " + error.message);
}

function requestCustomBlock() {
	const request = ++infoRequest, url = document.location.href;
	return browser.runtime.sendMessage({ type: "custom-block-info" }).then(info => {
		if (request === infoRequest && url === document.location.href) showCustomBlock(info);
	}, reportError);
}

if (/^https?:$/.test(document.location.protocol)) {
	browser.runtime.onMessage.addListener(message => {
		if (message.type === "custom-block-refresh" && message.url === document.location.href) requestCustomBlock();
	});
	requestCustomBlock();
} else {
	// The native adapter recovers a former Classic gate restored by the
	// browser, rather than treating its historical URL as admission proof.
	browser.runtime.sendMessage({ type: "recover-gate" }).catch(reportError);
}
