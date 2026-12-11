/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

function log(message) { console.log("[LBNG] " + message); }
function warn(message) { console.warn("[LBNG] " + message); }

function getElement(id) { return document.getElementById(id); }


var gFormHTML;
var gRules = [];
var gActivating = false;

// Initialize form (with specified number of block sets)
//
function initForm(rules) {

	// Reset form to original HTML
	$("#form").html(gFormHTML);

	gRules = rules;

	// Use HTML for first check box to create other check boxes
	let blockSetHTML = $("#blockSets").html();
	if (!rules.length) $("#blockSets").empty();
	for (let set = 2; set <= rules.length; set++) {
		let nextSetHTML = blockSetHTML
				.replace(/(Block Set) 1/g, `$1 ${set}`)
				.replace(/(id|for)="(\w+)1"/g, `$1="$2${set}"`);
		$("#blockSets").append(nextSetHTML);
	}

	// Set up JQuery UI widgets
	$("#activate").button();
	$("#activate").click(onActivate);
	$("#cancel").button();
	$("#cancel").click(onCancel);
}

// Refresh page
//
function refreshPage() {
	if (gActivating) return;
	$("#form").hide();
	browser.runtime.sendMessage({ type: "tool-options" }).then(onGot, onError);

	function onGot({ theme, hours, mins, rules }) {

		// Initialize form
		initForm(rules);
		setTheme(theme);
		getElement("hours").value = hours ?? "";
		getElement("mins").value = mins ?? "";
		for (let i = 0; i < rules.length; i++) {
			getElement(`blockSet${i + 1}`).checked = rules[i].selected;
			getElement(`blockSetLabel${i + 1}`).textContent = rules[i].name;
		}

		$("#form").show();
	}

	function onError(error) {
		warn("Cannot get options: " + error);
		$("#alertRetrieveError").dialog("open");
	}
}

// Handle activate button click
//
async function onActivate() {
	if (gActivating) return;

	// Get lockdown duration
	let hours = getElement("hours").value;
	let mins = getElement("mins").value;
	let duration = hours * 3600 + mins * 60;

	if (!Number.isFinite(duration) || duration <= 0 || +hours < 0 || +mins < 0) {
		$("#alertNoDuration").dialog("open");
		return;
	}

	const ids = gRules.filter((rule, i) => getElement(`blockSet${i + 1}`).checked).map(rule => rule.id);
	if (!ids.length) {
		$("#alertNoSets").dialog("open");
		return;
	}
	gActivating = true;
	$("#activate").button("disable");
	try {
		await browser.runtime.sendMessage({ type: "lockdown", until: Date.now() + duration * 1000, ids, hours, mins });
		$("#form").hide({ effect: "fade", complete: closePage });
	} catch (error) {
		gActivating = false;
		$("#activate").button("enable");
		window.alert(error.message);
	}
}

// Handle cancel button click
//
function onCancel() {
	//log("onCancel");

	closePage();
}

// Close page
//
function closePage() {
	// Request tab close
	browser.runtime.sendMessage({ type: "close" });
}

/*** STARTUP CODE BEGINS HERE ***/

// Save original HTML of form
gFormHTML = $("#form").html();

// Initialize alert dialogs
$("div[id^='alert']").dialog({
	autoOpen: false,
	modal: true,
	width: 500,
	buttons: {
		OK: function () { $(this).dialog("close"); }
	}
});

document.addEventListener("DOMContentLoaded", refreshPage);
document.addEventListener("focus", refreshPage);
