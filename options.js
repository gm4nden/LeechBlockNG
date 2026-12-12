/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const DEFAULT_OPTIONS_FILE = "LeechBlockOptions-#.txt";
const DEFAULT_JSON_FILE = "LeechBlockOptions-#.json";
const DERIVED_SET_OPTIONS = ["blockRE", "allowRE", "referRE", "keywordRE"];

const SUB_OPTIONS = {
	"applyFilter" : [ "filterName", "filterMute", "filterCustom" ],
	"allowOverride" : [ "allowOverLock" ]
};

function log(message) { console.log("[LBNG] " + message); }
function warn(message) { console.warn("[LBNG] " + message); }

function getElement(id) { return document.getElementById(id); }


function escape(str) { return str.replace(/\n/g, "\\n"); }

var gIsAndroid = false;
var gFormHTML;
var gBlockTabHTML, gBlockSetHTML;
var gNumSets, gNumSetsMin;
var gSetLocked;
var gSetOrdering, gSetReordered;
var gTabIndex = 0;
var gSimplified = false;
var gDraftSimplified;
var gGeneralLocked;
var gLoadedOptions, gActiveLockdowns, gLockTimer;
var gClockTimeOpts;
var gWebsiteBase;
var gAuthoredOptions = {};
var gLegacyZeroLimits = new Map();
var gDeletedTimerIds = new Set();
var gDeletedRows = new Map();
var gSavingOptions = false;

// Initialize form (with specified number of block sets)
//
function initForm(options) {
	// Reset form to original HTML
	$("#form").html(gFormHTML);

	gNumSets = +options.numSets;
	gNumSetsMin = 1;

	// Keep deleted rows read-only by identity, not by their position.
	gDeletedRows.clear();
	gSetLocked = [];
	gSetOrdering = [];
	for (let set = 1; set <= gNumSets; set++) {
		gSetLocked[set] = false;
		gSetOrdering[set] = set;
		const timerId = options[`timerId${set}`].toLowerCase();
		if (gDeletedTimerIds.has(timerId)) {
			const row = {};
			for (const name in PER_SET_OPTIONS) row[name] = options[name + set];
			for (const name of DERIVED_SET_OPTIONS) row[name] = options[name + set];
			gDeletedRows.set(timerId, row);
		}
	}
	gSetReordered = false;

	// Set maximum number of block sets
	$("#maxSets").text(MAX_SETS);

	// Set version text
	$("#version").text(browser.runtime.getManifest().version);

	// Use HTML for first block set to create other block sets
	gBlockTabHTML = $("#tabBlockSet1").html();
	gBlockSetHTML = $("#blockSet1").html();
	for (let set = 2; set <= gNumSets; set++) {
		appendBlockSet(set);
	}

	// Set up JQuery UI widgets
	$("#tabs").tabs({ activate: onActivate });
	for (let set = 1; set <= gNumSets; set++) {
		initBlockSetControls(set);
	}
	$("#simpOptsGen").click(function (e) { showSimplifiedOptions(true); });
	$("#fullOptsGen").click(function (e) { showSimplifiedOptions(false); });
	$("#accessPasswordShow").change(accessPasswordShow);
	$("#theme").change(function (e) { setTheme($("#theme").val()); });
	$("#clockOffset").click(showClockOffsetTime);
	$("#clockOffset").keyup(showClockOffsetTime);
	$("#clockOffsetTime").click(showClockOffsetTime);
	$("#exportOptions").click(exportOptions);
	$("#importOptions").click(importOptions);
	$("#exportOptionsJSON").click(exportOptionsJSON);
	$("#exportOptionsSync").click(() => browser.tabs.create({url:browser.runtime.getURL("website/settings.html#upload-sync")}));
	$("#importOptionsSync").click(() => browser.tabs.create({url:browser.runtime.getURL("website/settings.html#review-sync")}));
	$("#openDiagnostics").click(openDiagnostics);
	$("#saveOptions").button();
	$("#saveOptions").click({ closeOptions: false }, saveOptions);
	$("#saveOptionsClose").button();
	$("#saveOptionsClose").click({ closeOptions: true }, saveOptions);
	initBlockSetTabs();

	if (gIsAndroid) {
		// Hide sync options (sync storage not supported on Android yet)
		getElement("syncOpts2").style.display = "none";
	}

	// Set active tab
	if (gTabIndex < 0) {
		// -ve index = other tab (General, About)
		let index = Math.max(0, gTabIndex + gNumSets + 2);
		$("#tabs").tabs("option", "active", index);
	} else {
		// +ve index = block set tab
		let index = Math.min(gTabIndex, gNumSets - 1);
		$("#tabs").tabs("option", "active", index);
	}

	function onActivate(event, ui) {
		let index = ui.newTab.index();
		gTabIndex = (index < gNumSets) ? index : (index - gNumSets - 2);
	}
}

// Create a block set from the original, uninitialized markup.
//
function appendBlockSet(set) {
	let tabHTML = gBlockTabHTML
			.replace(/(Block Set) 1/g, `$1 ${set}`)
			.replace(/(id|href)="(#?\w+)1"/g, `$1="$2${set}"`);
	let setHTML = gBlockSetHTML
			.replace(/(id|for|name|aria-describedby)="(\w+)1"/g, `$1="$2${set}"`);
	$("#tabGeneral").before(`<li id="tabBlockSet${set}">${tabHTML}</li>`);
	$("#paneGeneral").before(`<div id="blockSet${set}">${setHTML}</div>`);
}

