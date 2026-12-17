/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const form = document.getElementById("form");
const input = document.getElementById("url");
const submit = document.getElementById("testURL");
const results = document.getElementById("results");
const status = document.getElementById("diagnostic-status");
const invalidURL = "Enter a complete HTTP, HTTPS, or file URL.";
const outcomes = {
	"match": "Matches for blocking",
	"no-match": "Does not match for blocking",
	"conditional": "Match depends on page or navigation details",
	"count-only": "Allowed and eligible to count toward usage",
};
const privacyScope = {normal: "Non-private tabs only", private: "Private tabs only", any: "Any privacy mode"};
const tabScope = {active: "Active tabs only", background: "Background tabs only", any: "Any tab"};
const singleLine = text => text.replace(/[\r\n]+/g, " ");

function describe(row) {
	const heading = row.source === "advanced" ? `Advanced block set: ${singleLine(row.ruleName)}` :
		`Website restriction: ${singleLine(row.ruleName)} · Website: ${singleLine(row.siteName)}`;
	const lines = [heading, row.enabled ? outcomes[row.result] : "Disabled for enforcement"];
	if (row.referrer) lines.push(`Referrer unresolved: a matching referrer can ${row.referrer === "allow" ? "exempt the page" : "target the page"}.`);
	if (row.keyword) {
		const scope = row.keyword.scope === "title" ? "the page title" : "the page title and text";
		lines.push(`Keyword unresolved: a match in ${scope} ${row.keyword.mode === "allow" ? "can exempt the page" : "is required"}.`);
	}
	lines.push(`Scope: ${privacyScope[row.privacy]} · ${tabScope[row.tabScope]}`);
	return lines.join("\n");
}

input.addEventListener("input", () => {
	results.value = "";
	status.textContent = "";
	input.removeAttribute("aria-invalid");
});

form.addEventListener("submit", async event => {
	event.preventDefault();
	if (submit.disabled) return;
	const url = input.value;
	results.value = "";
	input.removeAttribute("aria-invalid");
	submit.disabled = true;
	status.textContent = "Testing saved restrictions…";
	try {
		const {rows} = await browser.runtime.sendMessage({type: "website-settings", op: "diagnose", url});
		if (input.value !== url) return;
		results.value = rows.map(describe).join("\n\n");
		status.textContent = rows.length ? "URL test complete." : "No saved website restrictions or advanced block sets to test.";
	} catch (error) {
		if (input.value !== url) return;
		const message = error?.message;
		if (message === invalidURL) {
			status.textContent = invalidURL;
			input.setAttribute("aria-invalid", "true");
			input.focus();
		} else if (message === "Unlock website settings before making this change.") {
			status.textContent = "Unlock website settings before opening Diagnostics.";
		} else if (message === "Classic access prevention is active. Try again outside its blocked hours.") {
			status.textContent = message;
		} else {
			status.textContent = "Could not test the URL against saved restrictions.";
		}
	} finally {
		submit.disabled = false;
	}
});

submit.disabled = false;
