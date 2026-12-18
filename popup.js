/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const SUPPORT_URL = "https://www.proginosko.com/leechblock/support/";

// Initialize page
//
function initializePage() {
	browser.runtime.sendMessage({ type: "tool-options" }).then(onGot, error => console.warn(error.message));
	const protection = document.createElement("p");
	protection.setAttribute("role", "status");
	const buttons = document.getElementById("button-container");
	buttons.before(protection);

	const takeBreak = document.createElement("button");
	takeBreak.id = "takeBreak";
	takeBreak.type = "button";
	takeBreak.textContent = browser.i18n.getMessage("gateTakeBreak");
	takeBreak.disabled = true;
	buttons.prepend(takeBreak);

	let breakToken;
	let startingBreak = false;
	takeBreak.addEventListener("click", async () => {
		takeBreak.disabled = true;
		startingBreak = true;
		try {
			const { started } = await browser.runtime.sendMessage({
				type: "website-settings", op: "toolbar-take-break", token: breakToken
			});
			if (started) window.close();
		} catch (error) {
			protection.textContent = error.message;
		} finally {
			startingBreak = false;
		}
	});

	async function update() {
		try {
			const status = await browser.runtime.sendMessage({ type: "website-settings", op: "toolbar-status" });
			if (protection.textContent !== status.label) protection.textContent = status.label;
			breakToken = status.takeBreak;
			takeBreak.disabled = startingBreak || !breakToken;
		} catch (error) {
			takeBreak.disabled = true;
			protection.textContent = error.message;
		}
		window.setTimeout(update, 1000);
	}
	update();

	function onGot(options) {
		let theme = options["theme"];
		let link = document.getElementById("themeLink");
		if (link) {
			link.href = "/themes/" + (theme ? `${theme}.css` : "default.css");
		}
	}
}

// Open options page
//
function openOptions() {
	openExtensionPage("website/settings.html");
}

// Open lockdown page
//
function openLockdown() {
	openExtensionPage("lockdown.html");
}

// Open override page
//
function openOverride() {
	openExtensionPage("override.html");
}

// Open stats page
//
function openStats() {
	openExtensionPage("stats.html");
}

// Open extension page (either create new tab or activate existing tab)
//
function openExtensionPage(url) {
	let fullURL = browser.runtime.getURL(url);

	browser.tabs.query({ url: fullURL }).then(onGot, onError);

	function onGot(tabs) {
		if (tabs.length > 0) {
			// Bring tab to front
			browser.tabs.update(tabs[0].id, { active: true });
			if (browser.windows) {
				// Bring window to front
				browser.windows.update(tabs[0].windowId, { focused: true });
			}
		} else {
			// Create new tab
			browser.tabs.create({ url: fullURL });
		}
		window.close();
	}

	function onError(error) {
		// Create new tab
		browser.tabs.create({ url: fullURL });
		window.close();
	}
}

// Add sites
//
function addSites() {
	openExtensionPage("add-sites.html");
}

// Cancel override
//
function cancelOverride() {
	let message = {
		type: "override",
		endTime: 0
	};
	browser.runtime.sendMessage(message).then(() => window.close(), error => window.alert(error.message));
}

// Reset rollover time
//
function resetRollover() {
	let message = {
		type: "reset-rollover",
	};
	browser.runtime.sendMessage(message).then(() => window.close(), error => window.alert(error.message));
}

// Discard remaining time
//
function discardTime() {
	let message = {
		type: "discard-time",
	};
	browser.runtime.sendMessage(message).then(() => window.close(), error => window.alert(error.message));
}

// Open online support page
//
function openOnlineSupport() {
	browser.tabs.create({ url: SUPPORT_URL });

	window.close();
}

document.querySelector("#options").addEventListener("click", openOptions);
document.querySelector("#lockdown").addEventListener("click", openLockdown);
document.querySelector("#override").addEventListener("click", openOverride);
document.querySelector("#stats").addEventListener("click", openStats);
document.querySelector("#addSites").addEventListener("click", addSites);
document.querySelector("#cancelOverride").addEventListener("click", cancelOverride);
document.querySelector("#resetRollover").addEventListener("click", resetRollover);
document.querySelector("#discardTime").addEventListener("click", discardTime);
document.querySelector("#onlineSupport").addEventListener("click", openOnlineSupport);

document.addEventListener("DOMContentLoaded", initializePage);
