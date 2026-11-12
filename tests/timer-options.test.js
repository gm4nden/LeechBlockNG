const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { test } = require("node:test");
const { webcrypto } = require("node:crypto");

const { cleanOptions } = runInNewContext(
	readFileSync(join(__dirname, "..", "common.js"), "utf8") + "\n({ cleanOptions });",
	{ crypto: webcrypto }
);

test("legacy visibility preserves each block's badge eligibility independently", () => {
	for (const visible of [false, true]) {
		const options = { numSets: "2", timerVisible: visible, showTimer1: true, showTimer2: false };
		cleanOptions(options);
		assert.equal(options.timerVisible1, visible);
		assert.equal(options.timerVisible2, false);
		assert.equal(options.showTimer1, true);
		assert.equal(options.showTimer2, false);
		assert.equal("timerVisible" in options, false);
	}
});

test("all legacy corners retain size and their two-pixel edge inset", () => {
	for (const [corner, anchor, x, y] of [["0", "0", "2", "2"], ["1", "2", "-2", "2"], ["2", "8", "-2", "-2"], ["3", "6", "2", "-2"]]) {
		const options = { numSets: "1", timerLocation: corner, timerSize: "3" };
		cleanOptions(options);
		assert.equal(options.timerAnchor1, anchor);
		assert.equal(options.timerSize1, "3");
		assert.equal(options.timerOffsetX1, x);
		assert.equal(options.timerOffsetY1, y);
	}
});

test("new presentation and stable identities survive repeated cleaning", () => {
	const usage = [1, 2, 3, 4, 5, 6, 7, 8, 9];
	const options = {
		numSets: "2", timerVisible: false, timerSize: "0", timerLocation: "1",
		timerVisible1: true, timerSize1: "3", timerAnchor1: "4",
		timerOffsetX1: "-30", timerOffsetY1: "80", timedata1: usage,
		times1: "0900-1700", sites1: "example.com", timerMaxHours: "6", timerBadge: false
	};
	cleanOptions(options);
	const id = options.timerId1;
	const copy = JSON.stringify(options);
	cleanOptions(options);
	assert.equal(JSON.stringify(options), copy);
	assert.equal(options.timerId1, id);
	assert.notEqual(options.timerId1, options.timerId2);
	assert.equal(options.timerVisible1, true);
	assert.equal(options.timerSize1, "3");
	assert.equal(options.timerAnchor1, "4");
	assert.equal(options.timerOffsetX1, "-30");
	assert.equal(options.timerOffsetY1, "80");
	assert.equal(options.timedata1, usage);
	assert.equal(options.times1, "0900-1700");
	assert.equal(options.sites1, "example.com");
	assert.equal(options.timerMaxHours, "6");
	assert.equal(options.timerBadge, false);
});

test("malformed imported placement cannot produce invalid viewport geometry", () => {
	const options = { numSets: "2", timerId1: "duplicate", timerId2: "duplicate", timerAnchor1: "99", timerSize1: "NaN", timerOffsetX1: "Infinity", timerOffsetY1: "garbage" };
	cleanOptions(options);
	assert.match(options.timerAnchor1, /^[0-8]$/);
	assert.match(options.timerSize1, /^[0-3]$/);
	assert.ok(Number.isFinite(+options.timerOffsetX1));
	assert.ok(Number.isFinite(+options.timerOffsetY1));
	assert.ok(options.timerId1);
	assert.ok(options.timerId2);
	assert.notEqual(options.timerId1, options.timerId2);
});

test("new block overlays are opt-in without changing migrated choices", () => {
	const fresh = { numSets: "1" };
	cleanOptions(fresh);
	assert.equal(fresh.timerVisible1, false);
	assert.equal(fresh.timerSize1, "1");

	const options = { numSets: "2", showTimer1: true, showTimer2: false };
	cleanOptions(options);
	assert.equal(options.timerVisible1, true);
	assert.equal(options.timerVisible2, false);
	options.numSets = "3";
	cleanOptions(options);
	assert.equal(options.timerVisible1, true);
	assert.equal(options.timerVisible2, false);
	assert.equal(options.timerVisible3, false);
	assert.equal(options.timerSize3, "1");
});
