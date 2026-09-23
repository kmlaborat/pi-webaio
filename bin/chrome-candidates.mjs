// Single seam for Chrome/Chromium executable discovery.
//
// The candidate list used to be duplicated as literals in two places
// (bin/launch.mjs `findChrome()` and scripts/diagnose-backends.mjs
// `findChromeBinary()`), and both Windows copies listed only the
// machine-wide install directories. A per-user install — what you get when
// Chrome is installed without administrator rights, which is the normal
// case on locked-down corporate Windows — lands under %LOCALAPPDATA% and
// was reported as "Chrome not found. Set CHROME_PATH env var."
//
// This module is the only place the list lives. Both consumers call it, so
// a new install location is added once.
//
// Precedence (highest first):
//   1. CHROME_PATH — honored verbatim by the launcher (see below);
//   2. machine-wide installs — Program Files on Windows, /Applications on
//      macOS, /usr/bin on Linux;
//   3. per-user installs — %LOCALAPPDATA% on Windows.
//
// Machine-wide wins over per-user so a managed deployment is not
// overridden by a user-level copy.
//
// CHROME_PATH semantics differ deliberately between the two entry points:
//   findChromeBinary() checks existence, because it reports backend health
//     and a dangling CHROME_PATH must not be reported as a usable binary;
//   bin/launch.mjs keeps its own `process.env.CHROME_PATH || find()` so a
//     misconfigured path fails loudly with Chrome's own error instead of
//     silently launching a different Chrome.
import { join } from "node:path";

/**
 * Ordered candidate paths for a platform, without checking existence.
 *
 * @param {string} platform Node platform id ("win32" | "darwin" | other)
 * @param {Record<string, string | undefined>} env environment to read
 * @returns {string[]} candidate paths, most preferred first, never empty
 */
export function chromeCandidatePaths(platform, env) {
	if (platform === "win32") {
		const localAppData = env.LOCALAPPDATA;
		return [
			"C:/Program Files/Google/Chrome/Application/chrome.exe",
			"C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
			// Per-user install (no admin rights). Chrome's own installer
			// targets this when it cannot write to Program Files.
			localAppData
				? join(localAppData, "Google/Chrome/Application/chrome.exe")
				: "",
		].filter(Boolean);
	}
	if (platform === "darwin") {
		return [
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
		];
	}
	return [
		"/usr/bin/google-chrome",
		"/usr/bin/google-chrome-stable",
		"/usr/bin/chromium-browser",
		"/usr/bin/chromium",
		"/snap/bin/chromium",
	];
}

/**
 * Resolve the Chrome binary from an injected environment.
 *
 * @param {{ platform: string, env: Record<string, string | undefined>, existsSync: (p: string) => boolean }} deps
 * @returns {string | null} the resolved path, or null when nothing exists
 */
export function findChromeBinary({ platform, env, existsSync }) {
	if (env.CHROME_PATH && existsSync(env.CHROME_PATH)) return env.CHROME_PATH;
	return chromeCandidatePaths(platform, env).find((p) => existsSync(p)) || null;
}
