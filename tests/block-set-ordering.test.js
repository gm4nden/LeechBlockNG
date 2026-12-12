const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { createContext, runInContext, constants } = require("node:vm");
const { webcrypto } = require("node:crypto");

const now = Date.UTC(2026, 11, 10, 14, 10);
const start = Math.floor(now / 3600000) * 3600;
const timerId = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ruleId = n => `legacy-rule-${timerId(n)}`;
const set = (n, site = `site${n}.example`) => ({
	timerId: timerId(n), sites: site, setName: `Set ${n}`, limitMins: "10", limitPeriod: "3600",
	activeBlock: true, days: Array(7).fill(true), countFocus: false, closeTab: true
});
const usage = (n, spent = n * 60) => [start - 86400, n * 100, start, spent, 0, 0, 0, 0, 0];
function options(sets, withUsage = false) {
	const data = { numSets: String(sets.length) };
	for (let i = 0; i < sets.length; i++) {
		for (const [key, value] of Object.entries(sets[i])) data[key + (i + 1)] = value;
		if (withUsage) data[`timedata${i + 1}`] = usage(i + 1);
	}
	return data;
}

async function installed(sets) {
	const { migrateLegacy } = await import("../website/migration.mjs");
	const { classicDraft } = await import("../website/service.mjs");
	const { compileInstalledRules, installedUsageSeeds } = await import("../prototype/installed-rules.mjs");
	const { createEngine } = await import("../prototype/simulation.mjs");
	const raw = options(sets, true);
	let { config } = migrateLegacy(raw, { source: "profile", now });
	let effective = compileInstalledRules(config);
	let engine = createEngine(effective, { start: now, seeds: installedUsageSeeds(effective, raw, now) });
	function compile(data, n) {
		const regexps = globalThis.LeechBlockLegacy.getRegExpSites(data[`sites${n}`], data.matchSubdomains);
		for (const name of ["block", "allow", "refer", "keyword"]) data[`${name}RE${n}`] = regexps[name];
	}
	return {
		edit(next) {
			const { draft, losses } = classicDraft(config, config.legacy.options, options(next), compile, now);
			assert.deepEqual(losses, []);
			config = draft;
			effective = compileInstalledRules(config);
			engine = engine.reconfigure(effective);
		},
		checkpoint: () => engine.checkpoint(),
		balance(n) {
			const rule = effective.rules.find(r => r.id === ruleId(n));
			return engine.snapshot()[rule.members[0]].budgets.find(b => b.id === rule.id).balance;
		},
		// Restart from what the service persists: neither the old numbered
		// storage rows nor a second evaluator participates anymore.
		restart() {
			engine = createEngine(effective, { start: now, checkpoint: engine.checkpoint() });
		}
	};
}

test("a copied set starts fresh while moved originals retain their saved counters", async () => {
	const first = set(1), second = set(2);
	const profile = await installed([first, second]);
	profile.edit([{ ...first, timerId: timerId(3) }, second, first]);
	profile.restart();
	const stats = profile.checkpoint().statistics;
	assert.deepEqual(stats[ruleId(3)], { start: now, total: 0 });
	assert.equal(profile.balance(3), 10);
	assert.equal(stats[ruleId(2)].total, 200000);
	assert.equal(profile.balance(2), 8);
	assert.equal(stats[ruleId(1)].total, 100000);
	assert.equal(profile.balance(1), 9);
});

test("moving a retained set ahead of removed sets preserves all its usage data", async () => {
	const sets = [1, 2, 3, 4].map(n => set(n));
	const profile = await installed(sets);
	profile.edit([sets[3], sets[1]]);
	profile.restart();
	const stats = profile.checkpoint().statistics;
	assert.equal(stats[ruleId(4)].total, 400000);
	assert.equal(profile.balance(4), 6);
	assert.equal(stats[ruleId(2)].total, 200000);
	assert.equal(profile.balance(2), 8);
	assert.equal(stats[ruleId(1)], undefined);
	assert.equal(stats[ruleId(3)], undefined);
});