function initBlockSetControls(set) {
	$(`#moveSetL${set}`).click(function () {
		swapSets(set, set - 1);
		$("#tabs").tabs("option", "active", set - 2);
	});
	$(`#moveSetR${set}`).click(function () {
		swapSets(set, set + 1);
		$("#tabs").tabs("option", "active", set);
	});
	$(`#simpOpts${set}`).click(function () { showSimplifiedOptions(true); });
	$(`#fullOpts${set}`).click(function () { showSimplifiedOptions(false); });
	// Updating the label on blur moves adjacent tabs between pointer down
	// and click, swallowing the user's first attempt to switch tabs.
	$(`#setName${set}`).on("input", function () { updateBlockSetName(set, this.value); });
	for (let name in SUB_OPTIONS) {
		$(`#${name}${set}`).change(function () { updateSubOptions(set); });
	}
	$(`#allDay${set}`).click(function () { $(`#times${set}`).val(ALL_DAY_TIMES); });
	$(`#blockURL${set}`).change(function () { updatePasswordPageOptions(set); });
	$(`#defaultPage${set}`).click(function () {
		$(`#blockURL${set}`).val(DEFAULT_BLOCK_URL);
		updatePasswordPageOptions(set);
	});
	$(`#delayingPage${set}`).click(function () {
		$(`#blockURL${set}`).val(DELAYED_BLOCK_URL);
		updatePasswordPageOptions(set);
	});
	$(`#passwordPage${set}`).click(function () {
		$(`#blockURL${set}`).val(PASSWORD_BLOCK_URL);
		updatePasswordPageOptions(set);
	});
	$(`#blankPage${set}`).click(function () {
		$(`#blockURL${set}`).val("about:blank");
		updatePasswordPageOptions(set);
	});
	$(`#resetOpts${set}`).click(function () {
		resetSetOptions(set);
		$("#alertResetOptions").dialog("open");
	});
	$(`#showAdvOpts${set}`).click(function () {
		$(`#showAdvOpts${set}`).css("display", "none");
		$(`#advOpts${set}`).css("display", "block");
	});
	for (let kind of ["Block", "Allow", "Keyword"]) {
		$(`#clearRegExp${kind}${set}`).click(function () { $(`#regexp${kind}${set}`).val(""); });
		$(`#genRegExp${kind}${set}`).click(function () {
			let sites = $(`#sites${set}`).val();
			let regexps = getRegExpSites(sites, getElement("matchSubdomains").checked);
			$(`#regexp${kind}${set}`).val(regexps[kind.toLowerCase()]);
		});
	}
	$(`#cancelLockdown${set}`).click(async function () {
		try {
			const original = gSetOrdering[set];
			await browser.runtime.sendMessage({ type: "lockdown", set: original, base: gWebsiteBase });
			gActiveLockdowns.delete(original);
			this.disabled = true;
			$("#alertLockdownCancel").dialog("open");
		} catch (error) { window.alert(error.message); }
	});
	$(`#advOpts${set}`).css("display", "none");
}

// Dragging and the context menu share the existing staged save workflow.
//
function initBlockSetTabs() {
	let nav = $("#tabs > ul");
	let menu = getElement("blockSetMenu");
	let duplicate = getElement("duplicateBlockSet");
	let remove = getElement("deleteBlockSet");
	let menuSet = null;
	let menuLink = null;
	menu.hidden = true;

	function closeMenu(restoreFocus = false) {
		menu.hidden = true;
		if (menuLink) {
			menuLink.setAttribute("aria-expanded", "false");
			if (restoreFocus) menuLink.focus();
		}
		menuSet = null;
	}

	function openMenu(tab, x, y) {
		closeMenu();
		menuSet = +tab.id.slice(11);
		menuLink = tab.querySelector("a");
		menuLink.setAttribute("aria-expanded", "true");
		duplicate.disabled = !canDuplicateSet(menuSet);
		remove.disabled = !canDeleteSet(menuSet);
		menu.hidden = false;
		let bounds = menu.getBoundingClientRect();
		menu.style.left = `${Math.max(4, Math.min(x, innerWidth - bounds.width - 4))}px`;
		menu.style.top = `${Math.max(4, Math.min(y, innerHeight - bounds.height - 4))}px`;
		(menu.querySelector("button:not(:disabled)") || menu).focus();
	}

	nav.sortable({
		items: "> li[id^='tabBlockSet']:not(.block-set-locked)",
		handle: "a",
		helper: "clone",
		distance: 6,
		tolerance: "pointer",
		containment: "parent",
		placeholder: "block-set-placeholder",
		forcePlaceholderSize: true,
		start: function () { closeMenu(); },
		stop: function (event, ui) {
			let source = +ui.item.attr("id").slice(11);
			let target = nav.children("li[id^='tabBlockSet']").index(ui.item) + 1;
			// Panel IDs remain positional; move their contents, not their identities.
			for (let set = 1; set <= gNumSets; set++) {
				$("#tabGeneral").before($(`#tabBlockSet${set}`));
			}
			let low = Math.min(source, target);
			let high = Math.max(source, target);
			for (let set = low; set <= high; set++) {
				if (gSetLocked[set]) return;
			}
			let direction = Math.sign(target - source);
			for (let set = source; set != target; set += direction) {
				swapSets(set, set + direction);
			}
			$("#tabs").tabs("option", "active", target - 1);
			$(`#tabBlockSet${target} a`).trigger("focus");
		}
	});
	nav.on("contextmenu", "li[id^='tabBlockSet']", function (event) {
		event.preventDefault();
		let bounds = this.getBoundingClientRect();
		openMenu(this, event.clientX || bounds.left, event.clientY || bounds.bottom);
	});
	nav.on("keydown", "li[id^='tabBlockSet']", function (event) {
		if (event.key == "ContextMenu" || (event.shiftKey && event.key == "F10")) {
			event.preventDefault();
			let bounds = this.getBoundingClientRect();
			openMenu(this, bounds.left, bounds.bottom);
		}
	});
	$(duplicate).off(".blockSetMenu").on("click.blockSetMenu", function () {
		let set = menuSet;
		closeMenu();
		duplicateSet(set);
	});
	$(remove).off(".blockSetMenu").on("click.blockSetMenu", function () {
		let set = menuSet;
		closeMenu();
		deleteSet(set);
	});
	$(menu).off(".blockSetMenu").on("keydown.blockSetMenu", function (event) {
		if (event.key == "Escape" || event.key == "Tab") {
			if (event.key == "Escape") event.preventDefault();
			closeMenu(true);
		} else if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
			event.preventDefault();
			let items = Array.from(menu.querySelectorAll("button:not(:disabled)"));
			if (!items.length) return;
			let index = items.indexOf(document.activeElement);
			if (event.key == "Home") index = 0;
			else if (event.key == "End") index = items.length - 1;
			else index = (index + (event.key == "ArrowDown" ? 1 : -1) + items.length) % items.length;
			items[index].focus();
		}
	}).on("focusout.blockSetMenu", function (event) {
		if (!menu.contains(event.relatedTarget)) closeMenu();
	});
	$(document).off("pointerdown.blockSetMenu").on("pointerdown.blockSetMenu", function (event) {
		if (!menu.contains(event.target)) closeMenu();
	});
	$(window).off(".blockSetMenu").on("resize.blockSetMenu scroll.blockSetMenu", function () {
		closeMenu();
	});
}

