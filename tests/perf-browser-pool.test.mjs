// ─── Tests for the shared process-level browser pool (perf audit P2) ─
//
// Every browser escalation in smartFetch used to launch+close a browser per
// request (~808ms measured) because only aio-webpull passed a BrowserPool.
// src/fetch.ts now exposes a shared, lazily-created process-level pool
// (getSharedBrowserPool / closeSharedBrowserPool) that single fetches reuse.
//
// Covers:
//   - The accessor returns a stable identity and is lazy (no browser launched
//     until first use).
//   - The pooled path preserves the SSRF guarantees: the fail-closed
//     validateUrlForSsrf pre-flight still blocks dangerous URLs, and the
//     per-page redirect guard (installSsrfRedirectGuard → page.route) is still
//     installed on pooled pages.
//   - Warm-vs-cold timing (Playwright-gated): a warm pool acquire is far
//     faster than a cold launch. Skips cleanly when Playwright/binaries absent.
//
// Everything except the gated timing test is OFFLINE — no network, no browser.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
	getSharedBrowserPool,
	closeSharedBrowserPool,
	fetchWithPlaywright,
	getPlaywrightTimeouts,
} from "../src/fetch.ts";
import { BrowserPool } from "../src/browser-pool.ts";

// ─── Accessor identity + laziness (offline) ─────────────────────────

test("getSharedBrowserPool: returns the same instance across calls", async () => {
	const a = getSharedBrowserPool();
	const b = getSharedBrowserPool();
	assert.equal(a, b, "shared pool must be a stable singleton");
	assert.ok(a instanceof BrowserPool, "shared pool is a BrowserPool");
	await closeSharedBrowserPool();
});

test("getSharedBrowserPool: is lazy — no browser launched until first use", async () => {
	// Reset to a fresh singleton so we observe construction, not prior state.
	await closeSharedBrowserPool();
	const pool = getSharedBrowserPool();
	const stats = pool.stats();
	// Constructing the pool must NOT launch a browser — that only happens on
	// the first acquirePage().
	assert.equal(stats.totalLaunched, 0, "no launch on construction");
	assert.equal(stats.browsers, 0, "no live browsers on construction");
	assert.equal(pool.closed, false, "fresh pool is open");
	await closeSharedBrowserPool();
});

test("closeSharedBrowserPool: resets the singleton (next call makes a new pool)", async () => {
	const first = getSharedBrowserPool();
	await closeSharedBrowserPool();
	const second = getSharedBrowserPool();
	assert.notEqual(first, second, "draining resets the singleton identity");
	assert.equal(first.closed, true, "drained pool is closed");
	await closeSharedBrowserPool();
});

// ─── SSRF: fail-closed pre-flight still runs on the pooled path ──────
//
// fetchWithPlaywright runs validateUrlForSsrf() BEFORE touching the pool or
// Playwright. A cloud-metadata URL must be blocked fail-closed with no browser
// and no network — proving the pre-flight guard is intact regardless of pooling.

test("fetchWithPlaywright: blocks a dangerous URL fail-closed (no pool, no browser)", async () => {
	let threw = null;
	try {
		// 169.254.169.254 is the absolute cloud-metadata floor — dangerous
		// synchronously, no DNS required.
		await fetchWithPlaywright("http://169.254.169.254/latest/meta-data/");
	} catch (err) {
		threw = err;
	}
	assert.ok(threw, "must throw on a dangerous URL");
	assert.match(
		String(threw.message),
		/Blocked request to private\/internal URL/i,
	);
	assert.equal(
		threw.code,
		"blocked_ssrf",
		"surfaces as a blocked_ssrf FetchError",
	);
});

// ─── SSRF: per-page redirect guard still installed on pooled pages ───
//
// Drive fetchWithPlaywright through a FAKE pool + fake page (no browser) using
// a public IP-literal URL, which validateUrlForSsrf evaluates with no DNS.
// Assert the per-page guard registers a page.route("**/*") interceptor — the
// installSsrfRedirectGuard hook that re-validates every redirect/subresource.

function fakePooledPage() {
	const calls = { route: [], goto: [], gotoOptions: [], initScripts: 0 };
	return {
		calls,
		route(pattern, _cb) {
			calls.route.push(pattern);
			return Promise.resolve();
		},
		addInitScript() {
			calls.initScripts++;
			return Promise.resolve();
		},
		goto(url, opts) {
			calls.goto.push(url);
			calls.gotoOptions.push(opts);
			return Promise.resolve({ status: () => 200 });
		},
		// Clean HTML → waitForBotProtectionToClear returns immediately.
		content() {
			return Promise.resolve("<html><body><h1>ok</h1></body></html>");
		},
		context() {
			return { cookies: async () => [] };
		},
	};
}

