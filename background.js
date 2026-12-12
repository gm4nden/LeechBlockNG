/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Browser events, accounting, admission and effects belong to the native
// service. This script only routes the extension's tools and hosted-list edits.
const EXTENSION_URL = browser.runtime.getURL("");
const LOCKDOWN_PREFERENCES = "websiteLockdownPreferences";
var gWebsite = null;
const gSiteListRequests = new Map();
let gSiteListUpdates = Promise.resolve();
const overrideAccess = new Map();
let menuRevision = 0;

function warn(message) { console.warn("[LBNG] " + message); }

async function refreshMenus() {
	if (!browser.menus || !gWebsite) return;
	const revision = ++menuRevision;
	await browser.menus.removeAll();
	if (revision !== menuRevision) return;
	const context = gWebsite.options().contextMenu ? "all" : "action";
	const create = (id, title, extra = {}) => browser.menus.create({ id, title, contexts: [context], ...extra });
	for (const [id, title] of [["options", "optionsMenuItem"], ["lockdown", "lockdownMenuItem"],
			["override", "overrideMenuItem"], ["stats", "statisticsMenuItem"]]) {
		create(id, browser.i18n.getMessage(title));
	}
	browser.menus.create({ id: "separator", type: "separator", contexts: [context] });
	for (const [id, title, prefix] of [["addSite", "addSiteMenuItem", "website-host:"], ["addPage", "addPageMenuItem", "website-page:"]]) {
		create(id, browser.i18n.getMessage(title));
		for (const target of gWebsite.menuTargets()) create(prefix + target.id, target.name, { parentId: id });
	}
}

// Hosted lists are keyed by stable set identity, not the editor's slot.
function hostedSources(options, rules) {
	const sources = new Map();
	for (let set = 1; set <= +options.numSets; set++) {
		const url = options[`sitesURL${set}`];
		if (!url) continue;
		const id = rules ? rules.find(rule => rule.legacySet === set && rule.classicPolicy)?.id : options[`timerId${set}`];
		if (id) sources.set(id, { set, url, sites: options[`sites${set}`] });
	}
	return sources;
}

function sameHostedSource(a, b) {
	return a && b && a.url === b.url && (!a.url.includes("$S") || a.set === b.set);
}

function invalidateHostedLists(options) {
	if (!gSiteListRequests.size) return;
	const sources = hostedSources(options, installedRules(gWebsite));
	for (const [id, request] of gSiteListRequests) {
		const current = sources.get(id);
		if (!sameHostedSource(request, current) || request.sites !== current.sites) gSiteListRequests.delete(id);
	}
}

async function fetchHostedList(source, time) {
	const response = await fetch(source.url.replace(/\$S/, source.set).replace(/\$T/, time));
	if (response.status !== 200) throw Error("HTTP " + response.status);
	return cleanSites(await response.text());
}

// Resolve source changes before saving. A failed download leaves the original
// source and corresponding list active, and the same draft can be retried.
function prepareHostedLists(options, authorize, refreshIds = []) {
	const previous = hostedSources(gWebsite.repo.config().legacy?.options ?? {});
	const changed = [...hostedSources(options)].filter(([id, source]) => refreshIds.includes(id) || !sameHostedSource(previous.get(id), source));
	if (!changed.length) return null;
	authorize(changed.map(([, source]) => source.set));
	const time = Date.now(), patch = {};
	for (const [id] of changed) gSiteListRequests.delete("legacy-rule-" + id.toLowerCase());
	return Promise.all(changed.map(async ([, source]) => {
		try {
			const { set } = source, sites = await fetchHostedList(source, time);
			const regexps = getRegExpSites(sites, options.matchSubdomains);
			Object.assign(patch, {
				[`sites${set}`]: sites, [`blockRE${set}`]: regexps.block, [`allowRE${set}`]: regexps.allow,
				[`referRE${set}`]: regexps.refer, [`keywordRE${set}`]: regexps.keyword
			});
		} catch (error) {
			throw Error(`Cannot load hosted list for Block Set ${source.set}: ${error.message}. Options were not saved. Retry saving when the list is reachable.`);
		}
	})).then(() => patch);
}

function installedRules(api) {
	return api.repo.effectiveConfig().rules;
}

function numberedRuleId(api, set) {
	if (!Number.isInteger(set) || set < 1) return undefined;
	return installedRules(api).find(rule => rule.legacySet === set)?.id;
}