function canDuplicateSet(set) {
	return set >= 1 && set <= gNumSets && !gSetLocked[set] && !deletedRow(set)
			&& !getElement("numSets").disabled && gNumSets < MAX_SETS;
}

function duplicateSet(source) {
	if (!canDuplicateSet(source)) return;

	let target = ++gNumSets;
	appendBlockSet(target);
	gSetLocked[target] = false;
	// Zero denotes a new set, not another reference to the source's counters.
	gSetOrdering[target] = 0;
	gSetReordered = true;
	initBlockSetControls(target);
	for (let name in PER_SET_OPTIONS) {
		let { type, id } = PER_SET_OPTIONS[name];
		if (type == "array") {
			for (let i = 0; i < PER_SET_OPTIONS[name].def.length; i++) {
				getElement(`${id}${i}${target}`).checked = getElement(`${id}${i}${source}`).checked;
			}
		} else {
			let from = getElement(`${id}${source}`);
			let to = getElement(`${id}${target}`);
			if (name == "conjMode") to.selectedIndex = from.selectedIndex;
			else if (type == "boolean") to.checked = from.checked;
			else to.value = from.value;
		}
	}
	getElement(`timerId${target}`).value = crypto.randomUUID();
	let name = getElement(`setName${source}`).value || `Block Set ${source}`;
	getElement(`setName${target}`).value = `${name} (copy)`;
	updateBlockSetName(target, getElement(`setName${target}`).value);
	updatePasswordPageOptions(target);
	updateSubOptions(target);
	if (gIsAndroid) disableNonAndroidOptions(target);
	getElement(`cancelLockdown${target}`).disabled = true;
	if (+getElement("numSets").value < target) getElement("numSets").value = target;
	showSimplifiedOptions(gSimplified);
	$("#tabs").tabs("refresh");
	$("#tabs > ul").sortable("refresh");
	updateMoveSetButtons();
	$("#tabs").tabs("option", "active", target - 1);
	$(`#tabBlockSet${target} a`).trigger("focus");
}

function canDeleteSet(set) {
	return set >= 1 && set <= gNumSets && gNumSets > 1
			&& !getElement("numSets").disabled
			&& !gSetLocked.slice(set, gNumSets + 1).some(Boolean);
}

function deleteSet(set) {
	if (!canDeleteSet(set)) return;

	let active = $("#tabs").tabs("option", "active");
	for (let next = set; next < gNumSets; next++) {
		swapSets(next, next + 1);
	}
	$(`#tabBlockSet${gNumSets}, #blockSet${gNumSets}`).remove();
	// Keep the old extent for cleanup, but never reuse a removed set's counters.
	gSetOrdering[gNumSets] = 0;
	gSetReordered = true;
	gNumSets--;
	let count = getElement("numSets");
	count.value = Math.max(gNumSets, +count.value - 1);
	if (active >= set) active--;
	else if (active == set - 1) active = Math.min(active, gNumSets - 1);
	$("#tabs").tabs("refresh");
	$("#tabs > ul").sortable("refresh");
	updateMoveSetButtons();
	$("#tabs").tabs("option", "active", active);
	$("#tabs > ul .ui-tabs-active a").trigger("focus");
}

// Swap two sets
//
function swapSets(set1, set2) {
	// Keep track of reordering
	let order1 = gSetOrdering[set1];
	let order2 = gSetOrdering[set2];
	gSetOrdering[set1] = order2;
	gSetOrdering[set2] = order1;
	gSetReordered = true;

	// Swap set options and update form
	swapSetOptions(set1, set2);
	updateMoveSetButtons();
	updateBlockSetName(set1, $(`#setName${set1}`).val());
	updateBlockSetName(set2, $(`#setName${set2}`).val());
	for (let set of [set1, set2]) {
		updatePasswordPageOptions(set);
		updateSetOptionsState(set);
	}
	$(`#showAdvOpts${set1}`).css("display", "initial");
	$(`#showAdvOpts${set2}`).css("display", "initial");
	$(`#advOpts${set1}`).css("display", "none");	
	$(`#advOpts${set2}`).css("display", "none");	
}

// Show simplified or full options
//
function showSimplifiedOptions(simplify) {
	if (simplify) {
		// Show simplified options
		$(".simplifiable").css("display", "none");
		$("fieldset[id^='advOpts']").css("display", "none");
		$("button[id^='simpOpts']").hide();
		$("button[id^='fullOpts']").show();
	} else {
		// Show full options
		$(".simplifiable").css("display", "");
		$("button[id^='simpOpts']").show();
		$("button[id^='fullOpts']").hide();
	}

	gSimplified = simplify;
	// A locked disclosure switch is local. Keep any preference staged
	// before the boundary so Save never silently discards an edit.
	if (!gGeneralLocked) gDraftSimplified = simplify;
}

// Update block set name on tab
//
function updateBlockSetName(set, name) {
	const label = name || `Block Set ${set}`;
	getElement(`blockSetName${set}`).innerText = deletedRow(set) ? `${label} (deleted)` : label;
}

function deletedRow(set) {
	return gDeletedRows.get(getElement(`timerId${set}`).value.toLowerCase());
}

// Update show/hide password page options
//
function updatePasswordPageOptions(set) {
	let show = $(`#blockURL${set}`).val() == PASSWORD_BLOCK_URL;
	$(`#passwordPageOpts${set}`).css("display", show ? "" : "none");
}

