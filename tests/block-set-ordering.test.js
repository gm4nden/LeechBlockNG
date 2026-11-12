const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { test } = require("node:test");
const { webcrypto } = require("node:crypto");

function background(options, count) {
	const stored = structuredClone(options);
	const listener = { addListener() {} };
	const storage = {
		set(patch) {
			return Promise.resolve().then(() => Object.assign(stored, structuredClone(patch)));
		},
		remove(keys) {
			return Promise.resolve().then(() => {
				for (const key of keys) delete stored[key];
			});
		}
	};
	const context = {
		console, crypto: webcrypto,
		window: { setInterval() {} },
		browser: {
			runtime: {
				getURL: path => `moz-extension://test/${path}`,
				getPlatformInfo: () => Promise.resolve({ os: "win" }),
				onMessage: listener
			},
			i18n: { getMessage: () => "" },
			action: { setPopup() {} },
			storage: { local: storage, onChanged: listener },
			tabs: { onCreated: listener, onUpdated: listener, onActivated: listener, onRemoved: listener },
			webNavigation: { onBeforeNavigate: listener },
			alarms: { create() {}, onAlarm: listener }
		}
	};
	runInNewContext(
		readFileSync(join(__dirname, "..", "common.js"), "utf8") + "\n"
		+ readFileSync(join(__dirname, "..", "background.js"), "utf8"), context
	);
	Object.assign(context, {
		gGotOptions: true,
		gOptions: structuredClone(options),
		gNumSets: count,
		gSavedTimeData: [undefined, ...Array.from({ length: count }, (_, index) => options[`timedata${index + 1}`].toString())]
	});
	return { context, stored };
}

function usage(total, current) {
	return [100, total, 200, current, 0, 0, 0, 0, 0];
}

test("a copied set starts fresh while moved originals retain their saved counters", async () => {
	const first = usage(101, 11);
	const second = usage(202, 22);
	const { context, stored } = background({
		numSets: "3", clockOffset: "0",
		timedata1: first, timedata2: second, timedata3: usage(999, 99)
	}, 3);
	await context.reorderTimeData([undefined, 0, 2, 1]);
	assert.equal(stored.timedata1[1], 0);
	assert.equal(stored.timedata1[3], 0);
	assert.equal(stored.timedata1[4], 0);
	assert.ok(stored.timedata1[0] > 100);
	assert.deepEqual(stored.timedata2, second);
	assert.deepEqual(stored.timedata3, first);
	context.gOptions.timedata3[1]++;
	assert.equal(stored.timedata3[1], 101);
});

test("moving a retained set ahead of removed sets preserves all its usage data", async () => {
	const retained = usage(404, 44);
	const { context, stored } = background({
		numSets: "2", clockOffset: "0",
		timedata1: usage(101, 11), timedata2: usage(202, 22),
		timedata3: usage(303, 33), timedata4: retained
	}, 2);
	await context.reorderTimeData([undefined, 4, 2]);
	assert.deepEqual(stored.timedata1, retained);
	assert.deepEqual(stored.timedata2, usage(202, 22));
	context.gOptions.timedata1[1]++;
	assert.equal(context.gOptions.timedata4[1], 404);
});

test("deleting a middle set preserves surviving counters without resurrecting retired settings", async () => {
	const retiredId = webcrypto.randomUUID();
	const { context, stored } = background({
		numSets: "3", clockOffset: "0",
		timedata1: usage(101, 11), timedata2: usage(202, 22),
		timedata3: usage(303, 33), timedata4: usage(404, 44),
		sites4: "old.example", timerId4: retiredId, blockRE4: "old\\\\.example"
	}, 3);
	await context.reorderTimeData([undefined, 1, 3, 4, 0]);
	assert.deepEqual([1, 2, 3].map(set => stored[`timedata${set}`][1]), [101, 303, 404]);
	for (const key of ["timedata4", "sites4", "timerId4", "blockRE4"]) {
		assert.equal(key in stored, false);
	}
	context.gOptions.numSets = "4";
	context.cleanOptions(context.gOptions);
	context.cleanTimeData(context.gOptions);
	assert.equal(context.gOptions.sites4, "");
	assert.notEqual(context.gOptions.timerId4, retiredId);
	assert.equal(context.gOptions.timedata4[1], 0);
});
