/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const LIMIT_PERIOD = {
	"3600": "this hour",
	"86400": "today",
	"604800": "this week"
};

function log(message) { console.log("[LBNG] " + message); }
function warn(message) { console.warn("[LBNG] " + message); }

function getElement(id) { return document.getElementById(id); }

var gAccessConfirmed = false;
var gClockOffset;
var gOverrideConfirm;
var gOverrideMins;
var gOverrideLimit = false;
var gActivating = false;
var gOverrideLimitPeriod;
var gOverrideLimitLeft;
var gOverrideSetNames = [];
var gClockTimeOpts;

// Initialize form
//
function initForm() {
	//log("initForm");

	// Set up JQuery UI widgets
	$("#activate").button();
	$("#activate").click(activateOverride);
	$("#cancel").button();
	$("#cancel").click(closePage);
}

// Initialize page
//
function initializePage() {
	//log("initializePage");

	browser.runtime.sendMessage({ type: "tool-options" }).then(onGot, onError);

	function onGot(options) {

		// Initialize form
		initForm();

		setTheme(options["theme"]);

		// Get clock time format
		gClockTimeOpts = {};
		let clockTimeFormat = options["clockTimeFormat"];
		if (clockTimeFormat > 0) {
			gClockTimeOpts.hour12 = (clockTimeFormat == 1);
		}

		gClockOffset = options["clockOffset"];

		gOverrideConfirm = options["orc"];
		gOverrideMins = options["orm"];

		// Check override limit (if specified)
		let orln = options["orln"];
		let orlp = options["orlp"];
		let orlc = options["orlc"];
		if (orln && orlp) {
			gOverrideLimit = true;
			gOverrideLimitPeriod = LIMIT_PERIOD[orlp];
			gOverrideLimitLeft = Math.max(0, orln - orlc);
			if (gOverrideLimitLeft == 0) {
				$("#alertLimitNum").html(orln);
				$("#alertLimitReachedPeriod").html(gOverrideLimitPeriod);
				$("#alertLimitReached").dialog("open");
				return;
			}
		}

		gOverrideSetNames = options.names;
		confirmAccess(options.challenge);
	}

	function onError(error) {
		warn("Cannot get options: " + error);
		$("#alertRetrieveError").dialog("open");
	}
}

// Close page
//
function closePage() {
	// Request tab close
	browser.runtime.sendMessage({ type: "close" });
}

// Set focus to minutes input field
//
function focusMins() {
	$("#mins").focus();
}

// Confirm access to override
//
function confirmAccess(challenge) {
	function onPaste(e) { e.preventDefault(); }

	if (challenge?.type === "password") {
		$("#promptPasswordInput").attr("type", challenge.hidden ? "password" : "text");
		$("#promptPasswordInput").val("");
		if (challenge.preventPaste) $("#promptPasswordInput").on("paste", onPaste);
		$("#promptPassword").dialog("open");
		$("#promptPasswordInput").focus();
	} else if (challenge?.type === "code") {
		let numLines = displayAccessCode(challenge.code, challenge.asImage);
		resizePromptInputHeight(numLines);
		$("#promptAccessCodeInput").val("");
		$("#promptAccessCodeInput").on("paste", onPaste);
		$("#promptAccessCode").dialog("open");
		$("#promptAccessCodeInput").focus();
	} else if (gOverrideMins) {
		// Override duration already specified in General options
		activateOverride();
	} else {
		// Override duration not specified in General options
		$("#form").show();
		setTimeout(focusMins, 100);
	}
}

// Display access code (as text or image)
//
function displayAccessCode(code, asImage) {
	let codeText = getElement("promptAccessCodeText");
	let codeImage = getElement("promptAccessCodeImage");
	let codeCanvas = getElement("promptAccessCodeCanvas");

	let lines = [];
	let idx = 0;
	do {
		let chunk = code.substring(idx, idx + 64)
		let spaceIdx = chunk.lastIndexOf(" ");
		if (spaceIdx == -1) {
			lines.push(chunk);
			idx += 64;
		} else {
			lines.push(chunk.substring(0, spaceIdx));
			idx += spaceIdx + 1;
		}
	} while (idx < code.length);

	if (asImage) {
		// Display code as image
		codeText.style.display = "none";
		codeImage.style.display = "";
		let ctx = codeCanvas.getContext("2d");
		ctx.font = "normal 14px monospace";
		let width = ctx.measureText(code.substring(0, 64)).width + 8;
		let height = lines.length * 16 + 8;
		codeCanvas.width = width * devicePixelRatio;
		codeCanvas.height = height * devicePixelRatio;
		ctx.scale(devicePixelRatio, devicePixelRatio);
		codeCanvas.style.width = width + 'px';
		codeCanvas.style.height = height + 'px';
		ctx.font = "normal 14px monospace"; // resizing canvas resets font!
		ctx.fillStyle = "#000";
		for (let i = 0; i < lines.length; i++) {
			ctx.fillText(lines[i], 4, 16 * (i+1));
		}
	} else {
		// Display code as text
		codeText.style.display = "";
		codeImage.style.display = "none";
		for (let i = 0; i < lines.length; i++) {
			codeText.appendChild(document.createTextNode(lines[i]));
			codeText.appendChild(document.createElement("br"));
		}
	}

	return lines.length;
}