// Validate and normalize editable General controls before collecting the draft.
//
function validateGeneralOptions() {
	let numSets = $("#numSets").val();
	if (!numSets || !checkPosIntFormat(numSets)) {
		$("#tabs").tabs("option", "active", gNumSets);
		$("#numSets").focus();
		$("#alertBadNumSets").dialog("open");
		return false;
	}
	let accessPreventTimes = $("#accessPreventTimes").val();
	if (!checkTimePeriodsFormat(accessPreventTimes)) {
		$("#tabs").tabs("option", "active", gNumSets);
		$("#accessPreventTimes").focus();
		$("#alertBadTimes").dialog("open");
		return false;
	}
	let overrideMins = $("#overrideMins").val();
	if (!checkPosIntFormat(overrideMins)) {
		$("#tabs").tabs("option", "active", gNumSets);
		$("#overrideMins").focus();
		$("#alertBadMinutes").dialog("open");
		return false;
	}
	let overrideLimitNum = $("#overrideLimitNum").val();
	if (!checkPosIntFormat(overrideLimitNum)) {
		$("#tabs").tabs("option", "active", gNumSets);
		$("#overrideLimitNum").focus();
		$("#alertBadOverrideLimitNum").dialog("open");
		return false;
	}
	let timerMaxHours = $("#timerMaxHours").val();
	if (!checkPosIntFormat(timerMaxHours)) {
		$("#tabs").tabs("option", "active", gNumSets);
		$("#timerMaxHours").focus();
		$("#alertBadHours").dialog("open");
		return false;
	}
	let warnSecs = $("#warnSecs").val();
	if (!checkPosIntFormat(warnSecs)) {
		$("#tabs").tabs("option", "active", gNumSets);
		$("#warnSecs").focus();
		$("#alertBadSeconds").dialog("open");
		return false;
	}
	let saveSecs = $("#saveSecs").val();
	if (!saveSecs || !checkPosIntFormat(saveSecs)) {
		$("#tabs").tabs("option", "active", gNumSets);
		$("#saveSecs").focus();
		$("#alertBadSeconds").dialog("open");
		return false;
	}
	let processTabsSecs = $("#processTabsSecs").val();
	if (!processTabsSecs || !checkPosIntFormat(processTabsSecs)) {
		$("#tabs").tabs("option", "active", gNumSets);
		$("#processTabsSecs").focus();
		$("#alertBadSeconds").dialog("open");
		return false;
	}
	let clockOffset = $("#clockOffset").val();
	if (!checkPosNegIntFormat(clockOffset)) {
		$("#tabs").tabs("option", "active", gNumSets);
		$("#clockOffset").focus();
		$("#alertBadClockOffset").dialog("open");
		return false;
	}
	let ignoreJumpSecs = $("#ignoreJumpSecs").val();
	if (!checkPosIntFormat(ignoreJumpSecs)) {
		$("#tabs").tabs("option", "active", gNumSets);
		$("#ignoreJumpSecs").focus();
		$("#alertBadSeconds").dialog("open");
		return false;
	}

	// Prevent removal of block sets with disabled options
	if (!getElement("numSets").disabled && numSets < gNumSetsMin) {
		$("#numSets").val(gNumSetsMin);
	}

	// Clean time periods for preventing access to options (and disallow 0000-2400)
	accessPreventTimes = cleanTimePeriods(accessPreventTimes);
	$("#accessPreventTimes").val(accessPreventTimes);
	if (accessPreventTimes == ALL_DAY_TIMES) {
		$("#tabs").tabs("option", "active", gNumSets);
		$("#accessPreventTimes").focus();
		$("#alertBadAccessPreventTimes").dialog("open");
		return false;
	}

	return true;
}

