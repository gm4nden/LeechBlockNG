# LeechBlock NG for Firefox

[![Awesome Humane Tech](https://raw.githubusercontent.com/humanetech-community/awesome-humane-tech/main/humane-tech-badge.svg?sanitize=true)](https://github.com/humanetech-community/awesome-humane-tech)

LeechBlock NG (Next Generation) is a simple productivity tool designed to block those time-wasting sites that can suck the life out of your working day. All you need to do is specify which sites to block and when to block them.

**Author:** James Anderson

**Contributors:** Dario Kolac (graphics) & Robert Gützkow (graphics)

The private package uses the UI assets from the [official LeechBlock NG 1.8 release](https://addons.mozilla.org/firefox/downloads/file/5063822/leechblock_ng-1.8.xpi): jQuery 3.6.0 and jQuery UI 1.13.1, including their license notices. The `jquery-ui` folder is ignored by Git; restore it from that release when rebuilding a fresh checkout.

**Policy on PRs:** I'm happy to consider PRs, but unless they're relatively simple (e.g., bug fixes or UI tweaks) it will take me some time to review and test them, and even then I may decide not to approve them. Please understand that LeechBlock is just a hobby for me, and I have very little time even to develop my own code, never mind other people's code! If you want to fork LeechBlock and release your own version, you're more than welcome.

## Managing block sets

Drag block-set tabs to reorder them. Right-click a tab to **Duplicate block set** or **Delete block set**. Copies include unsaved settings but start with fresh usage counters and their own timer identity.

Click **Save Options** or press Ctrl+S to keep changes. Reordering and deletion preserve surviving blocks' usage and timer identities. Locked blocks cannot be moved, crossed, copied, or deleted. Deletion cannot shift a locked block or remove the last set. Both menu actions respect locked General options; duplication also respects the block-set limit.

The **Move Set** buttons remain available. To use the context menu with a keyboard, focus a block tab and press Shift+F10; Escape closes it.

Run usage-ordering regression checks with `node --test tests/block-set-ordering.test.js`.

## Per-block countdowns

Each block set has a **Countdown Timer** section with its own visibility, size, nine position presets, and signed pixel offsets. Positive X moves right; positive Y moves down. Drag the dotted handle to save a timer's position across pages and browser restarts. Double-click a timer to hide only that timer until the page reloads.

New countdown overlays are off by default and use **Medium** size. Existing saved visibility and size choices are preserved.

Turn off **Show timer label (block set name)** to hide a block set's name while keeping its countdown and drag handle visible. Labels are enabled by default.

Click or Tab to a timer's handle to select it. Arrow keys nudge it 1 pixel; Shift + arrows move it 10 pixels. Release the arrow key to save the position. Escape deselects the handle. Nudging a stacked timer moves only that timer, and positions persist across pages and browser restarts.

Mouse dragging snaps within 12 pixels of viewport presets and neighboring timers. Neighboring timers can align side-by-side or above/below one another, with their edges touching. Arrow-key nudges do not snap.

Timers with identical presets and offsets stack together, with the shortest countdown at the bottom. Dragging one moves only that timer. Small windows temporarily constrain timers without changing saved offsets. The toolbar badge and countdown threshold remain in General options; hiding an overlay does not disable its badge.

Countdown overlays disappear during page or video fullscreen and return on exit. Countdown updates continue while hidden, and saved visibility and placement do not change.

Older settings automatically migrate their effective visibility, font size, and corner inset. Text/JSON export and sync include the new per-block settings.

Run migration regression checks with `node --test tests/timer-options.test.js`.

## Private Firefox build

This fork is named **LeechBlock NG (Private)** and has a separate add-on ID. Keep that ID unchanged for future updates so the private extension retains its settings. Increase the manifest version for each new signed build.

Version 1.8.3 uses a fresh add-on ID because the previous private registration was deleted; Mozilla does not allow deleted IDs to be reused. Firefox treats it as a new extension. Export settings from the old private extension before switching, then import them using the steps below; usage statistics and current counters do not transfer.

Version 1.8.4 and later require Firefox 142 or newer, including Firefox for Android, to match the privacy declaration and optional-permission APIs used by this build.

Build the unsigned package:

```sh
npx --yes web-ext@10.7.0 build --source-dir . --artifacts-dir dist --filename leechblock-ng-private-1.8.4-unsigned.xpi --ignore-files "dist/**" "tests/**" ".git/**" ".gitignore" ".gitattributes" README.md VERSIONS.md "*.bat" "*.xlsx"
```

Standard Firefox requires [Mozilla signing](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/) for permanent installation. Submit this package through your Mozilla developer account and choose **On your own** (unlisted/self-distributed), not a public listing. Install the resulting signed `.xpi` using **about:addons → gear menu → Install Add-on From File**.

Before replacing the official extension:

1. In its General options, select **Export Options to Text File**. If you use password-protected options, enable **Include passwords in exported options** and keep the backup private.
2. Keep the official extension installed so its data remains available; disable it before switching to the private version.
3. In the private extension, select **Import Options from Text File**, choose the backup, and **Save Options**. Reload affected website tabs after switching extensions.

The existing options export transfers configuration, not usage statistics or current time-limit counters. The private version starts with its own counters.

