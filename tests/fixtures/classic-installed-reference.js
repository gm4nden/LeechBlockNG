/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const TIMEDATA_LEN = 9;
const MAX_SETS = 30;
const ALL_DAY_TIMES = "0000-2400";
const BLOCKED_PAGE = "blocked.html";
const DELAYED_PAGE = "delayed.html";
const PASSWORD_PAGE = "password.html";
const DEFAULT_BLOCK_URL = "blocked.html?$S&$U";
const DELAYED_BLOCK_URL = "delayed.html?$S&$U";
const PASSWORD_BLOCK_URL = "password.html?$S&$U";
const DEFAULT_ICON = { 16: "icons/leechblock16.png", 32: "icons/leechblock32.png" };
const OVERRIDE_ICON = { 16: "icons/leechblock16o.png", 32: "icons/leechblock32o.png" };

const PARSE_URL = /^((([\w-]+):\/*(\w+(?::\w+)?@)?([\w-\.]+)(?::(\d*))?)([^\?#]*))(\?[^#]*)?(#.*)?$/;

const ABSOLUTE_URL = /^[\w-]+:/;

const INTERNAL_BLOCK_URL = /^(\w+\/)?(blocked|delayed|password)\.html\?\$S&\$U$/;

const LEECHBLOCK_URL = "https://www.proginosko.com/leechblock/";

const U_WORD_CHAR = "[\\p{L}\\p{N}]";
const U_WORD_CHARS0 = `${U_WORD_CHAR}*`;
const U_WORD_CHARS1 = `${U_WORD_CHAR}+`;
const U_WORD_BEGIN = `(?<!${U_WORD_CHAR})(?=${U_WORD_CHAR})`;
const U_WORD_END = `(?<=${U_WORD_CHAR})(?!${U_WORD_CHAR})`;
const U_WORD_BOUND = `(?:${U_WORD_BEGIN}|${U_WORD_END})`;

// Frozen test-only excerpts from b455bc359c.
// Browser startup and observation are supplied by the differential harness.

// Get clean version of URL (remove source/reader prefix)
//
function getCleanURL(url) {
	if (url) {
		if (url.startsWith("view-source:")) {
			url = url.substring(12);
		}
		if (url.startsWith("about:reader?url=")) {
			url = decodeURIComponent(url.substring(17));
		}
	}
	return url;
}

function getParsedURL(url) {
	let results = PARSE_URL.exec(url);
	if (results) {
		let page = results[1];
		let origin = results[2];
		let protocol = results[3];
		let userinfo = results[4];
		let host = results[5];
		let port = results[6];
		let path = results[7];
		let query = results[8];
		let fragment = results[9];
		return {
			pageNoArgs: page,
			page: query ? (page + query) : page,
			origin: origin,
			protocol: protocol,
			host: host,
			pathNoArgs: path,
			path: query ? (path + query) : path,
			query: query,
			args: query ? query.substring(1).split(/[;&]/) : null,
			hash: fragment ? fragment.substring(1) : null
		};
	} else {
		warn("Cannot parse URL: " + url);
		return {
			pageNoArgs: null,
			page: null,
			origin: null,
			protocol: null,
			host: null,
			pathNoArgs: null,
			path: null,
			query: null,
			args: null,
			hash: null
		};
	}
}

// Clean list of sites
//
function cleanSites(sites, sortSites) {
	// Remove leading/trailing whitespace
	sites = sites.replace(/(^\s+)|(\s+$)/g, "");

	// Remove URL protocols and sort alphabetically
	sites = sites.split(/\s+/);
	sites.forEach((item, i, array) => { array[i] = item.replace(/^([+>]?)[a-z-]+:\/+/, "$1"); });
	sites = sortSites ? sites.sort().join(" ") : sites.join(" ");

	return sites;
}

// Create regular expressions for matching sites to block/allow
//

function getRegExpSites(sites, matchSubdomains) {
	if (!sites) {
		return {
			block: "",
			allow: "",
			refer: "",
			keyword: ""
		};
	}

	let blockFiles = false;
	let allowFiles = false;

	let patterns = sites.split(/\s+/);
	let blocks = [];
	let allows = [];
	let refers = [];
	let keywords = [];
	for (let pattern of patterns) {
		let firstChar = pattern.charAt(0);

		if (pattern == "FILE") {
			blockFiles = true;
		} else if (pattern == "+FILE") {
			allowFiles = true;
		} else if (firstChar == "~") {
			// Add a keyword
			keywords.push(keywordToRegExp(pattern.substr(1)));
		} else if (firstChar == ">") {
			// Add a regexp to block referred site
			refers.push(patternToRegExp(pattern.substr(1), matchSubdomains));
		} else if (firstChar == "+") {
			// Add a regexp to allow site(s) as exception(s)
			allows.push(patternToRegExp(pattern.substr(1), matchSubdomains));
		} else if (firstChar != "#") {
			// Add a regexp to block site(s)
			blocks.push(patternToRegExp(pattern, matchSubdomains));
		}
	}
	return {
		block: (blocks.length > 0)
				? "^" + (blockFiles ? "file:|" : "") + "(https?|file):\\/+([\\w:]+@)?(" + blocks.join("|") + ")"
				: (blockFiles ? "^file:" : ""),
		allow: (allows.length > 0)
				? "^" + (allowFiles ? "file:|" : "") + "(https?|file):\\/+([\\w:]+@)?(" + allows.join("|") + ")"
				: (allowFiles ? "^file:" : ""),
		refer: (refers.length > 0) ? "^(https?|file):\\/+([\\w:]+@)?(" + refers.join("|") + ")" : "",
		keyword: (keywords.length > 0)
				? U_WORD_BEGIN + "(" + keywords.join("|") + ")" + U_WORD_END
				: ""
	};
}

// Convert site pattern to regular expression
//
function patternToRegExp(pattern, matchSubdomains) {
	let special = /[\.\|\?\+\^\$\(\)\[\]\{\}\\]/g;
	let subdomains = matchSubdomains ? "([^/]*\\.)?" : "(www\\.)?"
	return subdomains + pattern
			.replace(special, "\\$&")			// fix special chars
			.replace(/[\u0080-\uFFFF]/g,
					encodeURIComponent)			// fix unicode chars
			.replace(/^www\\\./, "")			// remove existing www prefix
			.replace(/\*\\\+/g, ".+")			// convert plus-wildcards
			.replace(/\*{2,}/g, ".{STAR}")		// convert super-wildcards
			.replace(/\*/g, "[^\\/]{STAR}")		// convert wildcards
			.replace(/{STAR}/g, "*");			// convert stars
}