// Save options to local storage (returns true if success)
//
function saveOptions(event) {
	//log("saveOptions");
	if (gSavingOptions) return false;

	// Check format for text fields in block sets
	for (let set = 1; set <= gNumSets; set++) {
		if (deletedRow(set)) continue;
		// Get field values
		let times = $(`#times${set}`).val();
		let limitMins = $(`#limitMins${set}`).val();
		let limitOffset = $(`#limitOffset${set}`).val();
		let delaySecs = $(`#delaySecs${set}`).val();
		let delayAllowMins = $(`#delayAllowMins${set}`).val();
		let minBlock = $(`#minBlock${set}`).val();
		let reloadSecs = $(`#reloadSecs${set}`).val();
		let waitSecs = $(`#waitSecs${set}`).val();
		let blockURL = $(`#blockURL${set}`).val();

		// Check field values
		if (!checkTimePeriodsFormat(times)) {
			$("#tabs").tabs("option", "active", (set - 1));
			$(`#times${set}`).focus();
			$("#alertBadTimes").dialog("open");
			return false;
		}
		if (!checkPosNumberFormat(limitMins) ||
			isLegacyZeroLimit(limitMins) && gLegacyZeroLimits.get(getElement(`timerId${set}`).value.toLowerCase()) !== limitMins) {
			$("#tabs").tabs("option", "active", (set - 1));
			$(`#limitMins${set}`).focus();
			$("#alertBadTimeLimit").dialog("open");
			return false;
		}
		if (!checkPosNegIntFormat(limitOffset)) {
			$("#tabs").tabs("option", "active", (set - 1));
			$(`#limitOffset${set}`).focus();
			$("#alertBadTimeLimitOffset").dialog("open");
			return false;
		}
		if (!delaySecs || !checkPosIntFormat(delaySecs)) {
			$("#tabs").tabs("option", "active", (set - 1));
			$(`#delaySecs${set}`).focus();
			$("#alertBadSeconds").dialog("open");
			return false;
		}
		if (!checkPosIntFormat(delayAllowMins)) {
			$("#tabs").tabs("option", "active", (set - 1));
			$(`#delayAllowMins${set}`).focus();
			$("#alertBadMinutes").dialog("open");
			return false;
		}
		if (!checkPosIntFormat(minBlock)) {
			$("#tabs").tabs("option", "active", (set - 1));
			$(`#minBlock${set}`).focus();
			$("#alertBadMinutes").dialog("open");
			return false;
		}
		if (!checkPosIntFormat(reloadSecs)) {
			$("#tabs").tabs("option", "active", (set - 1));
			$(`#reloadSecs${set}`).focus();
			$("#alertBadSeconds").dialog("open");
			return false;
		}
		if (!checkPosIntFormat(waitSecs)) {
			$("#tabs").tabs("option", "active", (set - 1));
			$(`#waitSecs${set}`).focus();
			$("#alertBadSeconds").dialog("open");
			return false;
		}
		if (!checkBlockURLFormat(blockURL)) {
			$("#tabs").tabs("option", "active", (set - 1));
			$(`#blockURL${set}`).focus();
			$("#alertBadBlockURL").dialog("open");
			return false;
		}
		for (let name of ["timerOffsetX", "timerOffsetY"]) {
			let input = getElement(`${name}${set}`);
			if (!checkTimerOffsetFormat(input.value)) {
				$("#tabs").tabs("option", "active", (set - 1));
				input.reportValidity();
				input.focus();
				return false;
			}
		}
	}

	// Don't normalize disabled controls into edits. Still send the full draft
	// so the background can reject General edits if a lock started since load.
	if (!gGeneralLocked && !validateGeneralOptions()) return false;
	const numSets = getElement("numSets").value;
	const options = { simplified: gDraftSimplified };

	// General options
	for (let name in GENERAL_OPTIONS) {
		let type = GENERAL_OPTIONS[name].type;
		let id = GENERAL_OPTIONS[name].id;
		if (id) {
			if (type == "boolean") {
				options[name] = getElement(id).checked;
			} else if (type == "string") {
				options[name] = getElement(id).value;
			}
		}
	}

	// Per-set options
	let needHistoryPerm = false;
	const refreshIds = [];
	for (let set = 1; set <= gNumSets; set++) {
		const archived = deletedRow(set);
		if (archived) {
			for (const name in archived) options[name + set] = archived[name];
			continue;
		}
		for (let name in PER_SET_OPTIONS) {
			let type = PER_SET_OPTIONS[name].type;
			let id = PER_SET_OPTIONS[name].id;

			// Set option value
			if (name == "sites") {
				const value = getElement(`${id}${set}`).value;
				const saved = gLoadedOptions[`sites${set}`];
				// Don't sort a protected hosted list or regenerate its
				// expressions. Pending edits still go through authorization.
				if (gSetLocked[set] && options.matchSubdomains === gLoadedOptions.matchSubdomains &&
						value === saved?.replace(/\s+/g, "\n")) {
					options[`sites${set}`] = saved;
					for (const key of DERIVED_SET_OPTIONS) options[key + set] = gLoadedOptions[key + set];
					continue;
				}
				const sites = cleanSites(value, getElement(`sortSites${set}`).checked);
				options[`sites${set}`] = sites;

				// Get regular expressions to match sites
				let regexps = getRegExpSites(sites, options["matchSubdomains"]);
				options[`blockRE${set}`] = regexps.block;
				options[`allowRE${set}`] = regexps.allow;
				options[`referRE${set}`] = regexps.refer;
				options[`keywordRE${set}`] = regexps.keyword;
			} else if (name == "times") {
				const times = getElement(`${id}${set}`).value;
				options[`times${set}`] = gSetLocked[set] ? times : cleanTimePeriods(times);
			} else if (name == "conjMode") {
				options[`${name}${set}`] = getElement(`${id}${set}`).selectedIndex == 1;
			} else if (type == "boolean") {
				options[`${name}${set}`] = getElement(`${id}${set}`).checked;
			} else if (type == "string") {
				options[`${name}${set}`] = getElement(`${id}${set}`).value;
			} else if (type == "array") {
				let val = PER_SET_OPTIONS[name].def.slice();
				for (let i = 0; i < val.length; i++) {
					val[i] = getElement(`${id}${i}${set}`).checked;
				}
				options[`${name}${set}`] = val;
			}
		}

		if (options[`sitesURL${set}`] && getElement(`refreshHosted${set}`).checked) refreshIds.push(options[`timerId${set}`]);
		needHistoryPerm ||= options[`addHistory${set}`];
	}

	// Give newly added sets a persistent identity before their first reload.
	for (let set = gNumSets + 1; set <= Math.min(MAX_SETS, +numSets); set++) {
		// Adding sets alongside a staged deletion must not revive discarded slots.
		if (gSetOrdering.length > gNumSets + 1) {
			for (let name in PER_SET_OPTIONS) {
				let def = PER_SET_OPTIONS[name].def;
				options[`${name}${set}`] = Array.isArray(def) ? def.slice() : def;
			}
			for (const name of DERIVED_SET_OPTIONS) {
				options[`${name}${set}`] = "";
			}
		}
		options[`timerId${set}`] = crypto.randomUUID();
	}

	if (!browser.history && needHistoryPerm) {
		// Request permission to access browser history
		browser.permissions.request({ permissions: ["history"] });
	}

	commitClassicOptions(options,event.data.closeOptions,refreshIds);

	return true;
}

// Keep the draft and its editor session open until the entire save, including
// any hosted lists, has committed. A failed fetch can be retried as-is.
async function commitClassicOptions(options,close,refreshIds=[]) {
	if (gSavingOptions) return;
	gSavingOptions=true;
	const form=getElement("form"),buttons=$("#saveOptions, #saveOptionsClose");
	form.inert=true;
	buttons.button("disable");
	const finish=()=>{
		gSavingOptions=false;
		form.inert=false;
		buttons.button("enable");
	};
	let saved=false;
	try {
		const request={type:"website-settings",base:gWebsiteBase,options,refreshIds};
		const {notices}=await browser.runtime.sendMessage({...request,op:"classic-plan"});
		if(notices.length && !window.confirm(notices.join("\n\n")+"\n\nSave with this carry-forward?")) return;
		await browser.runtime.sendMessage({...request,op:"classic-save",allowLossy:notices.length>0});
		saved=true;
		$("#form").hide({effect:"fade",complete:()=>{
			finish();
			if(close) closeOptions(); else retrieveOptions();
		}});
	} catch(error) {
		window.alert(error.message);
	} finally {
		if(!saved) finish();
	}
}

// Close options tab
//
function closeOptions() {
	// Request tab close
	browser.runtime.sendMessage({ type: "close" });
}

