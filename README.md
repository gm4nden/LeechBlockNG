# LeechBlock NG for Firefox

[![Awesome Humane Tech](https://raw.githubusercontent.com/humanetech-community/awesome-humane-tech/main/humane-tech-badge.svg?sanitize=true)](https://github.com/humanetech-community/awesome-humane-tech)

LeechBlock NG (Next Generation) is a simple productivity tool designed to block those time-wasting sites that can suck the life out of your working day. All you need to do is specify which sites to block and when to block them.

**Author:** James Anderson

**Contributors:** Dario Kolac (graphics) & Robert Gützkow (graphics)

The private package uses the UI assets from the [official LeechBlock NG 1.8 release](https://addons.mozilla.org/firefox/downloads/file/5063822/leechblock_ng-1.8.xpi): jQuery 3.6.0 and jQuery UI 1.13.1, including their license notices. The `jquery-ui` folder is ignored by Git; restore it from that release when rebuilding a fresh checkout.

**Policy on PRs:** I'm happy to consider PRs, but unless they're relatively simple (e.g., bug fixes or UI tweaks) it will take me some time to review and test them, and even then I may decide not to approve them. Please understand that LeechBlock is just a hobby for me, and I have very little time even to develop my own code, never mind other people's code! If you want to fork LeechBlock and release your own version, you're more than welcome.

## Website settings in the private Firefox fork

**Settings** opens the website editor. Change an allowance directly in its restriction row. Use **Preview** to compare saved rules with the draft, including the current usage snapshot. **History → Restore as draft** restores settings, not time spent. Restored settings take effect when you **Save**.

While settings are locked, you can add websites, restrictions on new or existing websites, and shared pools. Configure them in the draft, then choose **Save changes → Save additions**. The confirmation shows when editing reopens. Until then, protected additions can’t be changed or removed. Save edits to existing protected settings separately during an editing window.

Outside an editing window, use an off restriction’s switch and confirm **Turn on**. This applies the saved restriction immediately, across all its websites if shared. Other draft edits stay unsaved. You can’t turn it off again until editing reopens.

In **General settings → Temporary overrides**, set a duration, choose an hourly, daily or weekly limit, and see which rules allow overrides. To opt in, open a restriction’s **Advanced rule settings → Allow temporary override**. You can keep lockdowns firm separately. General settings also controls countdowns, default warnings and subdomain matching. A website’s own warning or subdomain setting takes priority.
 
Use **Protection → Advanced access** for a fallback password or code, password paste restrictions, and daily blackout periods. **General settings → Advanced** contains block-page styling, clock and performance options, and a diagnostics tool that tests addresses against saved restrictions without visiting them.

A fresh install has no website restrictions and no scheduled editing lock. An in-place update keeps the same add-on ID, compatible set and timer identities, counters and explicit protection choices. A delay brought over from Classic still applies separately to each tab and host; a new website entry delay covers the whole visit. All restrictions use one enforcement engine.

Edit existing block sets under **Advanced restrictions**. For a minimum block time, a limit on admission after a delay, or a lock on Firefox pages while blocking, choose **Website → Advanced → Add advanced restriction**. It starts off, with a separate copy of the website’s domain list. Review its matching settings and schedule before switching it on. **Preview** tests it alongside website rules.

Preview compares when a hard block clears and when a filter ends. Enter a web or local file address to test it without opening it. An Advanced restriction can count time on a page even when its title or text exempts it from blocking. In that case the countdown shows the remaining allowance, not when that page will close.

After a simulated redirect or blank page, Preview shows when the original block clears and whether a wait is still due on return. Choose **Return** to go back. Only a custom `lb-custom` web page with a retry timer tries again automatically, and it cannot reopen a local file. Preview groups repeated attempts that lead straight back to the same page. If Firefox cannot filter the address, cannot open a redirect destination, or detects a redirect loop, it shows the block page instead.

**History** does not save passwords. Restoring a password-protected Advanced set keeps its current password. If that set was deleted, enter a replacement password when restoring it. **Current usage snapshot** includes the retained usage and pending breaks that saving the draft would bring back.

For a background-only website, select the interrupted tab to start or finish its wait. Bringing that gate to the foreground does not count as website use. If the wait requires focus, keep the tab selected until the countdown finishes.

If Firefox cannot identify an open Reader View article after a restart, LeechBlock keeps its referrer-based restrictions but does not assume a saved exemption still applies. Reopen the article from its referring page to re-establish that exemption.

When a block or wait on a local file ends, reopen the file yourself: use Back if it was the previous page, or paste the file address shown on the gate into Firefox’s address bar. Even an automatic countdown cannot reopen a file in Firefox.

Settings backups contain rules, not browsing time. Importing a matching rule keeps the time already spent in this profile; it cannot recover time from another profile. If you leave Settings with an edited import, reopen it in the same tab. **History → Review retained import** compares your edited draft with the current settings. You must still confirm and save it.

Firefox Sync backups are manual. In **General settings → Import & export → Browser sync**, **Review synced settings** opens the website backup, or the Classic backup if it is the only one. If both exist, use **Review Classic synced settings** to inspect the Classic copy too. **Upload saved settings** replaces only the website backup, never unsaved edits or the settings and counters used by installations still running Classic.

Website backups omit passwords and access codes unless you select **Include passwords in export** for a file. Sync always omits them. In General settings, **Review import** and **Review synced settings** keep matching local credentials. If any are missing, enter replacements to use the backup as a draft, or cancel to keep your settings. Replacements stay in this profile.

To update a hosted list without changing its URL, open **General settings → Advanced → Open classic advanced settings** and select the block set. Choose **Show Full Options** if needed, then **Show Advanced Options → Download this list again when I save**. If the download fails or editing is locked, the last saved list stays active.

Protection applies only to the selected settings and Firefox tabs. It does not make the add-on uninstall-proof. Firefox controls whether an extension can reopen a privileged page or resume media playback; use the supplied reopen or resume instructions when needed.

### Taking a break

Open a time limit’s **Time returns → Change reset pattern**. Choose **Earn time while away** to set a minimum uninterrupted break. At 1 minute earned per 2 minutes away, a 30-minute minimum gives you 15 minutes when you reach it if recovery counts from the start. Choose **After the minimum break** to start earning only then. Returning early loses only pending credit. A zero minimum keeps continuous earning.

For a full refill instead, choose **Reset after an uninterrupted break**. Both methods let you choose whether to leave all matching tabs or simply stop counted use. A shared allowance needs a break across all its websites.

Open the LeechBlock popup and select **Take a break** below **Override**. The button works even when countdowns are off. It’s disabled unless the current page has an active time limit that recovers during breaks and has time remaining.

When a recovery countdown is on, a floating pause button also appears near the right edge of the page. Drag the button or use the arrow keys to move it independently of the timers. LeechBlock remembers its position across pages.

Either button opens the break screen in the same tab. It shows your remaining allowance, progress toward the minimum and time earned this break. Select **Continue** to return at any time unless another restriction prevents access.
 
Closing the tab, navigating away or staying on the blocked page counts as time away. An entry or repeat wait on its own doesn’t count as a break.

**Repeat interruption → Reset after a break** gives you a fresh interval when you stop counted use across all matching tabs for as long as the configured wait. For example, with a 15-minute playback interval and a 60-second wait, pausing for a minute after 14 minutes gives you another 15 minutes. Shorter pauses don’t add up. You can set a different minimum in seconds or choose **Never reset** to keep counting cumulatively. A break doesn’t cancel a wait that’s already due or refund a separate time limit.

New entry delays and repeat interruptions restart the full wait if the waiting page loses focus. To let a wait run in the background, open **Timer starts** and uncheck **Restart the wait when the tab loses focus**.

A low-time warning appears once per restriction. Pausing, switching tabs or navigating does not repeat it. It can warn again after the balance rises above the warning threshold.

**Installed Firefox walkthrough:** [add a restriction](tests/evidence/website-settings/add-restriction.png) → [edit](tests/evidence/website-settings/editable.png) → [preview](tests/evidence/website-settings/draft-preview.png) → [restore as a draft](tests/evidence/website-settings/restore-as-draft.png). Also: [repeat wait](tests/evidence/website-settings/repeat-interruption.png), [shared cap with personal time left](tests/evidence/website-settings/pool-cap-over-repeat.png), [locked editor](tests/evidence/website-settings/locked.png), [upgraded profile](tests/evidence/website-settings/upgraded-profile.png). All screenshots use synthetic data.

## Website settings design preview (GM4-57)

Run `python serve-prototype.py` from the checkout, then open **http://127.0.0.1:8765/**. The local server always serves the current prototype files so a reload picks up edits. No build, login or extension installation is needed. The sample workspace starts on YouTube, Monday at 10:05. The preview saves versions only to its own browser origin. It never reads your Firefox profile, opens the example websites, or changes the installed extension.

Click or tab to an amount field such as **40 min** to type a value or use **− / +**. Press **Space** on a rule’s switch to turn just that rule on or off. Select a shared rule by name to see every site it affects. The preview serves its [AppleCN](https://applecn.vercel.app/components/stepper) steppers and switches and [shadcn/ui](https://ui.shadcn.com/docs/components/base/native-select) selects and dialogs locally.

**Edit domains** beside a website’s name groups its name, matching patterns and exceptions. **Apply to draft** stages the edits; **Save changes** appears only when something differs from the saved settings.

Expand a rule to see its allowance or wait, reset behavior, and active hours. **Resets at** takes a local clock time for daily limits. Open **Change reset pattern** to compare all five ways minutes can return, with an example beside each. Reading the options doesn’t change the draft. **Applies** controls which days and hours the rule is active.

**Protection → Editing times** uses FeedBlock’s 06:00-to-06:00 planner. Click the ruler to add a 30-minute window; drag its middle to move it or either edge to resize in 15-minute steps. With a keyboard, use **Add editing time** and type the exact start and end. Choose **Every day** on a row to change its weekdays. Overnight windows carry into the following day; `00:00`–`24:00` covers a full day. These windows control when settings can be changed, not when sites can be used. Nothing takes effect until you save.

For LeechBlock-compatible matching, open **Edit domains**. A single `*` matches every website; an exception such as `docs.example.org` leaves that site available. Test a URL, referring page or keyword in **Preview** without opening it. Loading a hosted blocklist is optional: the preview contacts the list server only when you ask, and keeps the last successful copy. Cross-origin list servers must permit CORS.

Under the restriction list, **Blocking options** controls which tabs to block, what a blocked visitor sees, and how much warning to give. Try **Lockdown** or **Temporary override** in Preview and advance simulated time to see them expire. Neither an override nor a website password can unlock settings or bypass a firm rule. In **Protection**, a settings password or random access code is separate from the editing schedule. Use sample passwords only; this is a local simulation, not browser-level protection.

### Try the three review tasks

1. In YouTube, raise just the short-term allowance from 40 to **50 minutes**. Open **Preview**, compare the saved and draft outcomes, then save. In **History** the new version should list only that allowance. Restore the baseline as a draft and compare before saving or discarding it.
2. In Discord, enable just the **80-minute daily limit**. Leave the delay and hourly limit disabled. Check the access schedule before expecting Discord to be available.
3. In YouTube’s **Preview**, use **Change scenario** to start with 35 minutes used and 3 daily minutes left. The first line tells you whether you can enter now; the allowance underneath explains how much playback is available after the wait. With an unsaved rule edit, **What your draft changes** compares the same visit under both versions. Choose **Interruption example** to step through the waits yourself or use **Replay interruption example** under **Visit controls**.

Use **Move clock → Move to closing** to leave a draft on screen at 10:20. Inspect it while locked, then **Move to next opening** at 12:00. Nothing auto-saves. Check **Protection** for the affected settings and Firefox pages; those pages are **not** protected by this prototype.

**Approved behavior:** a focus-required wait restarts after focus loss. Matching tabs share one visit and repeat wait. The next counted use starts an expired first-use period. Away time earns proportional credit; scheduled grants apply once up to capacity. Shared budgets count overlapping use once. When the old counters cannot reconstruct a rolling window, review the conservative carry-forward before saving. The sample’s enabled editing protection is demo data, never an upgrade default.

## Managing block sets

Drag block-set tabs to reorder them. Right-click a tab to **Duplicate block set** or **Delete block set**. Copies include unsaved settings but start with fresh usage counters and their own timer identity.

Click **Save Options** or press Ctrl+S to keep changes. Reordering and deletion preserve surviving blocks' usage and timer identities. Locked blocks cannot be moved, crossed, copied, or deleted. Deletion cannot shift a locked block or remove the last set. Both menu actions respect locked General options; duplication also respects the block-set limit.

The **Move Set** buttons remain available. To use the context menu with a keyboard, focus a block tab and press Shift+F10; Escape closes it.

Run usage-ordering regression checks with `node --test tests/block-set-ordering.test.js`.

## Per-block countdowns

Each block set has a **Countdown Timer** section with its own visibility, size, nine position presets, and signed pixel offsets. Positive X moves right; positive Y moves down. Drag the dotted handle to save a timer's position across pages and browser restarts. You can move and snap timers even while settings are locked. Double-click a timer to hide only that timer until the page reloads.

New countdown overlays are off by default and use **Medium** size. Existing saved visibility and size choices are preserved.

Turn off **Show timer label (block set name)** to hide a block set's name while keeping its countdown and drag handle visible. Labels are enabled by default.

Click or Tab to a timer's handle to select it. Arrow keys nudge it 1 pixel; Shift + arrows move it 10 pixels. Release the arrow key to save the position. Escape deselects the handle. Nudging a stacked timer moves only that timer, and positions persist across pages and browser restarts.

Mouse dragging snaps within 12 pixels of viewport presets and neighboring timers. Neighboring timers can align side-by-side or above/below one another, with their edges touching. Arrow-key nudges do not snap.

Timers with identical presets and offsets stack together, with the shortest countdown at the bottom. Dragging one moves only that timer. Timers leave the top 3 pixels clear for page loading bars. Small windows temporarily constrain timers without changing saved offsets. The toolbar badge and countdown threshold remain in General options; hiding an overlay does not disable its badge.

Countdown overlays disappear during page or video fullscreen and return on exit. Countdown updates continue while hidden, and saved visibility and placement do not change.

Older settings automatically migrate their effective visibility, font size, and corner inset. Text/JSON export and sync include the new per-block settings.

Run migration regression checks with `node --test tests/timer-options.test.js`.

## Private Firefox build

This fork is named **LeechBlock NG (Private)** and has a separate add-on ID. Keep that ID unchanged for future updates so the private extension retains its settings. Increase the manifest version for each new signed build.

Version 1.8.3 uses a fresh add-on ID because the previous private registration was deleted; Mozilla does not allow deleted IDs to be reused. Firefox treats it as a new extension. Export settings from the old private extension before switching, then import them using the steps below; usage statistics and current counters do not transfer.

Version 1.8.4 and later require Firefox 142 or newer, including Firefox for Android, to match the privacy declaration and optional-permission APIs used by this build.

Build the unsigned package:

```sh
npx --yes web-ext@10.7.0 build --source-dir . --artifacts-dir dist --filename leechblock-ng-private-unsigned.xpi --ignore-files "dist/**" "tests/**" "prototype/screenshots/**" "prototype/index.html" ".git/**" ".gitignore" ".gitattributes" README.md VERSIONS.md "*.py" "*.bat" "*.xlsx"
```

Standard Firefox requires [Mozilla signing](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/) for permanent installation. Submit this package through your Mozilla developer account and choose **On your own** (unlisted/self-distributed), not a public listing. Install the resulting signed `.xpi` using **about:addons → gear menu → Install Add-on From File**.

Before replacing the official extension:

1. In its General options, select **Export Options to Text File**. If you use password-protected options, enable **Include passwords in exported options** and keep the backup private.
2. Keep the official extension installed so its data remains available; disable it before switching to the private version.
3. In the private extension, select **Import Options from Text File**, choose the backup, and **Save Options**. Reload affected website tabs after switching extensions.

The existing options export transfers configuration, not usage statistics or current time-limit counters. The private version starts with its own counters.