// Convert keyword to regular expression
//
function keywordToRegExp(keyword) {
	let special = /[\.\|\?\+\^\$\(\)\[\]\{\}\\]/g;
	return keyword
			.replace(special, "\\$&")			// fix special chars
			.replace(/_+/g, "\\s+")				// convert underscores
			.replace(/\*+/g, U_WORD_CHARS0);	// convert wildcards
}

function getMinPeriods(times) {
	let minPeriods = [];
	if (times) {
		let regexp = /^(\d\d)(\d\d)-(\d\d)(\d\d)$/;
		let periods = times.split(/[, ]+/);
		for (let period of periods) {
			let results = regexp.exec(period);
			if (results != null) {
				let minPeriod = {
					start: (parseInt(results[1], 10) * 60 + parseInt(results[2], 10)),
					end: (parseInt(results[3], 10) * 60 + parseInt(results[4], 10))
				};
				minPeriods.push(minPeriod);
			}
		}
	}
	return minPeriods;
}

// Clean time periods
//
function cleanTimePeriods(times) {
	// Convert to minute periods
	let minPeriods = getMinPeriods(times);
	if (minPeriods.length == 0) {
		return ""; // nothing to do
	}

	// Step 1: Fix any times > 2400
	for (let mp of minPeriods) {
		mp.start = Math.min(mp.start, 1440);
		mp.end = Math.min(mp.end, 1440);
	}

	// Step 2: Remove any periods without +ve duration
	for (let i = 0; i < minPeriods.length; i++) {
		if (minPeriods[i].start >= minPeriods[i].end) {
			minPeriods.splice(i--, 1);
		}
	}

	// Step 3: Sort periods in order of start time
	minPeriods.sort(function (a, b) { return (a.start - b.start); });

	// Step 4: Combine overlapping periods
	for (let i = 0; i < (minPeriods.length - 1); i++) {
		let mp1 = minPeriods[i];
		let mp2 = minPeriods[i + 1];
		if (mp2.start <= mp1.end) {
			// Merge first period into second period (and back up index)
			mp2.start = mp1.start;
			mp2.end = Math.max(mp1.end, mp2.end);
			minPeriods.splice(i--, 1);
		}
	}

	// Convert back to string list of time periods
	let cleanTimes = [];
	for (let mp of minPeriods) {
		let h1 = Math.floor(mp.start / 60);
		let m1 = (mp.start % 60);
		let h2 = Math.floor(mp.end / 60);
		let m2 = (mp.end % 60);
		let period =
				((h1 < 10) ? "0" : "") + h1 +
				((m1 < 10) ? "0" : "") + m1 +
				"-" +
				((h2 < 10) ? "0" : "") + h2 +
				((m2 < 10) ? "0" : "") + m2;
		cleanTimes.push(period);
	}
	return cleanTimes.join(",");
}