// Startup refresh never borrows an editor's authorization or replaces a
// source or native rule which has since changed.
function loadSiteLists() {
	const api = gWebsite, time = Date.now();
	for (const [id, source] of hostedSources(api.options(), installedRules(api))) {
		gSiteListRequests.set(id, source);
		fetchHostedList(source, time).then(sites => {
			gSiteListUpdates = gSiteListUpdates.then(async () => {
				if (gSiteListRequests.get(id) !== source) return;
				const options = api.options(), current = hostedSources(options, installedRules(api)).get(id);
				if (!sameHostedSource(source, current) || source.sites !== current.sites || sites === current.sites) return;
				const rule = installedRules(api).find(rule => rule.id === id && rule.classicPolicy);
				if (!rule) return;
				if (rule.classicPolicy.managed) {
					await api.refreshManagedHosted(id, current, sites);
					return;
				}
				const n = current.set, regexps = getRegExpSites(sites, options.matchSubdomains);
				await api.classicSave(null, api.repo.revision(), {
					...options, [`sites${n}`]: sites, [`blockRE${n}`]: regexps.block, [`allowRE${n}`]: regexps.allow,
					[`referRE${n}`]: regexps.refer, [`keywordRE${n}`]: regexps.keyword
				});
			}).catch(error => warn("Hosted list unchanged: " + error.message));
			return gSiteListUpdates;
		}).catch(error => warn(`Cannot load hosted list for Block Set ${source.set}: ${error.message}`)).finally(() => {
			if (gSiteListRequests.get(id) === source) gSiteListRequests.delete(id);
		});
	}
}

async function openExtensionPage(url) {
	const fullURL = browser.runtime.getURL(url);
	const [tab] = await browser.tabs.query({ url: fullURL }).catch(() => []);
	if (!tab) return browser.tabs.create({ url: fullURL });
	await browser.tabs.update(tab.id, { active: true });
	if (browser.windows) await browser.windows.update(tab.windowId, { focused: true });
}

const toolPages = { options: "website/settings.html", lockdown: "lockdown.html", override: "override.html", stats: "stats.html" };

async function handleMenuClick(info) {
	const id = info.menuItemId;
	if (Object.hasOwn(toolPages, id)) return openExtensionPage(toolPages[id]);
	if (typeof id !== "string" || !/^website-(host|page):/.test(id)) return;
	const url = new URL(info.pageUrl);
	if (!/^https?:$/.test(url.protocol)) return;
	const api = await websiteService();
	const target = id.slice(id.indexOf(":") + 1);
	return api.addTargets(null, target, url.hostname + (id.startsWith("website-page:") ? url.pathname : ""));
}

async function changeActiveAllowance(action) {
	const api = await websiteService();
	const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
	if (!tab) return false;
	return api.live.allowance(tab.id, action);
}

async function handleCommand(command) {
	switch (command) {
		case "lb-options": return openExtensionPage(toolPages.options);
		case "lb-statistics": return openExtensionPage(toolPages.stats);
		case "lb-lockdown": return openExtensionPage(toolPages.lockdown);
		case "lb-override": return openExtensionPage(toolPages.override);
		case "lb-add-sites": return openExtensionPage("add-sites.html");
		case "lb-cancel-override": return (await websiteService()).live.override(null);
		case "lb-reset-rollover": return changeActiveAllowance("reset-rollover");
		case "lb-discard-time": return changeActiveAllowance("discard-time");
	}
}

