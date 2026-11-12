# LeechBlock NG for Firefox

[![Awesome Humane Tech](https://raw.githubusercontent.com/humanetech-community/awesome-humane-tech/main/humane-tech-badge.svg?sanitize=true)](https://github.com/humanetech-community/awesome-humane-tech)

LeechBlock NG (Next Generation) is a simple productivity tool designed to block those time-wasting sites that can suck the life out of your working day. All you need to do is specify which sites to block and when to block them.

**Author:** James Anderson

**Contributors:** Dario Kolac (graphics) & Robert Gützkow (graphics)

The private package uses the UI assets from the [official LeechBlock NG 1.8 release](https://addons.mozilla.org/firefox/downloads/file/5063822/leechblock_ng-1.8.xpi): jQuery 3.6.0 and jQuery UI 1.13.1, including their license notices. The `jquery-ui` folder is ignored by Git; restore it from that release when rebuilding a fresh checkout.

**Policy on PRs:** I'm happy to consider PRs, but unless they're relatively simple (e.g., bug fixes or UI tweaks) it will take me some time to review and test them, and even then I may decide not to approve them. Please understand that LeechBlock is just a hobby for me, and I have very little time even to develop my own code, never mind other people's code! If you want to fork LeechBlock and release your own version, you're more than welcome.

## Private Firefox build

This fork is named **LeechBlock NG (Private)** and has a separate add-on ID. Keep that ID unchanged for future updates so the private extension retains its settings. Increase the manifest version for each new signed build.

Build the unsigned package:

```sh
npx --yes web-ext@10.7.0 build --source-dir . --artifacts-dir dist --filename leechblock-ng-private-1.8.1-unsigned.xpi --ignore-files "dist/**" ".git/**" ".gitignore" ".gitattributes" README.md VERSIONS.md "*.bat" "*.xlsx"
```

Standard Firefox requires [Mozilla signing](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/) for permanent installation. Submit this package through your Mozilla developer account and choose **On your own** (unlisted/self-distributed), not a public listing. Install the resulting signed `.xpi` using **about:addons → gear menu → Install Add-on From File**.

Before replacing the official extension:

1. In its General options, select **Export Options to Text File**. If you use password-protected options, enable **Include passwords in exported options** and keep the backup private.
2. Keep the official extension installed so its data remains available; disable it before switching to the private version.
3. In the private extension, select **Import Options from Text File**, choose the backup, and **Save Options**. Reload affected website tabs after switching extensions.

The existing options export transfers configuration, not usage statistics or current time-limit counters. The private version starts with its own counters.

