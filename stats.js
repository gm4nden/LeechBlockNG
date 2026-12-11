/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

function getElement(id) { return document.getElementById(id); }

var gFormHTML;
var gRows = [];
var gClockOffset;
var gClockTimeOpts;

function initForm(rows) {
	$("#form").html(gFormHTML);
	gRows = rows;
	const count = rows.length;
	let rowHTML = $("#statsRow1").html();
	for (let set = 2; set <= count; set++) {
		let nextRowHTML = rowHTML.replace(/(Block Set) 1/g, `$1 ${set}`).replace(/id="(\w+)1"/g, `id="$1${set}"`);
		$("#statsTable").append(`<tr id="statsRow${set}">${nextRowHTML}</tr>`);
	}
	if (!count) {
		$("#statsRow1").remove();
		$("#statsTable").append($("<tr>").append($("<td>").attr("colspan", 9).text("No installed restrictions.")));
		getElement("restartAll").disabled = true;
	}
	$(":button").click(handleClick);
}

function refreshPage() {
	$("#form").hide();
	browser.runtime.sendMessage({ type: "website-settings", op: "statistics" }).then(onGot, onError);

	function onGot({ options, rows }) {
		initForm(rows);
		setTheme(options.theme);
		gClockTimeOpts = {};
		if (options.clockTimeFormat > 0) gClockTimeOpts.hour12 = options.clockTimeFormat == 1;
		gClockOffset = (+options.clockOffset || 0) * 60000;
		const now = Date.now();
		for (let i = 0; i < rows.length; i++) {
			const { name, start, total, balance, rollover, lockdownUntil } = rows[i];
			const set = i + 1;
			getElement(`blockSetName${set}`).innerText = name;
			if (start != null) {
				const days = Math.max(1, 1 + Math.floor((now + gClockOffset) / 86400000) - Math.floor((start + gClockOffset) / 86400000));
				const weeks = Math.ceil(days / 7);
				getElement(`startTime${set}`).innerText = getFormattedClockTime(start);
				getElement(`totalTime${set}`).innerText = formatTime(total);
				getElement(`perWeekTime${set}`).innerText = formatTime(total / weeks);
				getElement(`perDayTime${set}`).innerText = formatTime(total / days);
			}
			if (balance != null) getElement(`timeLeft${set}`).innerText = formatTime(balance);
			if (rollover != null) getElement(`rolloverTime${set}`).innerText = formatTime(rollover);
			if (lockdownUntil > now) getElement(`ldEndTime${set}`).innerText = getFormattedClockTime(lockdownUntil);
		}
		$("#form").show();
	}

	function onError(error) { window.alert(error.message); }
}

function getFormattedClockTime(time) {
	return new Date(time + gClockOffset).toLocaleString(undefined, gClockTimeOpts);
}

async function handleClick(event) {
	const button = event.currentTarget;
	let message;
	if (button.id === "restartAll") message = { type: "restart", set: 0 };
	else if (/^restart\d+$/.test(button.id)) message = { type: "restart", id: gRows[+button.id.slice(7) - 1].id };
	if (!message) return;
	button.disabled = true;
	try {
		await browser.runtime.sendMessage(message);
		refreshPage();
	} catch (error) {
		button.disabled = false;
		window.alert(error.message);
	}
}

gFormHTML = $("#form").html();
document.addEventListener("DOMContentLoaded", refreshPage);
document.addEventListener("focus", refreshPage);