// Calculate start of time period from current time and limit period
//
function getTimePeriodStart(now, limitPeriod, limitOffset) {
	limitPeriod = limitPeriod ? +limitPeriod : 3600; // force value to number
	limitOffset = limitOffset ? +limitOffset : 0; // force value to number

	if (limitPeriod > 0) {
		let periodStart = now - (now % limitPeriod);

		// Adjust start time for timezone, DST, and Sunday as first day of week
		if (limitPeriod > 3600) {
			periodStart += limitOffset * 3600; // add user-specified offset (hours)
			let offsetMins = new Date(now * 1000).getTimezoneOffset();
			periodStart += offsetMins * 60; // add time difference
			if (limitPeriod > 86400) {
				periodStart -= 345600; // subtract four days (Thu back to Sun)
			}

			// Correct any boundary errors
			while (periodStart > now) {
				periodStart -= limitPeriod;
			}
			while (periodStart <= now - limitPeriod) {
				periodStart += limitPeriod;
			}
		}

		return periodStart;
	}

	return 0;
}

// Update rollover time (if new time limit period has been entered)
//
function updateRolloverTime(timedata, limitMins, limitPeriod, periodStart) {
	if (limitMins && limitPeriod) {
		if (timedata[7] < periodStart) {
			// Credit full rollover time and start new rollover period
			timedata[5] = (limitMins * 60);
			timedata[6] = (limitMins * 60);
			timedata[7] = periodStart + (+limitPeriod);
		} else if (timedata[7] == periodStart) {
			// Credit tracked rollover time and start new rollover period
			timedata[5] = timedata[6];
			timedata[6] = (limitMins * 60);
			timedata[7] = periodStart + (+limitPeriod);
		}
	} else {
		// No time limit set, so no rollover time to track
		timedata[5] = 0;
		timedata[6] = 0;
		timedata[7] = 0;
	}
}

function getLocalizedURL(url) {
	return (ABSOLUTE_URL.test(url))
			? url // no localization for absolute URL
			: browser.i18n.getMessage("localePath") + url;
}

function initTab(id) {
	if (gTabs[id]) {
		return false;
	} else {
		gTabs[id] = {
			allowedHost: null,
			allowedPath: null,
			allowedSet: 0,
			allowedEndTime: 0,
			referrer: "",
			url: "about:blank",
			incog: false,
			audible: false,
			focused: false,
			loaded: false,
			loadedTime: 0,
			timers: []
		};
		return true;
	}
}

// Create (precompile) regular expressions
//
function createRegExps() {
	// Create new RegExp objects
	for (let set = 1; set <= gNumSets; set++) {
		gRegExps[set] = {};

		let blockRE = gOptions[`regexpBlock${set}`] || gOptions[`blockRE${set}`];
		gRegExps[set].block = blockRE ? new RegExp(blockRE, "i") : null;

		let allowRE = gOptions[`regexpAllow${set}`] || gOptions[`allowRE${set}`];
		gRegExps[set].allow = allowRE ? new RegExp(allowRE, "i") : null;

		let referRE = gOptions[`referRE${set}`];
		gRegExps[set].refer = referRE ? new RegExp(referRE, "i") : null;

		let keywordRE = gOptions[`regexpKeyword${set}`] || gOptions[`keywordRE${set}`];
		gRegExps[set].keyword = keywordRE ? new RegExp(keywordRE, "iu") : null;
	}
}