// Convert #promptAccessCodeInput to a textarea and resize its height based
// on the number of lines of the access code
//
function resizePromptInputHeight(numLines) {
	if (numLines < 2) return;
	let codeInput = getElement("promptAccessCodeInput");
	let textarea = document.createElement("textarea");
	textarea.id = codeInput.id;
	textarea.font = codeInput.font;
	textarea.rows = numLines;
	textarea.cols = codeInput.size;
	codeInput.replaceWith(textarea);
}

// Activate override
//
async function activateOverride() {
	if (gActivating) return;
	const minutes = gOverrideMins || $("#mins").val();
	if (!minutes || !checkPosIntFormat(minutes)) {
		$("#mins").val("");
		$("#alertNoDuration").dialog("open");
		return;
	}

	gActivating = true;
	$("#activate").button("disable");
	let result;
	try {
		result = await browser.runtime.sendMessage({ type: "override", minutes });
	} catch (error) {
		gActivating = false;
		$("#activate").button("enable");
		window.alert(error.message);
		return;
	}

	if (gOverrideConfirm) {
		// Show confirmation dialog
		const endTime = new Date(result.until + gClockOffset * 60000);
		$("#alertOverrideEndTime").html(endTime.toLocaleTimeString(undefined, gClockTimeOpts));
		if (gOverrideSetNames.length > 0) {
			$("#alertOverrideNoSets").hide();
			$("#alertOverrideSets").show();
			$("#alertOverrideSetList").empty().append($("<ul>").append(gOverrideSetNames.map(name => $("<li>").text(name)[0])));
		}
		if (gOverrideLimit) {
			$("#alertOverrideLimit").show();
			$("#alertLimitLeft").html(result.remaining);
			$("#alertLimitPeriod").html(gOverrideLimitPeriod);
		}
		$("#alertOverrideActivated").dialog("open");
	} else {
		// Close page immediately (no confirmation dialog)
		closePage();
	}
}

// Initialize access control prompt
//
function initAccessControlPrompt(prompt) {
	// Create functions for buttons
	let dialogButtons = {
		OK: async function () {
			let input = $(`#${prompt}Input`);
			let accepted;
			try {
				accepted = await browser.runtime.sendMessage({ type: "override-authorize", value: input.val() });
			} catch (error) {
				window.alert(error.message);
				return;
			}
			if (accepted) {
				gAccessConfirmed = true;
				if (gOverrideMins) {
					// Slight delay to allow focus to pass to new dialog
					setTimeout(activateOverride, 100);
				} else {
					$("#form").show();
					setTimeout(focusMins, 100);
				}
				$(`#${prompt}`).dialog("close");
			} else {
				input.val("");
				input.effect({ effect: "highlight", color: "#ff0000" });
				input.focus();
			}
		},
		Cancel: function () {
			$(`#${prompt}`).dialog("close");
		}
	};

	// Initialize prompt dialog
	$(`#${prompt}`).dialog({
		autoOpen: false,
		modal: true,
		width: 600,
		buttons: dialogButtons,
		close: function (event, ui) { if (!gAccessConfirmed) closePage(); }
	});

	// Connect ENTER key to OK button
	$(`#${prompt}Input`).keydown(
		function (event) {
			if (event.which == 13) {
				dialogButtons.OK();
			}
		}
	);
}

/*** STARTUP CODE BEGINS HERE ***/

// Initialize alert dialogs
$("div[id^='alert']").dialog({
	autoOpen: false,
	modal: true,
	width: 500,
	buttons: {
		OK: function () { $(this).dialog("close"); }
	}
});
$("#alertLimitReached").dialog({
	close: function (event, ui) { closePage(); }
});
$("#alertOverrideActivated").dialog({
	close: function (event, ui) { closePage(); }
});

// Initialize access control prompts
initAccessControlPrompt("promptPassword");
initAccessControlPrompt("promptAccessCode");

document.addEventListener("DOMContentLoaded", initializePage);