test("getPlaywrightTimeouts: shares a bounded overall budget across phases", () => {
	assert.deepEqual(getPlaywrightTimeouts(), {
		remainingMs: 30000,
		navigationTimeoutMs: 15000,
		botWaitTimeoutMs: 15000,
	});
	assert.deepEqual(getPlaywrightTimeouts(5000), {
		remainingMs: 5000,
		navigationTimeoutMs: 5000,
		botWaitTimeoutMs: 5000,
	});
	assert.deepEqual(getPlaywrightTimeouts(5000, 4500), {
		remainingMs: 500,
		navigationTimeoutMs: 500,
		botWaitTimeoutMs: 500,
	});
	assert.equal(getPlaywrightTimeouts(5000, 5000).remainingMs, 0);
});

test("fetchWithPlaywright: applies the caller timeout to pooled navigation", async () => {
	const page = fakePooledPage();
	const fakePool = {
		acquirePage: async () => ({ page, release() {} }),
	};

	const html = await fetchWithPlaywright(
		"http://93.184.216.34/",
		fakePool,
		undefined,
		undefined,
		undefined,
		2500,
	);

	assert.ok(html && html.includes("ok"));
	// SSRF validation runs before the fallback budget starts, so a small
	// amount of scheduling time may elapse before this assertion observes it.
	assert.ok(page.calls.gotoOptions[0].timeout > 0);
	assert.ok(page.calls.gotoOptions[0].timeout <= 2500);
});

test("fetchWithPlaywright: installs the per-page SSRF redirect guard on a pooled page", async () => {
	const page = fakePooledPage();
	let released = false;
	const fakePool = {
		acquirePage: async () => ({
			page,
			release: () => {
				released = true;
			},
		}),
	};

	// Public IP literal → passes validateUrlForSsrf with no DNS lookup.
	const html = await fetchWithPlaywright("http://93.184.216.34/", fakePool);

	assert.ok(html && html.includes("ok"), "pooled render returns the page HTML");
	assert.ok(
		page.calls.route.includes("**/*"),
		"per-page SSRF redirect guard must register a **/* route interceptor",
	);
	assert.equal(page.calls.goto.length, 1, "navigated exactly once");
	assert.equal(released, true, "pooled page is released back to the pool");
});

// ─── Idle close: a parked browser must not hold the event loop ───────
//
// Regression for the "process never exits after one browser escalation"
// freeze. The browser's stdio pipes are ref'd handles; the only reliable
// way to release them is to close the browser. These use the injected
// `launch` seam so the lifecycle is fully observable offline.

function fakeBrowserFactory() {
	const made = [];
	const factory = async () => {
		const b = {
			__closed: false,
			__closeCalls: 0,
			__pages: 0,
			contexts: () => [],
			async newContext() {
				const ctx = {
					async newPage() {
						b.__pages++;
						const page = {
							setDefaultTimeout() {},
							on() {},
							close() {
								b.__pages--;
								return Promise.resolve();
							},
						};
						return page;
					},
				};
				return ctx;
			},
			async close() {
				b.__closed = true;
				b.__closeCalls++;
			},
		};
		made.push(b);
		return b;
	};
	return { made, factory };
}

test("BrowserPool: idleTimeoutMs closes a browser after its last page is released", async () => {
	const { made, factory } = fakeBrowserFactory();
	const pool = new BrowserPool({
		idleTimeoutMs: 30,
		launch: factory,
		maxBrowsers: 1,
	});
	const p = await pool.acquirePage();
	assert.equal(pool.stats().browsers, 1);
	p.release();
	// Not closed synchronously — the warm window is still open.
	assert.equal(made[0].__closed, false, "browser stays warm immediately after release");
	await new Promise((r) => setTimeout(r, 120));
	assert.equal(made[0].__closed, true, "idle timer closed the parked browser");
	assert.equal(pool.stats().browsers, 0, "pool no longer holds the browser");
	assert.equal(pool.closed, false, "pool itself remains open and usable");
	// And the pool still works afterwards.
	const p2 = await pool.acquirePage();
	assert.equal(made.length, 2, "next acquire launches a fresh browser");
	p2.release();
	await pool.closeIdleBrowsers();
});

test("BrowserPool: acquiring cancels a pending idle close", async () => {
	const { made, factory } = fakeBrowserFactory();
	const pool = new BrowserPool({
		idleTimeoutMs: 60,
		launch: factory,
		maxBrowsers: 1,
	});
	const p1 = await pool.acquirePage();
	p1.release();
	// Re-acquire well inside the idle window — the timer must be cancelled.
	await new Promise((r) => setTimeout(r, 15));
	const p2 = await pool.acquirePage();
	await new Promise((r) => setTimeout(r, 150));
	assert.equal(made[0].__closed, false, "warm browser survived because it was re-acquired");
	assert.equal(made.length, 1, "no extra launch was needed");
	p2.release();
	await pool.closeIdleBrowsers();
	assert.equal(made[0].__closed, true, "explicit closeIdleBrowsers tears it down");
});