// Test URL against block/allow regular expressions
//
function testURL(url, referrer, blockRE, allowRE, referRE, allowRefers) {
	let block = blockRE && blockRE.test(url);
	let allow = allowRE && allowRE.test(url);
	let refer = referRE && referRE.test(referrer);
	return allowRefers
		? block && !(allow || refer)	// refer as allow-condition
		: (block || refer) && !allow;	// refer as block-condition
}

function checkTab(id, isBeforeNav, isRepeat) {
	//log("checkTab: " + id + " " + isBeforeNav + " " + isRepeat);

	function isSameHost(host1, host2) {
		return (host1 == host2)
				|| (host1 == "www." + host2)
				|| (host2 == "www." + host1);
	}

	let url = gTabs[id].url;

	gTabs[id].blockable = BLOCKABLE_URL.test(url);
	gTabs[id].clockable = CLOCKABLE_URL.test(url);
	// An extension gate or another non-clockable page has no stale allowance.
	gTabs[id].secsLeft = Infinity;
	gTabs[id].secsLeftSet = 0;
	gTabs[id].timers = [];

	// Quick exit for the following cases:
	// - about:blank
	// - non-blockable URLs
	// - blocking pages
	// - LeechBlock website (documentation should be available by default)
	if (url == "about:blank"
			|| !gTabs[id].blockable
			|| url.startsWith(BLOCKED_PAGE_URL)
			|| url.startsWith(DELAYED_PAGE_URL)
			|| url.startsWith(PASSWORD_PAGE_URL)
			|| url.startsWith(EXTENSION_URL+"website/gate.html")
			|| (url.startsWith(LEECHBLOCK_URL) && gOptions["allowLBWebsite"])) {
		return false; // not blocked
	}

	// Get parsed URL for this page
	let parsedURL = getParsedURL(url);

	// Get current time in seconds
	let now = Math.floor(Date.now() / 1000) + (gClockOffset * 60);

	// Check for allowed host/path (or end of allowed time)
	let allowHost = !gTabs[id].allowedHost || isSameHost(gTabs[id].allowedHost, parsedURL.host);
	let allowPath = !gTabs[id].allowedPath || (gTabs[id].allowedPath == parsedURL.path);
	let allowedSet = gTabs[id].allowedSet;
	let allowedEndTime = gTabs[id].allowedEndTime;
	if (!allowHost || !allowPath || (allowedEndTime && now > allowedEndTime)) {
		// Allowing delayed site/page no longer applies
		gTabs[id].allowedHost = null;
		gTabs[id].allowedPath = null;
		gTabs[id].allowedSet = 0;
		gTabs[id].allowedEndTime = 0;
	}

	// Get referrer URL for this page
	let referrer = gTabs[id].referrer;

	// Get current time/date
	let timedate = new Date(now * 1000);

	// Get override end time
	let overrideEndTime = gOptions["oret"];

	for (let set = 1; set <= gNumSets; set++) {
		if (gLegacySets && !gLegacySets.has(set)) continue;
		// Do nothing if set is disabled
		if (gOptions[`disable${set}`]) continue;

		if (allowHost && allowPath && allowedSet == set) {
			// Allow delayed site/page
			let secsLeft = allowedEndTime - now;
			if (secsLeft > 0) {
				gTabs[id].secsLeft = secsLeft;
				gTabs[id].secsLeftSet = set;
				gTabs[id].timers.push({
					set: set,
					secsLeft: secsLeft,
					overlayEligible: true,
					badgeEligible: gOptions[`showTimer${set}`],
					timerId: gOptions[`timerId${set}`]
				});
			}
			continue;
		}

		// Check incognito mode
		let incogMode = gOptions[`incogMode${set}`];
		let incog = gTabs[id].incog;
		if ((incogMode == 1 && incog) || (incogMode == 2 && !incog)) continue;

		// Check active tab mode
		let activeTabMode = gOptions[`activeTabMode${set}`];
		let active = (id == gActiveTabId);
		if ((activeTabMode == 1 && !active) || (activeTabMode == 2 && active)) continue;

		// Check for wait time (if specified)
		let waitSecs = gOptions[`waitSecs${set}`];
		let loadedTime = gTabs[id].loadedTime;
		if (waitSecs && loadedTime) {
			let loadTime = Math.floor(loadedTime / 1000) + (gClockOffset * 60);
			if ((now - loadTime) < waitSecs) continue; // too soon to check for block!
		}

		// Get URL of page (possibly with hash part)
		let pageURL = parsedURL.page;
		let pageURLWithHash = parsedURL.page;
		if (parsedURL.hash != null) {
			pageURLWithHash +=  "#" + parsedURL.hash;
			if (/^!/.test(parsedURL.hash) || !gOptions[`ignoreHash${set}`]) {
				pageURL = pageURLWithHash;
			}
		}
		let isInternalPage = /^about:(addons|support|profiles|debugging)/i.test(pageURL);

		// Get regular expressions for matching sites to block/allow
		let blockRE = gRegExps[set].block;
		let allowRE = gRegExps[set].allow;
		let referRE = gRegExps[set].refer;
		let keywordRE = gRegExps[set].keyword;
		if (!blockRE && !referRE && !isInternalPage) continue;

		if (keywordRE && !isInternalPage && isBeforeNav) continue; // too soon to check for keywords!

		// Get option for treating referrers as allow-conditions
		let allowRefers = gOptions[`allowRefers${set}`];

		if (referRE && allowRefers && isBeforeNav) continue; // too soon to check for referrers!

		// Get options for preventing access to about:addons and about:support
		let prevAddons = gOptions[`prevAddons${set}`];
		let prevSupport = gOptions[`prevSupport${set}`];
		let prevProfiles = gOptions[`prevProfiles${set}`];
		let prevDebugging = gOptions[`prevDebugging${set}`];
		let prevOverride = gOptions[`prevOverride${set}`];

		// Get option for counting allowed sites
		let countAllowed = gOptions[`countAllowed${set}`];

		// Test URL against block/allow regular expressions
		let match = testURL(pageURL, referrer, blockRE, allowRE, referRE, allowRefers);

		// If enabled, also process exception URLs that would otherwise match this set,
		// so their time counts and the countdown timer shows, but never block them (see below).
		let isAllowedCount = !match && countAllowed && allowRE && allowRE.test(pageURL)
				&& testURL(pageURL, referrer, blockRE, null, referRE, allowRefers);
		if (isAllowedCount) match = true;

		if (match
				|| (prevAddons && /^about:addons/i.test(pageURL))
				|| (prevSupport && /^about:support/i.test(pageURL))
				|| (prevProfiles && /^about:profiles/i.test(pageURL))
				|| (prevDebugging && /^about:debugging/i.test(pageURL))) {
			// Get options for this set
			let timedata = gOptions[`timedata${set}`];
			let times = gOptions[`times${set}`];
			let minPeriods = getMinPeriods(times);
			let limitMins = gOptions[`limitMins${set}`];
			let limitPeriod = gOptions[`limitPeriod${set}`];
			let limitOffset = gOptions[`limitOffset${set}`];
			let periodStart = getTimePeriodStart(now, limitPeriod, limitOffset);
			let rollover = gOptions[`rollover${set}`];
			let conjMode = gOptions[`conjMode${set}`];
			let days = gOptions[`days${set}`];
			let blockURL = gOptions[`blockURL${set}`];
			let applyFilter = gOptions[`applyFilter${set}`];
			let filterName = gOptions[`filterName${set}`];
			let filterMute = gOptions[`filterMute${set}`];
			let filterCustom = gOptions[`filterCustom${set}`];
			let closeTab = gOptions[`closeTab${set}`];
			let activeBlock = gOptions[`activeBlock${set}`];
			let minBlock = gOptions[`minBlock${set}`];
			let titleOnly = gOptions[`titleOnly${set}`];
			let addHistory = gOptions[`addHistory${set}`];
			let allowOverride = gOptions[`allowOverride${set}`];
			let allowOverLock = gOptions[`allowOverLock${set}`];
			let showTimer = gOptions[`showTimer${set}`];
			let allowKeywords = gOptions[`allowKeywords${set}`];

			updateRolloverTime(timedata, limitMins, limitPeriod, periodStart);

			let day = timedate.getDay();

			// Check time periods
			let secsLeftBeforePeriod = Infinity;
			if (times) {
				// Get number of minutes elapsed since midnight
				let mins = timedate.getHours() * 60 + timedate.getMinutes();

				// Check today and (up to) following seven days
				for (let i = 0; i <= 7; i++) {
					if (days[(day + i) % 7]) {
						let offset = (i * 1440);
						// Check each time period in turn
						for (let mp of minPeriods) {
							let start = mp.start + offset;
							let end = mp.end + offset;
							if (mins >= start && mins < end) {
								secsLeftBeforePeriod = 0;
							} else if (mins < start) {
								// Compute exact seconds before this time period starts
								let secs = (start - mins) * 60 - timedate.getSeconds();
								if (secs < secsLeftBeforePeriod) {
									secsLeftBeforePeriod = secs;
								}
							}
						}
					}
					
					if (secsLeftBeforePeriod != Infinity) continue;
				}
			}

			// Check time limit
			let secsLeftBeforeLimit = Infinity;
			if (days[day] && limitMins && limitPeriod) {
				// Compute exact seconds before this time limit expires
				let secsRollover = rollover ? timedata[5] : 0;
				secsLeftBeforeLimit = secsRollover + (limitMins * 60);
				if (timedata[2] == periodStart) {
					let secs = secsLeftBeforeLimit - timedata[3];
					secsLeftBeforeLimit = Math.max(0, secs);
				}
			}

			let withinTimePeriods = (secsLeftBeforePeriod == 0);
			let afterTimeLimit = (secsLeftBeforeLimit == 0);

			// Check lockdown condition
			let lockdown = (timedata[4] > now);

			// Check minimum block time condition
			let withinMinBlock = (timedata[8] > now);

			// Check override condition
			let override = (prevOverride || !isInternalPage) && (overrideEndTime > now)
					&& allowOverride && (allowOverLock || !lockdown);

			// Determine whether this page should now be blocked
			let doBlock = lockdown || withinMinBlock
					|| (!conjMode && (withinTimePeriods || afterTimeLimit))
					|| (conjMode && (withinTimePeriods && afterTimeLimit));

			// Exception page: once the limit is spent, hide the (now pointless) countdown
			if (isAllowedCount && doBlock) showTimer = false;

			// Apply block if all relevant block conditions are fulfilled
			if (!override && doBlock && (!isRepeat || activeBlock) && !isAllowedCount) {

				function applyBlock(keyword) {
					if (gDiagMode) {
						log("### BLOCK APPLIED ###");
						log(`id: ${id}`);
						log(`isBeforeNav: ${isBeforeNav}`);
						log(`isRepeat: ${isRepeat}`);
						log(`timedate: ${timedate}`);
						log(`set: ${set}`);
						log(`pageURL: ${pageURL}`);
						log(`referrer: ${referrer}`);
						log(`lockdown: ${lockdown}`);
						log(`withinMinBlock: ${withinMinBlock}`);
						log(`withinTimePeriods: ${withinTimePeriods}`);
						log(`afterTimeLimit: ${afterTimeLimit}`);
						log(`blockURL: ${blockURL}`);
						if (blockRE) {
							let res = blockRE.exec(pageURL);
							if (res) {
								log(`blockRE.exec: ${res[0]}`);
							}
						}
						if (referRE) {
							let res = referRE.exec(referrer);
							if (res) {
								log(`referRE.exec: ${res[0]}`);
							}
						}
						if (keyword) {
							log(`keyword: ${keyword}`);
						}
					}
					if (minBlock && !withinMinBlock) {
						// Enforce minimum block time
						timedata[8] = now + (minBlock * 60);
					}
					if (closeTab) {
						// Close tab
						browser.tabs.remove(id);
					} else if (applyFilter) {
						gTabs[id].filterSet = set;

						// Mute tab if option selected
						if (filterMute) {
							browser.tabs.update(id, { "muted": true });
						}

						// Send message to tab
						let message = {
							type: "filter",
							filterName: filterName,
							filterCustom: filterCustom
						};
						browser.tabs.sendMessage(id, message).catch(
							function (error) {}
						);
					} else {
						gTabs[id].keyword = keyword;

						if (browser.history && addHistory && !isInternalPage) {
							// Add blocked page to browser history
							browser.history.addUrl({ url: pageURLWithHash });
						}

						// Get final URL for block page
						blockURL = getLocalizedURL(blockURL)
								.replace(/\$K/g, keyword ? keyword : "")
								.replace(/\$S/g, set)
								.replace(/\$U/g, pageURLWithHash);

						// Redirect page
						browser.tabs.update(id, { url: blockURL });
					}
				}

				if (keywordRE && !isInternalPage) {
					// Check for keyword(s) before blocking
					let message = {
						type: "keyword",
						keywordRE: keywordRE,
						titleOnly: titleOnly
					};
					browser.tabs.sendMessage(id, message).then(
						function (keyword) {
							if ((!allowKeywords && typeof keyword == "string")
									|| (allowKeywords && keyword == null)) {
								applyBlock(keyword);
							}
						},
						function (error) {}
					);
				} else {
					applyBlock();
					return true; // blocked
				}
			}

			// Clear filter if no longer blocked
			if (set == gTabs[id].filterSet && (override || !doBlock)) {
				gTabs[id].filterSet = undefined;

				// Unmute tab if option selected
				if (filterMute) {
					browser.tabs.update(id, { "muted": false });
				}

				// Send message to tab
				let message = {
					type: "filter",
					filterName: null,
					filterCustom: null
				};
				browser.tabs.sendMessage(id, message).catch(
					function (error) {}
				);
			}

			// Update seconds left before block
			let secsLeft = lockdown ? 0 : conjMode
					? (withinTimePeriods ? secsLeftBeforeLimit : Infinity)
					: Math.min(secsLeftBeforePeriod, secsLeftBeforeLimit);
			if (override) {
				secsLeft = Math.max(secsLeft, overrideEndTime - now);
			}
			gTabs[id].timers.push({
				set: set,
				secsLeft: secsLeft,
				overlayEligible: !(isAllowedCount && doBlock),
				badgeEligible: showTimer,
				budgetSecsLeft: !conjMode || withinTimePeriods ? secsLeftBeforeLimit : Infinity,
				timerId: gOptions[`timerId${set}`]
			});
			if (secsLeft < gTabs[id].secsLeft) {
				gTabs[id].secsLeft = secsLeft;
				gTabs[id].secsLeftSet = set;
			}
		}
	}

	checkWarning(id);

	return false; // not blocked
}