test("deleting a middle set cannot attach its history to a later replacement", async () => {
	const sets = [1, 2, 3, 4].map(n => set(n));
	const profile = await installed(sets);
	profile.edit([sets[0], sets[2], sets[3]]);
	profile.restart();
	profile.edit([sets[0], sets[2], sets[3], { ...sets[1], timerId: timerId(5) }]);
	profile.restart();
	const stats = profile.checkpoint().statistics;
	assert.deepEqual([1, 3, 4].map(n => stats[ruleId(n)].total), [100000, 300000, 400000]);
	assert.equal(stats[ruleId(2)], undefined);
	assert.deepEqual(stats[ruleId(5)], { start: now, total: 0 });
	assert.equal(profile.balance(5), 10);
});

function signal() {
	const handlers = new Set();
	return {
		addListener: fn => handlers.add(fn), removeListener: fn => handlers.delete(fn),
		emit: (...args) => [...handlers].map(fn => fn(...args))
	};
}

async function launchTools(t, saved) {
	const root = "moz-extension://classic-tools/";
	const area = records => ({
		async get(keys) {
			const selected = typeof keys === "string" ? [keys] : keys;
			return selected == null ? structuredClone(records) :
				Object.fromEntries(selected.filter(key => Object.hasOwn(records, key)).map(key => [key, structuredClone(records[key])]));
		},
		async set(patch) { Object.assign(records, structuredClone(patch)); },
		async remove(keys) { for (const key of keys) delete records[key]; }
	});
	const browser = {
		runtime: {
			id: "classic-tools", onMessage: signal(), getPlatformInfo: async () => ({ os: "win" }),
			getURL: path => path === "website/service.mjs" ? pathToFileURL(join(__dirname, "..", path)).href : root + path
		},
		storage: { local: area(saved), sync: area({}), managed: area({}) },
		i18n: { getMessage: () => "" },
		action: { setPopup() {}, setIcon() {}, setTitle() {}, setBadgeText() {}, setBadgeBackgroundColor() {} },
		tabs: {
			onCreated: signal(), onUpdated: signal(), onRemoved: signal(), onActivated: signal(),
			onDetached: signal(), onAttached: signal(), onReplaced: signal(),
			async query() { return []; }
		},
		windows: { onFocusChanged: signal(), getLastFocused: async () => ({ id: 1, focused: true }) },
		webNavigation: { onBeforeNavigate: signal(), onCommitted: signal(), onHistoryStateUpdated: signal(), onReferenceFragmentUpdated: signal() },
		commands: { onCommand: signal() }
	};
	const context = createContext({ browser, Date, crypto: webcrypto, URL, console, window: {} });
	const scripts = ["common.js", "background.js", "website/background-entry.js"].map(path => readFileSync(join(__dirname, "..", path), "utf8")).join("\n");
	runInContext(scripts, context, { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
	const api = await context.websiteService();
	t.after(() => api.live.stop());
	const send = (message, url = root + "override.html", sender = {}) => Promise.resolve(browser.runtime.onMessage.emit(message, {
		id: browser.runtime.id, url, frameId: 0, tab: { id: 1, url }, ...sender
	}).find(value => value !== undefined));
	return { api, send, command: name => Promise.all(browser.commands.onCommand.emit(name)) };
}

test("override requires the saved credential and cannot renew a spent quota after cancellation and restart", async t => {
	t.mock.method(Date, "now", () => now);
	t.mock.method(performance, "now", () => 0);
	const password = "my override password";
	const saved = {
		...options([{ ...set(1), allowOverride: true }], true),
		ora: "9", orp: password, orm: "5", orln: "1", orlp: "3600"
	};
	const profile = await launchTools(t, saved);
	const view = await profile.send({ type: "tool-options" });
	assert.equal(view.challenge.type, "password");
	assert.equal(Object.hasOwn(view, "orp"), false);
	assert.equal(Object.values(view.challenge).includes(password), false);
	await assert.rejects(profile.send({ type: "override", minutes: 5 }), /confirm access/i);
	assert.equal(await profile.send({ type: "override-authorize", value: "wrong" }), false);
	assert.equal(await profile.send({ type: "override-authorize", value: password }, "https://site1.example/"), undefined);
	assert.equal(await profile.send({ type: "override-authorize", value: password }), true);
	const activated = await profile.send({ type: "override", minutes: 30 });
	assert.equal(activated.until, now + 5 * 60000, "the saved duration governs the command");
	assert.equal(activated.remaining, 0);
	assert.equal(profile.api.live.checkpoint().overrideUsage.until, activated.until);
	await profile.command("lb-cancel-override");
	assert.equal(profile.api.live.checkpoint().overrideUsage.until, null);
	assert.equal(profile.api.live.checkpoint().overrideUsage.count, 1);
	await profile.api.live.stop();

	const reopened = await launchTools(t, saved);
	const current = await reopened.send({ type: "tool-options" });
	assert.equal(current.orlc, 1);
	assert.equal(await reopened.send({ type: "override-authorize", value: password }), true);
	await assert.rejects(reopened.send({ type: "override", minutes: 5 }), /limit|quota/i);
	assert.equal(reopened.api.live.checkpoint().overrideUsage.until, null);
});

function mockCustomPage(profile, page) {
	const ids = ["lbBlockedURL", "lbBlockedURLLink", "lbBlockedSet", "lbKeywordMatched", "lbKeywordMatch",
		"lbCustomMsgDiv", "lbCustomMsg", "lbUnblockTime", "lbPasswordInput", "lbPasswordSubmit"];
	const elements = Object.fromEntries(ids.map(id => [id, {
		innerText: id === "lbBlockedSet" ? "Block set" : "",
		style: {}, attributes: {},
		setAttribute(name, value) { this.attributes[name] = value; },
		removeAttribute(name) { delete this.attributes[name]; }
	}]));
	elements.lbBlockedURLLink.attributes.href = "original placeholder";
	const document = { location: new URL(page), title: "Blocked", getElementById: id => elements[id] };
	const timers = [];
	const context = createContext({
		document, console, browser: { runtime: {
			onMessage: signal(), sendMessage: message => profile.send(message, page, { documentId: "custom-page" })
		} },
		window: {
			setTimeout: (fn, ms) => timers.push({ fn, ms }),
			clearTimeout(id) { if (id) timers.splice(id - 1, 1); }
		}
	});
	return {
		document, elements, timers,
		async load() { await runInContext(readFileSync(join(__dirname, "..", "blocked.js"), "utf8"), context); }
	};
}

test("custom block page renders real redirect information and requests native retry without admission", async t => {
	const page = "https://notice.example/lb-custom.html?untrusted=3";
	const profile = await launchTools(t, options([set(1)]));
	const blockedURL = "https://site1.example/" + "a".repeat(70);
	const info = { blockedURL, blockedSet: 1, blockedSetName: "Study", disableLink: true,
		keywordMatch: "video", customMsg: "Back to work", unblockTime: "4:00 PM", reloadSecs: 15,
		password: "private", timedata: [1, 2], classicPolicy: { private: true } };
	const retry = t.mock.fn(async () => true);
	Object.assign(profile.api.live, { customBlockInfo: async () => info, retryCustomBlock: retry });
	const returned = await profile.send({ type: "custom-block-info" }, page);
	assert.deepEqual(Object.keys(returned).sort(), ["blockedURL", "blockedSet", "blockedSetName", "disableLink",
		"keywordMatch", "customMsg", "unblockTime", "reloadSecs"].sort());
	const view = mockCustomPage(profile, page);
	await view.load();
	assert.equal(view.elements.lbBlockedURL.innerText, blockedURL.slice(0, 57) + "...");
	assert.equal(view.elements.lbBlockedURLLink.attributes.href, undefined);
	assert.equal(view.elements.lbBlockedSet.innerText, "Study");
	assert.equal(view.document.title, "Blocked (Study)");
	assert.equal(view.elements.lbKeywordMatch.innerText, "video");
	assert.equal(view.elements.lbKeywordMatched.style.display, "");
	assert.equal(view.elements.lbCustomMsg.innerText, "Back to work");
	assert.equal(view.elements.lbUnblockTime.innerText, "4:00 PM");
	assert.equal(view.elements.lbPasswordSubmit.onclick, undefined);
	assert.equal(view.timers[0].ms, 15000);
	await view.timers[0].fn();
	assert.equal(retry.mock.callCount(), 1);
	assert.deepEqual(Array.from(retry.mock.calls[0].arguments), [1, page, "custom-page"]);

	Object.assign(info, { blockedSetName: "", disableLink: false, keywordMatch: "", customMsg: "" });
	const unnamed = mockCustomPage(profile, page);
	await unnamed.load();
	assert.equal(unnamed.elements.lbBlockedSet.innerText, "Block set 1");
	assert.equal(unnamed.elements.lbBlockedURLLink.attributes.href, blockedURL);
	assert.equal(unnamed.elements.lbKeywordMatched.style.display, "none");
	assert.equal(unnamed.elements.lbCustomMsgDiv.style.display, "none");
});

test("directly opened or untrusted custom-page requests receive no block details and cannot retry", async t => {
	const page = "https://notice.example/lb-custom.html?1&https://site1.example/";
	const profile = await launchTools(t, options([{ ...set(1), blockURL: page, passwordSetSpec: "private" }]));
	const view = mockCustomPage(profile, page);
	await view.load();
	assert.equal(view.elements.lbBlockedURL.innerText, "");
	assert.equal(view.elements.lbBlockedSet.innerText, "Block set");
	assert.equal(view.document.title, "Blocked");
	assert.equal(view.timers.length, 0);
	assert.ok(!(await profile.send({ type: "custom-block-retry", blockedURL: "https://site1.example/" }, page)));
	assert.equal(await profile.send({ type: "custom-block-info" }, page, { frameId: 1 }), undefined);
	assert.equal(await profile.send({ type: "custom-block-info" }, page, { id: "other" }), undefined);
	assert.equal(await profile.send({ type: "custom-block-info", url: page }, "https://site1.example/"), undefined);
});

test("advanced exports omit managed overlays but retain current user draft edits", async () => {
	const elements = {};
	const context = createContext({
		elements, browser: { runtime: { getPlatformInfo: async () => ({ os: "win" }) } },
		document: { getElementById: id => elements[id], addEventListener() {} },
		window: { addEventListener() {} }, $: () => ({ html: () => "", dialog() {} }), console
	});
	runInContext(["common.js", "options.js"].map(path => readFileSync(join(__dirname, "..", path), "utf8")).join("\n"), context);
	runInContext(`
		gNumSets = 3;
		for (let set = 1; set <= gNumSets; set++) for (const {type,id,def} of Object.values(PER_SET_OPTIONS)) {
			if (type === "array") def.forEach((checked,i) => elements[id+i+set] = {checked});
			else elements[id+set] = {value:def, checked:!!def, selectedIndex:0};
		}
		for (const {id,def} of Object.values(GENERAL_OPTIONS)) if (id) elements[id] = {value:def, checked:!!def};
		elements.numSets.value = "3";
		elements.sites1.value = "draft.example";
		elements.setName1.value = "My unsaved draft";
		elements.sites2.value = "admin.example";
		elements.setName2.value = "Admin controlled";
		elements.timerId2.value = "admin-id";
		elements.passwordSetSpec2.value = "admin-password";
		elements.sites3.value = "policy-only.example";
		elements.theme.value = "dark";
		elements.overridePassword.value = "admin-override";
		elements.overrideCode.value = "admin-code";
		gAuthoredOptions = {
			numSets:"2", sites2:"authored.example", setName2:"My saved restriction", timerId2:"authored-id",
			passwordSetSpec2:"user password", orp:"user override", orcode:"user\\ncode"
		};
	`, context);
	const value = passwords => JSON.parse(runInContext(`JSON.stringify(compileExportOptions(${passwords}))`, context));
	const withoutPasswords = value(false);
	assert.equal(withoutPasswords.numSets, "2");
	assert.equal(withoutPasswords.sites1, "draft.example");
	assert.equal(withoutPasswords.setName1, "My unsaved draft");
	assert.equal(withoutPasswords.sites2, "authored.example");
	assert.equal(withoutPasswords.setName2, "My saved restriction");
	assert.equal(withoutPasswords.timerId2, "authored-id");
	assert.equal(withoutPasswords.theme, "dark");
	assert.equal(withoutPasswords.orcode, "user\\ncode");
	assert.equal(Object.hasOwn(withoutPasswords, "passwordSetSpec2"), false);
	assert.equal(Object.hasOwn(withoutPasswords, "orp"), false);
	assert.equal(Object.hasOwn(withoutPasswords, "sites3"), false);
	assert.equal(Object.hasOwn(withoutPasswords, "timerId3"), false);
	assert.doesNotMatch(JSON.stringify(withoutPasswords), /admin|policy-only/);
	const withPasswords = value(true);
	assert.equal(withPasswords.passwordSetSpec2, "user password");
	assert.equal(withPasswords.orp, "user override");
	assert.doesNotMatch(JSON.stringify(withPasswords), /admin|policy-only/);
});