// Retrieve options from local storage
//
function retrieveOptions() {
	//log("retrieveOptions");

	browser.runtime.sendMessage({type:"website-settings",op:"classic-read"}).then(reply=>{
		gWebsiteBase = reply.base;
		gAuthoredOptions = reply.authoredOptions ?? {};
		onGot(reply);
	},error=>{
		const notice=document.createElement("p"),link=document.createElement("a");
		notice.textContent=error.message+" "; link.href=browser.runtime.getURL("website/settings.html");link.textContent="Open website settings";notice.append(link);document.body.prepend(notice);
	});

	function onGot(reply) {
		const {options, activeLockdownSets, deletedTimerIds} = reply;
		clearInterval(gLockTimer);
		cleanOptions(options);
		gLoadedOptions = options;
		gActiveLockdowns = new Set(activeLockdownSets);
		gLegacyZeroLimits.clear();
		for (let set = 1; set <= +options.numSets; set++) {
			const limit = options[`limitMins${set}`];
			if (isLegacyZeroLimit(limit)) gLegacyZeroLimits.set(options[`timerId${set}`].toLowerCase(),limit);
		}

		// Initialize form
		gDeletedTimerIds = new Set(deletedTimerIds);
		initForm(options);

		setTheme(options["theme"]);

		gGeneralLocked = reply.generalLocked;
		gDraftSimplified = options.simplified;
		showSimplifiedOptions(gDraftSimplified);

		// Get clock time format
		gClockTimeOpts = {};
		let clockTimeFormat = options["clockTimeFormat"];
		if (clockTimeFormat > 0) {
			gClockTimeOpts.hour12 = (clockTimeFormat == 1);
		}

		// Per-set options
		for (let set = 1; set <= gNumSets; set++) {
			getElement(`refreshHosted${set}`).checked = false;
			for (let name in PER_SET_OPTIONS) {
				let type = PER_SET_OPTIONS[name].type;
				let id = PER_SET_OPTIONS[name].id;
				let val = options[`${name}${set}`];

				// Set component value
				if (name == "sites") {
					getElement(`${id}${set}`).value = val.replace(/\s+/g, "\n");
				} else if (name == "conjMode") {
					getElement(`${id}${set}`).selectedIndex = val ? 1 : 0;
				} else if (type == "boolean") {
					getElement(`${id}${set}`).checked = val;
				} else if (type == "string") {
					getElement(`${id}${set}`).value = val;
				} else if (type == "array") {
					for (let i = 0; i < val.length; i++) {
						getElement(`${id}${i}${set}`).checked = val[i];
					}
				}
			}

			// Apply custom set name to tab (if specified)
			updateBlockSetName(set, options[`setName${set}`]);

			// Update show/hide password page options
			updatePasswordPageOptions(set);
		}

		// General options
		for (let name in GENERAL_OPTIONS) {
			let type = GENERAL_OPTIONS[name].type;
			let id = GENERAL_OPTIONS[name].id;
			if (id) {
				if (type == "boolean") {
					getElement(id).checked = options[name];
				} else if (type == "string") {
					getElement(id).value = options[name];
				}
			}
		}

		applyLocks(reply, true);
		if (reply.watchLocks) gLockTimer = setInterval(refreshLocks, 1000);

		// Authorization is carried by this tab from the main editor.
		$("#form").show({effect:"fade"});
	}

}

// Show/hide access password
//
function accessPasswordShow() {
	let input = getElement("accessPassword");
	let checkbox = getElement("accessPasswordShow");
	input.type = checkbox.checked ? "text" : "password";
}

// Show adjusted time based on clock offset
//
function showClockOffsetTime() {
	let clockOffset = $("#clockOffset").val();
	if (!clockOffset || !checkPosNegIntFormat(clockOffset)) {
		$("#clockOffsetTime").css("display", "none");
	} else {
		let timedate = new Date(Date.now() + (clockOffset * 60000));
		$("#clockOffsetTime").html(timedate.toLocaleString(undefined, gClockTimeOpts));
		$("#clockOffsetTime").css("display", "inline");
	}
}

// Compile options for export
//
function compileExportOptions(passwords) {
	let options = {};

	// Classic backups cannot mark a row as deleted. Leave it empty rather
	// than exporting it as a restriction that a fresh import would enforce.
	for (let set = 1; set <= gNumSets; set++) {
		if (deletedRow(set)) {
			options[`sites${set}`] = "";
			continue;
		}
		for (let name in PER_SET_OPTIONS) {
			if (!passwords && name.startsWith("passwordSetSpec")) continue;
			let type = PER_SET_OPTIONS[name].type;
			let id = PER_SET_OPTIONS[name].id;

			// Set option value
			if (name == "sites") {
				let sortSites = getElement(`sortSites${set}`).checked;
				let sites = cleanSites(getElement(`${id}${set}`).value, sortSites);
				options[`${name}${set}`] = sites;
			} else if (name == "times") {
				let times = cleanTimePeriods(getElement(`${id}${set}`).value);
				options[`${name}${set}`] = times;
			} else if (name == "conjMode") {
				options[`${name}${set}`] = getElement(`${id}${set}`).selectedIndex == 1;
			} else if (type == "boolean") {
				options[`${name}${set}`] = getElement(`${id}${set}`).checked;
			} else if (type == "string") {
				options[`${name}${set}`] = escape(getElement(`${id}${set}`).value);
			} else if (type == "array") {
				let val = PER_SET_OPTIONS[name].def.slice();
				for (let i = 0; i < val.length; i++) {
					val[i] = getElement(`${id}${i}${set}`).checked;
				}
				options[`${name}${set}`] = val;
			}
		}
	}

	// General options
	for (let name in GENERAL_OPTIONS) {
		if (!passwords && (name == "password" || name == "orp")) continue;
		let type = GENERAL_OPTIONS[name].type;
		let id = GENERAL_OPTIONS[name].id;
		if (id) {
			if (type == "boolean") {
				options[name] = getElement(id).checked;
			} else if (type == "string") {
				options[name] = escape(getElement(id).value);
			}
		}
	}

	// The form displays enforced administrator controls as well as the
	// user's current draft. Only the latter belongs in a portable backup.
	// Replace protected values after collecting the draft, without adding
	// fields excluded by the Export Passwords checkbox.
	const authoredCount = +gAuthoredOptions.numSets;
	for (const key of Object.keys(options)) {
		const numbered = /^(.+?)(\d+)$/.exec(key);
		if (numbered && PER_SET_OPTIONS[numbered[1]] && +numbered[2] > authoredCount) {
			delete options[key];
		} else if (Object.hasOwn(gAuthoredOptions, key)) {
			const value = gAuthoredOptions[key];
			options[key] = typeof value === "string" ? escape(value) : value;
		}
	}

	return options;
}