function pageOf(sender) {
	if (sender?.id !== browser.runtime.id || sender.frameId > 0 || !sender.url?.startsWith(EXTENSION_URL)) return null;
	return sender.url.slice(EXTENSION_URL.length).split(/[?#]/)[0];
}

const popupPage = page => /^(?:[^/]+\/)?popup\.html$/.test(page ?? "");

function overrideChallenge(options, actor, revision) {
	const now = Date.now();
	for (const [id, session] of overrideAccess) if (session.expires <= now) overrideAccess.delete(id);
	overrideAccess.delete(actor);
	let expected, type;
	const mode = +options.ora;
	if (mode === 1 && options.password) {
		expected = options.password; type = "password";
	} else if (mode === 9 && options.orp) {
		expected = options.orp; type = "password";
	} else if (mode === 8 && options.orcode) {
		expected = options.orcode; type = "code";
	} else if (mode >= 2 && mode <= 4) {
		expected = createAccessCode(32 * 2 ** (mode - 2)); type = "code";
	}
	if (!type) return null;
	overrideAccess.set(actor, { expected, revision, expires: now + 15 * 60 * 1000, authorized: false });
	return type === "code" ? { type, code: expected, asImage: options.accessCodeImage } :
		{ type, hidden: mode === 9 || options.hpp, preventPaste: options.prevPastePassword };
}

function accessRequired(options) {
	const mode = +options.ora;
	return (mode === 1 && !!options.password) || (mode === 9 && !!options.orp) ||
		(mode === 8 && !!options.orcode) || mode >= 2 && mode <= 4;
}

function validOverrideAccess(api, actor) {
	const session = overrideAccess.get(actor);
	return session?.revision === api.repo.revision() && session.expires > Date.now() ? session : null;
}

async function toolOptions(api, page, actor) {
	if (popupPage(page)) return { theme: api.options().theme };
	if (page === "lockdown.html") {
		const options = api.options();
		const stored = (await browser.storage.local.get(LOCKDOWN_PREFERENCES))[LOCKDOWN_PREFERENCES];
		const selected = new Set(stored?.ids ?? Array.from({ length: +options.numSets }, (_, i) => i + 1)
			.filter(set => options[`lockdown${set}`]).map(set => numberedRuleId(api, set)));
		return { theme: options.theme, hours: stored?.hours ?? options.lockdownHours, mins: stored?.mins ?? options.lockdownMins,
			rules: installedRules(api).map(rule => ({ id: rule.id, name: rule.name, selected: selected.has(rule.id) })) };
	}
	if (page === "override.html" && actor != null) {
		await api.live.flush();
		const options = api.options();
		const { theme, clockTimeFormat, clockOffset, orc, orm, orln, orlp, orlc } = options;
		return { theme, clockTimeFormat, clockOffset, orc, orm, orln, orlp, orlc,
			names: installedRules(api).filter(rule => rule.enabled && rule.allowOverride).map(rule => rule.name),
			challenge: overrideChallenge(options, actor, api.repo.revision()) };
	}
	throw Error("Open the appropriate extension tool to perform this operation.");
}

function authorizeLockdownCancellation(api, actor, rules) {
	const diff = [];
	for (const rule of rules) {
		diff.push({ entity: "rules", id: rule.id, surfaces: [rule.shared || rule.members.length > 1 ? "groups" : "sites"] });
		if (rule.legacySet) diff.push({ entity: "legacy", id: String(rule.legacySet), surfaces: ["sites", "groups"] });
	}
	api.repo.authorize(actor, diff);
}

async function lockdown(api, message, page, actor) {
	const options = api.options();
	const legacyId = numberedRuleId(api, message.set);
	if (actor == null) throw Error("Open the lockdown tool in a tab.");
	// The advanced form cancels its current stable set identity. The queued
	// mutation rechecks its revision and the native protection policy.
	if (page === "options.html" && !message.endTime && !message.until) {
		const id = message.id ?? legacyId;
		return api.live.lockdown([id], null, () => {
			if (message.base !== undefined && message.base !== api.repo.revision()) throw Error("Settings changed. Reopen advanced options.");
			const rule = installedRules(api).find(r => r.id === id && r.legacySet);
			if (!rule) throw Error("The block set is no longer installed.");
			authorizeLockdownCancellation(api, actor, [rule]);
		});
	}
	if (page !== "lockdown.html") throw Error("Open the lockdown tool to activate lockdown.");
	const ids = [...new Set(message.ids ?? [legacyId])];
	const until = message.until ?? (message.endTime ? (message.endTime - (+options.clockOffset || 0) * 60) * 1000 : null);
	const result = await api.live.lockdown(ids, until, at => {
		if (until !== null && (!Number.isFinite(until) || until <= at)) throw Error("Enter a positive lockdown duration.");
		const rules = installedRules(api).filter(rule => ids.includes(rule.id));
		if (!ids.length || rules.length !== ids.length) throw Error("Choose installed block sets.");
		if (until === null) authorizeLockdownCancellation(api, actor, rules);
	});
	if (until !== null && message.hours !== undefined && message.mins !== undefined) {
		await browser.storage.local.set({ [LOCKDOWN_PREFERENCES]: { hours: String(message.hours), mins: String(message.mins), ids } })
			.catch(error => warn("Cannot save lockdown preferences: " + error));
	}
	return result;
}

async function override(api, message, page, actor) {
	if (!message.endTime && message.minutes === undefined) return api.live.override(null);
	if (page !== "override.html" || actor == null) throw Error("Open the override tool to activate override.");
	const options = api.options(), revision = api.repo.revision();
	const session = validOverrideAccess(api, actor);
	const minutes = +(options.orm || message.minutes);
	const until = Number.isFinite(minutes) && minutes > 0 ? Date.now() + minutes * 60000 :
		message.minutes === undefined && message.endTime ? (message.endTime - (+options.clockOffset || 0) * 60) * 1000 : NaN;
	const accepted = await api.live.override(until, at => {
		if (revision !== api.repo.revision() || accessRequired(api.options()) &&
				(validOverrideAccess(api, actor) !== session || !session?.authorized)) throw Error("Confirm access to override again.");
		if (!Number.isFinite(until) || until <= at) throw Error("Enter a positive override duration.");
		overrideAccess.delete(actor);
	});
	if (accepted === false) throw Error("The override limit has been reached.");
	const { orln, orlc } = api.options();
	return { until, remaining: orln ? Math.max(0, orln - orlc) : null };
}

async function restartTimeData(api, message) {
	const available = new Set(installedRules(api).map(rule => rule.id));
	for (const row of api.repo.retiredStatistics()) available.add(row.id);
	const ids = message.id !== undefined ? [message.id] : message.set === 0 ? [...available] : [numberedRuleId(api, message.set)];
	if (ids.some(id => !available.has(id))) throw Error("No statistics for this restriction.");
	return api.live.restartStatistics(ids);
}

// A content script can ask about a specific actual custom redirect, but
// neither its query string nor any message-supplied URL is a block proof.
// The live adapter verifies the exact sender tab and destination.
function customBlockMessage(message, sender) {
	const url = sender?.url, id = sender?.tab?.id;
	if (sender?.id !== browser.runtime.id || sender.frameId !== 0 || id == null ||
			!/^https?:\/\/[^/]+\/[^#]*lb-custom/i.test(url ?? "")) return;
	return websiteService().then(async api => {
		if (message.type === "custom-block-retry") return api.live.retryCustomBlock(id, url, sender.documentId);
		const info = await api.live.customBlockInfo(id, url, sender.documentId);
		if (!info) return null;
		const { blockedURL, blockedSet, blockedSetName, disableLink, keywordMatch, customMsg, unblockTime, reloadSecs } = info;
		return { blockedURL, blockedSet, blockedSetName, disableLink, keywordMatch, customMsg, unblockTime, reloadSecs };
	});
}

function handleMessage(message, sender) {
	if (message.type === "custom-block-info" || message.type === "custom-block-retry") return customBlockMessage(message, sender);
	const page = pageOf(sender), actor = sender?.tab?.id;
	if (!page) return;
	switch (message.type) {
		case "website-settings": return websiteService().then(api => api.request(message, sender));
		case "website-targets":
			if (page === "add-sites.html") return websiteService().then(api => api.targets(actor));
			break;
		case "add-sites":
			if (page === "add-sites.html") return websiteService().then(api => api.addTargets(actor, message.set, message.sites, message.base));
			break;
		case "tool-options": return websiteService().then(api => toolOptions(api, page, actor));
		case "lockdown":
			if (page === "lockdown.html" || page === "options.html") return websiteService().then(api => lockdown(api, message, page, actor));
			break;
		case "override-authorize":
			if (page === "override.html" && actor != null) return websiteService().then(api => {
				const session = validOverrideAccess(api, actor);
				return !!session && (session.authorized = typeof message.value === "string" && message.value === session.expected);
			});
			break;
		case "override":
			if (page === "override.html" || popupPage(page) && !message.endTime && message.minutes === undefined) return websiteService().then(api => override(api, message, page, actor));
			break;
		case "reset-rollover":
		case "discard-time":
			if (popupPage(page)) return changeActiveAllowance(message.type);
			break;
		case "restart":
			if (page === "stats.html") return websiteService().then(api => restartTimeData(api, message));
			break;
		case "recover-gate":
			if (/^(?:[^/]+\/)?(?:blocked|delayed|password)\.html$/.test(page)) return websiteService().then(async api => {
				await api.live.flush();
				return true;
			});
			break;
		case "options":
			if (page === "options.html") return Promise.reject(Error("Reopen settings to save with the current version."));
			break;
		case "close":
			if (["add-sites.html", "lockdown.html", "override.html", "options.html"].includes(page) && actor != null) return browser.tabs.remove(actor);
			break;
	}
}

browser.action.setPopup({ popup: browser.i18n.getMessage("localePath") + "popup.html" });
browser.menus?.onClicked.addListener(info => handleMenuClick(info).catch(error => warn(error.message)));
browser.commands?.onCommand.addListener(command => handleCommand(command).catch(error => warn(error.message)));
browser.runtime.onMessage.addListener(handleMessage);