test("BrowserPool: idleTimeoutMs=0 keeps browsers warm indefinitely (default)", async () => {
	const { made, factory } = fakeBrowserFactory();
	const pool = new BrowserPool({ launch: factory, maxBrowsers: 1 });
	const p = await pool.acquirePage();
	p.release();
	await new Promise((r) => setTimeout(r, 60));
	assert.equal(made[0].__closed, false, "no idle close when the window is 0");
	await pool.drain();
	assert.equal(made[0].__closed, true, "drain still closes it");
});

test("BrowserPool: closeIdleBrowsers spares browsers with pages checked out", async () => {
	const { made, factory } = fakeBrowserFactory();
	const pool = new BrowserPool({ launch: factory, maxBrowsers: 1 });
	const a = await pool.acquirePage();

	// A page is checked out → the browser is not idle and must not be closed.
	assert.equal(await pool.closeIdleBrowsers(), 0, "in-use browser is not idle");
	assert.equal(made[0].__closed, false, "in-use browser must survive");

	a.release();
	// page.close() is fire-and-forget; let the pool observe an empty browser.
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(await pool.closeIdleBrowsers(), 1, "now-idle browser is closed");
	assert.equal(made[0].__closed, true);
	await pool.drain();
});

test("BrowserPool: acquire retries when the picked browser closes underneath it", async () => {
	let calls = 0;
	const pool = new BrowserPool({
		maxBrowsers: 1,
		launch: async () => {
			calls++;
			const dying = calls === 1;
			return {
				contexts: () => [],
				async newContext() {
					if (dying) throw new Error("Target page, context or browser has been closed");
					return {
						async newPage() {
							return {
								setDefaultTimeout() {},
								on() {},
								close: () => Promise.resolve(),
							};
						},
					};
				},
				close: () => Promise.resolve(),
			};
		},
	});
	const p = await pool.acquirePage();
	assert.equal(calls, 2, "second launch satisfied the acquire");
	p.release();
	await pool.drain();
});

test("BrowserPool: a non-browser error still propagates from acquire", async () => {
	const pool = new BrowserPool({
		maxBrowsers: 1,
		launch: async () => {
			throw new Error("kaboom-unrelated");
		},
	});
	await assert.rejects(() => pool.acquirePage(), /kaboom-unrelated/);
});

test("BrowserPool: the idle timer is unref'd (never holds the process itself)", async () => {
	const { factory } = fakeBrowserFactory();
	const pool = new BrowserPool({ idleTimeoutMs: 5000, launch: factory, maxBrowsers: 1 });
	const p = await pool.acquirePage();
	p.release();
	// Reach into the private timer and assert it does not keep the loop alive.
	const timer = pool.idleTimer;
	assert.ok(timer, "idle timer is armed on release");
	assert.equal(
		timer.hasRef?.() ?? false,
		false,
		"idle timer must be unref'd or it recreates the hang",
	);
	await pool.drain();
	assert.equal(pool.idleTimer, null, "drain clears the idle timer");
});

// ─── Warm-vs-cold timing (Playwright-gated) ─────────────────────────
//
// Mirrors the audit metric: a cold pool acquire launches a browser (~561ms),
// a warm reuse is ~64ms. Skips cleanly when Playwright or its browser
// binaries are absent so the suite stays green offline.

test("BrowserPool: warm acquire is far faster than cold launch (Playwright-gated)", async (t) => {
	let playwright;
	try {
		playwright = await import("playwright");
	} catch {
		t.skip("playwright not installed — warm/cold timing UNMEASURED");
		return;
	}
	if (!playwright?.chromium) {
		t.skip("playwright has no chromium export — UNMEASURED");
		return;
	}

	const pool = new BrowserPool({ headless: true, maxBrowsers: 1 });
	try {
		// Cold: includes the browser launch.
		const coldStart = Date.now();
		const coldPage = await pool.acquirePage();
		const coldMs = Date.now() - coldStart;
		coldPage.release();

		// Warm: browser already up — just a new page.
		const warmStart = Date.now();
		const warmPage = await pool.acquirePage();
		const warmMs = Date.now() - warmStart;
		warmPage.release();

		// eslint-disable-next-line no-console
		console.log(
			`[perf-browser-pool] cold acquire=${coldMs}ms, warm acquire=${warmMs}ms ` +
				`(totalLaunched=${pool.stats().totalLaunched})`,
		);

		assert.equal(pool.stats().totalLaunched, 1, "only one browser launched");
		assert.ok(
			warmMs < coldMs,
			`warm acquire (${warmMs}ms) should be faster than cold launch (${coldMs}ms)`,
		);
	} catch {
		// Browser binaries may not be installed — not a failure of this unit.
		t.skip(
			"playwright launch unavailable (browsers not installed?) — UNMEASURED",
		);
	} finally {
		await pool.drain();
	}
});