// Apply imported options
//
function applyImportOptions(options) {
	// The background resolves imported timer identities before we fill
	// Classic defaults. This also handles an empty synchronized archive.
	cleanOptions(options);
	// Initialize form
	initForm(options);

	// Per-set options
	for (let set = 1; set <= gNumSets; set++) {
		for (let name in PER_SET_OPTIONS) {
			let type = PER_SET_OPTIONS[name].type;
			let id = PER_SET_OPTIONS[name].id;
			let val = options[`${name}${set}`];

			if (val != undefined) {
				// Set component value
				if (name == "sites") {
					getElement(`${id}${set}`).value = val.replace(/\s+/g, "\n");
				} else if (name == "conjMode") {
					getElement(`${id}${set}`).selectedIndex = val ? 1 : 0;
				} else if (type == "boolean") {
					getElement(`${id}${set}`).checked = val;
				} else if (type == "string") {
					getElement(`${id}${set}`).value = val;
				} else if (type == "array") {
					for (let i = 0; i < val.length; i++) {
						getElement(`${id}${i}${set}`).checked = val[i];
					}
				}
			}
		}
		getElement(`refreshHosted${set}`).checked = false;

		// Apply Chrome-specific options
		let val = options[`prevExts${set}`];
		if (val != undefined) {
			getElement(`prevAddons${set}`).checked = val;
		}

		// Apply custom set name to tab (if specified)
		updateBlockSetName(set, options[`setName${set}`]);

		// Update show/hide password page options
		updatePasswordPageOptions(set);

		updateSetOptionsState(set);
	}

	// General options
	for (let name in GENERAL_OPTIONS) {
		let type = GENERAL_OPTIONS[name].type;
		let id = GENERAL_OPTIONS[name].id;
		if (id && options[name] != undefined) {
			if (type == "boolean") {
				getElement(id).checked = options[name];
			} else if (type == "string") {
				getElement(id).value = options[name];
			}
		}
	}
	showSimplifiedOptions(gSimplified);
	updateMoveSetButtons();
}

// Download blob file
//
function downloadBlobFile(blob, filename) {
	let a = document.createElement("a");
	a.href = URL.createObjectURL(blob);
	a.setAttribute("download", filename);
	a.setAttribute("type", blob.type);
	a.dispatchEvent(new MouseEvent("click"));
}

// Export options to text file
//
function exportOptions() {
	let exportPasswords = getElement("exportPasswords").checked;

	let options = compileExportOptions(exportPasswords);

	// Convert options to text lines
	let lines = [];
	for (let option in options) {
		let value = options[option];
		if (/^days\d+$/.test(option)) {
			lines.push(option + "=" + encodeDays(value) + "\n");
		} else {
			lines.push(option + "=" + value + "\n");
		}
	}

	// Create blob and download it
	let blob = new Blob(lines, { type: "text/plain", endings: "native" });
	let filename = DEFAULT_OPTIONS_FILE.replace("#", getTimestampSuffix());
	downloadBlobFile(blob, filename);

	$("#alertExportSuccess").dialog("open");
}

// Import options from text file
//
function importOptions() {
	let file = getElement("importFile").files[0];
	if (!file) {
		$("#alertNoImportFile").dialog("open");
		return;
	}

	// Read and process file
	let reader = new FileReader();
	reader.onload = processImportFile;
	reader.readAsText(file);

	async function processImportFile(event) {
		try {
			const options = await browser.runtime.sendMessage({type:"website-settings",op:"classic-import",base:gWebsiteBase,text:event.target.result});
			applyImportOptions(options);
			$("#tabs").tabs("option", "active", gNumSets);
			$("#alertImportSuccess").dialog("open");
		} catch (error) {
			window.alert(error.message);
		}
	}
}

// Export options to JSON file
//
function exportOptionsJSON() {
	let exportPasswords = getElement("exportPasswords").checked;

	let options = compileExportOptions(exportPasswords);

	// Convert options to JSON string
	let json = JSON.stringify(options);

	// Create blob and download it
	let blob = new Blob([json], { type: "application/json", endings: "native" });
	let filename = DEFAULT_JSON_FILE.replace("#", getTimestampSuffix());
	downloadBlobFile(blob, filename);

	$("#alertExportSuccess").dialog("open");
}

// Open diagnostics page
//
function openDiagnostics() {
	let fullURL = browser.runtime.getURL("diagnostics.html");

	browser.tabs.create({ url: fullURL });
}

// Swap options for two block sets
//
function swapSetOptions(set1, set2) {
	// Move controls whose state does not come from per-set options.
	const cancel1 = getElement(`cancelLockdown${set1}`), cancel2 = getElement(`cancelLockdown${set2}`);
	[cancel1.disabled, cancel2.disabled] = [cancel2.disabled, cancel1.disabled];
	const refresh1 = getElement(`refreshHosted${set1}`), refresh2 = getElement(`refreshHosted${set2}`);
	[refresh1.checked, refresh2.checked] = [refresh2.checked, refresh1.checked];

	// Swap all per-set options
	for (let name in PER_SET_OPTIONS) {
		let type = PER_SET_OPTIONS[name].type;
		let id = PER_SET_OPTIONS[name].id;

		// Swap component values and enabled/disabled states
		if (name == "conjMode") {
			let comp1 = getElement(`${id}${set1}`);
			let comp2 = getElement(`${id}${set2}`);
			let index = comp1.selectedIndex;
			comp1.selectedIndex = comp2.selectedIndex;
			comp2.selectedIndex = index;
		} else if (type == "boolean") {
			let comp1 = getElement(`${id}${set1}`);
			let comp2 = getElement(`${id}${set2}`);
			let checked = comp1.checked;
			comp1.checked = comp2.checked;
			comp2.checked = checked;
		} else if (type == "string") {
			let comp1 = getElement(`${id}${set1}`);
			let comp2 = getElement(`${id}${set2}`);
			let value = comp1.value;
			comp1.value = comp2.value;
			comp2.value = value;
		} else if (type == "array") {
			let def = PER_SET_OPTIONS[name].def;
			for (let i = 0; i < def.length; i++) {
				let comp1 = getElement(`${id}${i}${set1}`);
				let comp2 = getElement(`${id}${i}${set2}`);
				let checked = comp1.checked;
				comp1.checked = comp2.checked;
				comp2.checked = checked;
			}
		}
	}
}

// Reset options for block set to defaults
//
function resetSetOptions(set) {
	// Restore default set name to tab
	updateBlockSetName(set, "");

	// Restore per-set options
	for (let name in PER_SET_OPTIONS) {
		// Reset presentation, but keep this block set's persistent identity.
		if (name == "timerId") continue;
		let type = PER_SET_OPTIONS[name].type;
		let id = PER_SET_OPTIONS[name].id;
		let val = PER_SET_OPTIONS[name].def;

		// Set component value
		if (name == "conjMode") {
			getElement(`${id}${set}`).selectedIndex = val ? 1 : 0;
		} else if (type == "boolean") {
			getElement(`${id}${set}`).checked = val;
		} else if (type == "string") {
			getElement(`${id}${set}`).value = val;
		} else if (type == "array") {
			for (let i = 0; i < val.length; i++) {
				getElement(`${id}${i}${set}`).checked = val[i];
			}
		}
	}

	// Update enabled/disabled state of sub-options
	updateSubOptions(set);

	// Update show/hide password page options
	updatePasswordPageOptions(set);
}