function updateTimeData(id, secsOpen, secsFocus, time = Date.now()) {
	//log("updateTimeData: " + id + " " + secsOpen + " " + secsFocus);

	let referrer = gTabs[id].referrer;
	let url = gTabs[id].url;
	let incog = gTabs[id].incog;
	let audible = gTabs[id].audible;

	// Get parsed URL for this page
	let parsedURL = getParsedURL(url);

	// Get current time in seconds
	let now = Math.floor(time / 1000) + (gClockOffset * 60);

	// Get current time/date
	let timedate = new Date(now * 1000);

	for (let set = 1; set <= gNumSets; set++) {
		if (gLegacySets && !gLegacySets.has(set)) continue;
		// Get regular expressions for matching sites to block/allow
		let blockRE = gRegExps[set].block;
		let allowRE = gRegExps[set].allow;
		let referRE = gRegExps[set].refer;
		if (!blockRE && !referRE) continue; // no block for this set

		// Check incognito mode
		let incogMode = gOptions[`incogMode${set}`];
		if ((incogMode == 1 && incog) || (incogMode == 2 && !incog)) continue;

		// Get option for counting time only when tab is playing audio
		let countAudio = gOptions[`countAudio${set}`];
		if (countAudio && !audible) continue; // no audio playing

		// Get option for treating referrers as allow-conditions
		let allowRefers = gOptions[`allowRefers${set}`];

		// Get option for counting allowed sites
		let countAllowed = gOptions[`countAllowed${set}`];

		// Get URL of page (possibly with hash part)
		let pageURL = parsedURL.page;
		if (parsedURL.hash != null) {
			if (/^!/.test(parsedURL.hash) || !gOptions[`ignoreHash${set}`]) {
				pageURL += "#" + parsedURL.hash;
			}
		}

		// Test URL against block/allow regular expressions
		// If enabled, also count time on exception URLs that would otherwise match this set.
		let match = testURL(pageURL, referrer, blockRE, allowRE, referRE, allowRefers)
				|| (countAllowed && allowRE && allowRE.test(pageURL)
					&& testURL(pageURL, referrer, blockRE, null, referRE, allowRefers));

		if (match) {
			// Get options for this set
			let timedata = gOptions[`timedata${set}`];
			let countFocus = gOptions[`countFocus${set}`];
			let times = gOptions[`times${set}`];
			let minPeriods = getMinPeriods(times);
			let limitMins = gOptions[`limitMins${set}`];
			let limitPeriod = gOptions[`limitPeriod${set}`];
			let limitOffset = gOptions[`limitOffset${set}`];
			let periodStart = getTimePeriodStart(now, limitPeriod, limitOffset);
			let rollover = gOptions[`rollover${set}`];
			let conjMode = gOptions[`conjMode${set}`];
			let days = gOptions[`days${set}`];

			// Avoid overcounting time for non-focused tabs
			if (!countFocus && gSetCounted[set]) {
				continue;
			} else {
				gSetCounted[set] = true;
			}

			// Reset time data if currently invalid
			if (!Array.isArray(timedata)) {
				timedata = new Array(TIMEDATA_LEN);
				timedata.fill(0);
				timedata[0] = now;
			} else while (timedata.length < TIMEDATA_LEN) {
				timedata.push(0);
			}

			updateRolloverTime(timedata, limitMins, limitPeriod, periodStart);

			// Get number of seconds spent on page (focused or open)
			let secsSpent = countFocus ? secsFocus : secsOpen;

			if (gIgnoreJumpSecs && secsSpent > gIgnoreJumpSecs) continue;

			// Update data for total time spent
			timedata[1] = +timedata[1] + secsSpent;

			// Determine whether we should count time spent on page in
			// specified time period (we should only count time on selected
			// days -- and in conjunction mode, only within time periods)
			let countTimeSpentInPeriod = days[timedate.getDay()];
			if (countTimeSpentInPeriod && conjMode) {
				countTimeSpentInPeriod = false;

				// Get number of minutes elapsed since midnight
				let mins = timedate.getHours() * 60 + timedate.getMinutes();

				// Check each time period in turn
				for (let mp of minPeriods) {
					if (mins >= mp.start && mins < mp.end) {
						countTimeSpentInPeriod = true;
					}
				}
			}

			// Update data for time spent in specified time period
			if (countTimeSpentInPeriod && periodStart > 0 && timedata[2] >= 0) {
				if (timedata[2] != periodStart) {
					// We've entered a new time period, so start new count
					timedata[2] = periodStart;
					timedata[3] = secsSpent;
				} else {
					// We haven't entered a new time period, so keep counting
					timedata[3] = +timedata[3] + secsSpent;
				}

				// Update rollover time for next period
				timedata[6] = Math.max(0, (limitMins * 60) - timedata[3]);
				timedata[7] = periodStart + (+limitPeriod);
			}

			// Update time data for this set
			gOptions[`timedata${set}`] = timedata;
		}
	}
}

function checkKeyword(keywordRE, titleOnly) {
	if (!keywordRE) {
		return null; // nothing to find!
	}

	// Get all text from document (including title)
	let text = document.title;
	if (!titleOnly && document.body) {
		text += "\n" + document.body.innerText;
	}

	// Search text for keywords
	let matches = keywordRE.exec(text);
	if (!matches) {
		return null; // keyword(s) not found
	}
	return matches[0]; // keyword(s) found
}