function updateSetOptionsState(set) {
	const deleted = !!deletedRow(set);
	getElement(`deletedSetNotice${set}`).hidden = !deleted;
	const disabled = gSetLocked[set] || deleted;

	// Disable per-set options
	for (let name in PER_SET_OPTIONS) {
		let type = PER_SET_OPTIONS[name].type;
		let id = PER_SET_OPTIONS[name].id;
		if (type == "array") {
			let def = PER_SET_OPTIONS[name].def;
			for (let i = 0; i < def.length; i++) {
				getElement(`${id}${i}${set}`).disabled = disabled;
			}
		} else {
			getElement(`${id}${set}`).disabled = disabled;
		}
	}

	// Disable buttons
	let items = [
		"resetOpts",
		"allDay",
		"defaultPage", "delayingPage", "passwordPage", "blankPage",
		"clearRegExpBlock", "genRegExpBlock",
		"clearRegExpAllow", "genRegExpAllow",
		"clearRegExpKeyword", "genRegExpKeyword",
		"refreshHosted"
	];
	for (let item of items) {
		getElement(`${item}${set}`).disabled = disabled;
	}

	updateSubOptions(set);
	if (gIsAndroid && !deleted) disableNonAndroidOptions(set);
}

// Update permissions in place without replacing controls or their drafts.
function applyLocks({generalLocked, lockedSets, setsProtected}, initial = false) {
	const generalChanged = generalLocked !== gGeneralLocked;
	gGeneralLocked = generalLocked;
	gNumSetsMin = 1;
	let setChanged = initial, protectedSites = false;
	for (let set = 1; set <= gNumSets; set++) {
		const original = gSetOrdering[set];
		const locked = setsProtected || lockedSets.includes(original) || lockedSets.includes(set);
		if (locked) {
			gNumSetsMin = set;
			protectedSites ||= !!gLoadedOptions[`sites${original}`];
		}
		if (!initial && gSetLocked[set] === locked) continue;
		gSetLocked[set] = locked;
		updateSetOptionsState(set);
		getElement(`cancelLockdown${set}`).disabled = locked || !!deletedRow(set) || !gActiveLockdowns.has(original);
		setChanged = true;
	}
	if (setChanged) updateMoveSetButtons();
	if (!setChanged && !generalChanged && getElement("numSets").disabled === (generalLocked || setsProtected)) return;
	for (const {id} of Object.values(GENERAL_OPTIONS)) {
		if (id) getElement(id).disabled = generalLocked ||
				(id === "numSets" && setsProtected) || (id === "matchSubdomains" && protectedSites);
	}
	for (const id of ["accessPasswordShow", "exportOptions", "exportOptionsJSON", "exportOptionsSync"]) {
		getElement(id).disabled = generalLocked;
	}
	for (const id of ["importOptions", "importFile", "importOptionsSync"]) {
		getElement(id).disabled = generalLocked || setsProtected || lockedSets.length > 0;
	}
}

async function refreshLocks() {
	if (document.hidden || gSavingOptions) return;
	const loaded = gLoadedOptions;
	let locks;
	try {
		locks = await browser.runtime.sendMessage({type:"website-settings",op:"classic-locks"});
	} catch (error) {
		// Access prevention can start while a draft is open. Leave values
		// in place and keep checking for the next permitted window.
		if (loaded === gLoadedOptions && !gSavingOptions) {
			applyLocks({generalLocked:true, setsProtected:true, lockedSets:[]});
			getElement("form").title = error.message;
		}
		return;
	}
	if (loaded === gLoadedOptions && locks.base === gWebsiteBase && !gSavingOptions) {
		getElement("form").removeAttribute("title");
		applyLocks(locks);
	}
}

// Update enabled/disabled state of sub-options
//
function updateSubOptions(set) {
	for (let name in SUB_OPTIONS) {
		for (let subname of SUB_OPTIONS[name]) {
			let comp1 = getElement(`${name}${set}`);
			let comp2 = getElement(`${subname}${set}`);
			comp2.disabled = comp1.disabled || !comp1.checked;
		}
	}
}

// Disable options unavailable on Android
//
function disableNonAndroidOptions(set) {
	let addHistory = getElement(`addHistory${set}`);
	addHistory.checked = false;
	addHistory.disabled = true;
}

// Update enabled/disabled state of move set buttons
//
function updateMoveSetButtons() {
	for (let set = 1; set <= gNumSets; set++) {
		// Move-left button
		let msl_disabled = (set == 1 || gSetLocked[set] || gSetLocked[set - 1]);
		getElement(`moveSetL${set}`).disabled = msl_disabled;
		// Move-right button
		let msr_disabled = (set == gNumSets || gSetLocked[set] || gSetLocked[set + 1]);
		getElement(`moveSetR${set}`).disabled = msr_disabled;
		let tab = getElement(`tabBlockSet${set}`);
		tab.classList.toggle("block-set-locked", gSetLocked[set]);
		let link = tab.querySelector("a");
		link.title = gSetLocked[set] ? "This block set is locked."
				: "Drag to reorder. Right-click for set actions.";
		link.setAttribute("aria-haspopup", "menu");
		link.setAttribute("aria-controls", "blockSetMenu");
	}
}

// Handle keydown event
//
function handleKeyDown(event) {
	if (event.ctrlKey && event.which == 83) {
		event.preventDefault();
		if (!event.shiftKey) {
			// Ctrl+S -> Save Options
			$("#saveOptions").click();
		} else {
			// Ctrl+Shift+S -> Save Options & Close
			$("#saveOptionsClose").click();
		}
	}
}


/*** STARTUP CODE BEGINS HERE ***/

browser.runtime.getPlatformInfo().then(
	function (info) { gIsAndroid = (info.os == "android"); }
);

// Save original HTML of form
gFormHTML = $("#form").html();

// Initialize alert dialogs
$("div[id^='alert']").dialog({
	autoOpen: false,
	modal: true,
	width: 600,
	buttons: {
		OK: function () { $(this).dialog("close"); }
	}
});

document.addEventListener("DOMContentLoaded", retrieveOptions);

window.addEventListener("keydown", handleKeyDown);

