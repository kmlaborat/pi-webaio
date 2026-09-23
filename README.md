<!-- markdownlint-disable MD041 -->

![pi-webaio](banner.png)

# pi-webaio

All-in-one web access tools for [pi](https://pi.dev): search, fetch, crawl,
extract, map, cache, chunk, and render web content for AI agents.

## Fork Note

This repository is a fork of
[apmantza/pi-webaio](https://github.com/apmantza/pi-webaio). It carries a
small set of local fixes — each documented below — and is not a divergence
in scope.

### Fix 1 — CJK display-width crash in the fallback TUI

Searching or fetching results containing long CJK or other wide-character
text could crash the pi TUI with:

```text
Rendered line 0 exceeds terminal width (65 > 60).
```

pi-tui enforces a hard invariant: every line a component renders must fit
the requested terminal width, and it throws when a line does not.

### Root cause

The fallback TUI renderers measured that width with JavaScript's
`String.length`, which counts UTF-16 code units. For CJK and other wide
characters a single character is one code unit but occupies two terminal
columns, so `String.length` is not the display width:

```text
input:  aio-webfetch https://ja.wikipedia.org/wiki/日本語のページタイトル
        String.length       = 54
        display columns     = 65
        terminal width      = 60

        54 > 60  →  false  →  no truncation performed
                         →  a 65-column line is handed to pi-tui
                         →  pi-tui throws
```

The guard passed, so the text was never truncated at all. This surfaced on
the first tool call of a session because `renderCall` runs through the lazy
fallback path before the full runtime renderer is loaded.

### The fix

A dependency-free display-column helper was added at
`src/display-width.ts`:

- `displayWidth(text)` — estimated terminal display width in columns
- `truncateToDisplayWidth(text, width, ellipsis?)` — truncate to a column
  budget

The two fallback renderers that returned raw `string[]` — `fallbackComponent`
in `src/tools/lazy.ts` and `FallbackText.render` in `src/tools/tui-compat.ts`
— now truncate with that helper instead of `.length`. The invariant the fix
establishes is:

```text
displayWidth(truncateToDisplayWidth(s, width)) <= width
```

The fix corrects the measurement unit. It does not catch or swallow the
exception; the fallback renderer itself now satisfies the width invariant
before any line reaches pi-tui.

The helper is a **safe, conservative estimate**, not a complete Unicode
width implementation, and it is deliberately not claimed to match
`pi-tui`'s `visibleWidth()` exactly. Known differences all err wide, which
is the safe direction (`displayWidth(s) >= visibleWidth(s)`): combining
marks count as one column, ZWJ emoji clusters are counted as the sum of
their parts, and narrow scripts above U+2E80 count as two columns.
Over-truncation is cosmetic; under-counting crashes the host.

### Scope

The change is limited to the fallback rendering paths that could emit an
over-width line. Every other `render()` in the codebase delegates to
`Text` or `Markdown`, which wrap, so those paths cannot overflow and were
left alone.

This fork deliberately does **not** undertake a general Unicode migration of
`.length` or `.slice()` usage. Those sites may still have CJK display-quality
issues; they are cosmetic, not crash-causing, and are out of scope here.

### Fix 2 — Windows: per-user Chrome installs were not found

**The bug.** On Windows the Google lane (CDP search, AI summarization)
failed with:

```text
Chrome not found. Set CHROME_PATH env var.
```

even when Chrome was installed.

**Root cause.** Both discovery sites listed only the machine-wide install
directories:

| Site | Candidates checked |
| --- | --- |
| `bin/launch.mjs` → `findChrome()` | `C:\Program Files\…`, `C:\Program Files (x86)\…` |
| `scripts/diagnose-backends.mjs` → `findChromeBinary()` | the same list, duplicated |

Chrome installed **without administrator rights** — the normal case on a
locked-down corporate machine, and what Chrome's own installer falls back
to when it cannot write to `Program Files` — lands under `%LOCALAPPDATA%`
instead:

```text
%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe
```

That path was never probed, so a perfectly good browser was reported as
missing and the Google lane degraded to the legacy path or failed outright.

**The fix.** The candidate list now lives in one module,
`bin/chrome-candidates.mjs`, and both callers go through it:

- `chromeCandidatePaths(platform, env)` — the ordered candidate list
- `findChromeBinary({ platform, env, existsSync })` — existence-checked
  resolution with the `CHROME_PATH` override

Windows precedence, highest first:

1. `CHROME_PATH` — explicit override
2. `C:\Program Files\Google\Chrome\Application\chrome.exe`
3. `C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`
4. `%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe` ← added

Machine-wide wins over per-user so a managed deployment is never overridden
by a user-level copy. The two entry points treat `CHROME_PATH` differently
on purpose: `bin/launch.mjs` honors it verbatim, without an existence
check, so a misconfigured path fails with Chrome's own error rather than
silently launching a different browser; the doctor checks existence, because
a dangling `CHROME_PATH` must not be reported as a usable binary.

**No setup required.** A Chrome installed either way is found automatically.
Set `CHROME_PATH` only for a non-standard location — a portable copy,
Chrome for Testing, or a second install you want to pin.

**Verify it.**

```bash
npm run diagnose:backends
```

prints the resolved Chrome path and the CDP asset status. To exercise the
launcher directly:

```bash
node bin/launch.mjs           # starts headless Chrome on port 9222
node bin/launch.mjs --status  # "Running — pid <n>, port 9222"
node bin/launch.mjs --kill    # stop it again
```

**Test coverage.** `tests/diagnose-backends.test.mjs` pins the per-user
lookup, machine-over-per-user precedence, the `CHROME_PATH` override, the
missing-`LOCALAPPDATA` case, and a drift guard asserting that
`bin/launch.mjs` carries no candidate list of its own.

### Fix 3 — Windows: test-suite portability

Three things failed on Windows for reasons unrelated to product behavior.
All are fixed so the whole suite is green on a Windows box.

- `tests/webresearch-outdir.test.mjs` asserted a literal
  `/^\/tmp\/research-owned-elsewhere$/`. A POSIX-style `/tmp` path is
  absolute on Windows too, but it resolves against the current drive
  (`C:\tmp\…`), so the assertion failed for the wrong reason. The expected
  value is now derived from `path.resolve`, and the test additionally
  asserts that an absolute `outDir` is never redirected under
  `.pi/webaio-research/`.
- `tests/google-ai-broker.test.mjs` asserted that the CDP broker is the
  default path while letting the broker launch a real Chrome, because only
  `connectBroker` was injected. The broker starts Chrome *before* it
  reaches the connector, so the test failed on any machine without a
  browser. It now injects an `ensureChrome` stub, matching the pattern the
  neighbouring tests already use, so the routing assertion no longer
  depends on a browser being installed.
- `npm run test:webfetch-package` could not run at all. It shells out to
  npm with `execFileSync`, and Node refuses to spawn a `.cmd`/`.bat`
  without `shell: true`:

  ```text
  Error: spawnSync npm.cmd EINVAL
    syscall: 'spawnSync npm.cmd'
  ```

  The script's `run()` helper now enables the shell only for
  `.cmd`/`.bat` commands. Every argument that reaches it is a fixed
  literal or a path the script created itself, so no untrusted input
  reaches the command line.

### Fix 4 — Windows: process hangs forever after one browser escalation

**The bug.** A process that escalated to the Playwright fallback exactly
once never exited. `aio-webfetch` returned its result normally, the tool
call looked complete, and then the Node process just sat there — no output,
no exit, no timeout. In an agent session this reads as a freeze mid-task.

**Root cause.** The shared browser pool keeps its browser warm on purpose
(a cold launch costs ~1s). But the browser's stdio pipes are *ref'd*
event-loop handles, so a parked warm browser holds the loop open forever.
The cleanup that was supposed to handle this lives in `src/fetch.ts`:

```ts
process.once("exit", () => {
    if (_sharedPool) _sharedPool.drain().catch(() => {});
});
```

That is circular: `exit` only fires once the loop has already drained, and
the parked browser is precisely what prevents the drain. `closeSharedBrowserPool()`
is the reliable hook, but nothing calls it from a one-shot process.

**The fix.** `BrowserPool` gained an `idleTimeoutMs` option. When the last
page of a browser is released, the pool arms an **unref'd** timer; when it
fires, every browser with no pages checked out is closed. The pool itself
stays open — the next `acquirePage()` just launches fresh. `acquirePage()`
cancels the pending close, so a busy pool never tears itself down.

The shared pool now defaults to a 5-second warm window
(`PI_WEBAIO_SHARED_BROWSER_IDLE_MS`, `0` disables it). A one-shot process
exits on its own ~5s after its last browser-backed fetch; a long-lived host
can raise the window to keep browsers warm indefinitely.

Two notes on why the obvious alternatives were rejected:

- **`ref()`/`unref()` the browser process.** Not available. Playwright's
  client `Browser` has no `process()` method in this version (the types
  declare it; the implementation does not provide it), so there is no
  handle to rewire.
- **Unref unconditionally while idle.** Would let the process exit in the
  middle of a pending navigation and silently truncate the fetch. The
  close-on-idle approach keeps the navigation window fully ref'd.

**Test coverage.** `tests/perf-browser-pool.test.mjs` covers the idle
close, the acquire-cancels-close path, and that the timer is unref'd. The
regression that motivated this is visible in `tests/github-check.test.mjs`:
before the fix that suite never terminated (killed at a 300s timeout); it
now completes in ~7s with exit code 0.

### Upstream relationship

These fixes are maintained locally on the fork and are not intended as pull
requests. They are documented here so that the diff — what was broken, why
it was broken, and what was changed — is legible to anyone reading it
later, including upstream.


## What It Does

pi-webaio registers eight pi tools:

- `aio-websearch` — search DuckDuckGo, Brave, Yahoo, Bing, **TinyFish**, **FireCrawl Keyless**, and **Parallel** in parallel, with default Google (via a local CDP broker) and an opt-in Reddit CDP companion (`reddit: true`, requires Chrome). Returns in ~2.9s with live per-provider TUI progress (spinner rows, result counts with latency, an elapsed-vs-target bar) and a stable final view showing every engine's count and timing
- `aio-webfetch` — fetch one or many URLs into markdown or structured formats, with an opt-in heading outline, query-focused answer mode, and multi-source cited answers
- `aio-webcontent` — retrieve cached content by URL (with opt-in section-level diff)
- `aio-webresult` — retrieve cached results by response ID
- `aio-webmap` — discover site pages or map GitHub repositories without fetching
- `aio-webpull` — crawl/pull sites into local markdown files
- `aio-webquery` — BM25 search over a locally-pulled corpus (offline, no re-fetching)
- `aio-webresearch` — single-round research bundle: search → rank → fetch → cited evidence bundle on disk

It includes anti-bot TLS fingerprinting, browser fallback, 21 API-first
extractors (GitHub, YouTube, npm/PyPI and other package registries, Context7,
DeepWiki, and more), RAG chunking, TUI progress rendering, phase-aware errors,
opt-in paywall bypass support, and **keyless providers** (FireCrawl) and **API-key providers** (TinyFish, Parallel) that work
without API keys.

### Extra Providers

**FireCrawl Keyless** (free, 1k credits/month, **no API key needed**):

- Search: works out of the box as a search provider
- Fetch: `firecrawl: true` on `aio-webfetch` — delegates to FireCrawl Scrape API

**TinyFish** (free, requires API key in `~/.piwebaio/config` or `~/.piwebaio/.env`):

- Search: unlimited free search results
- Fetch: `tinyfish: true` on `aio-webfetch` — delegates to TinyFish Fetch API

Both providers run in parallel with the HTTP engines during search.
For fetch, the recommended chain is FireCrawl → TinyFish → normal pipeline.

Google Search uses the local CDP broker by default (faster cold start, tighter
p95, 100% Google success under concurrency — see `speed.md`). Google ignores the
deprecated `num` param and renders ~8–10 organic results per SERP page, so the
broker **paginates through `?start=10`, `?start=20`, …** (the same mechanism
Google's own "Next" links use), merging and URL-deduping pages up to `max` until
the lane is satisfied, the SERP runs out of new organics, or the lane budget is
exhausted. The Google lane carries a hard 3-second cap measured from when its
search starts, so it never gates the tool's 7-second overall deadline — even on
a full multi-page pagination. If a page-2+ navigation or extraction fails, the
lane degrades gracefully to the results it had already collected and annotates
`googleStatus` accordingly (e.g. `ok (an extra SERP page failed…)`); a total
fresh failure still surfaces as an error. Set `PI_WEBAIO_CDP_BROKER=0` to force
the legacy extractor.
The manual, live-only benchmark is `npm run bench:google-cdp -- --live
--query "..." --samples 3`. It reports total/startup measurements; detailed CDP
phase timings are not yet instrumented, and no speedup is inferred.

For the **full public tool path** (HTTP engines + Google + Reddit under the
response target), use `scripts/bench-full-search.mjs`:

```bash
node --experimental-strip-types scripts/bench-full-search.mjs broker 10 3000 "query"
```

`<legacy|broker>` picks the Google path; sample 1 measures cold start and
samples 2–n are warm; the third argument is inter-sample spacing in ms. On the
2.9s response-target path the tool returns at the budget by design — recent
runs: p50 ≈ 2.90s both modes, HTTP success 10/10 (see `speed.md` for full
tables and environment caveats).

## Install

```bash
pi install npm:pi-webaio
```

Or from git:

```bash
pi install git:github.com/apmantza/pi-webaio
```

## Static Fetch API

Use `pi-webaio/webfetch` when an integration needs local extraction without
registering the eight `aio-*` tools:

```js
import { fetch } from "pi-webaio/webfetch";

const abortController = new AbortController();
const result = await fetch("https://example.com/article", {
  format: "markdown",
  maxChars: 50_000,
  signal: abortController.signal,
});

if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
console.log(result.content);
```

The entrypoint uses `wreq-js` TLS fingerprinting and local Defuddle extraction.
It does not start a browser, call a remote reader, register pi tools, or write a
content cache. HTTP and literal client-side redirects are followed manually.
For direct requests, each destination is checked by the public-network guard
and pinned into the `wreq-js` transport before connection. Cross-origin
redirects retain only `Accept`, `Accept-Language`, and `User-Agent` from the
request headers.

The default call budget is 15 seconds, including bounded cleanup. The call can
download up to 10 MiB across all retry attempts and redirect responses, then
return up to 50,000 characters. It follows at most ten redirects and retries a
failed hop at most twice. The input cap cannot exceed 10 MiB.

Header names and values are validated before a request. Transport-controlled
framing headers such as `Host` and `Content-Length` are rejected.

### Errors

A failed call returns `{ ok: false, error }` rather than throwing. The error
uses pi-webaio's single shared taxonomy — the same `FetchErrorCode`,
`FetchPhase`, and `FetchErrorCategory` the `aio-*` tools and the MCP server
report — so one `switch` over codes works on every surface:

```js
if (!result.ok) {
  const { code, phase, category, retryable, statusCode } = result.error;
  // e.g. "parse_error" / "processing" / "processing" / false
}
```

`retryable` defaults from the shared retry matrix, so it means "a later call
may succeed" — not "this call will be retried" (retries within a single call
are governed by `maxRetries`). Corrupt or undecodable content reports
`parse_error` at phase `processing` and is never marked retryable.

`format` accepts `markdown`, `html`, `text`, `json`, or `raw`. `html` requires
an HTML response and returns Defuddle's cleaned HTML. `json` requires a JSON
response and returns pretty-printed JSON text. `text` removes markup from HTML
and XML. `raw` returns the decoded textual response before extraction; binary
responses are rejected. HTML extraction accepts `removeImages` and
`includeReplies`.

A configured proxy is checked and pinned before connection. HTTP(S) forward
proxies and `socks5h` proxies can resolve the target independently, so target
pinning cannot be enforced through those modes. Use them only with a proxy
whose destination policy you trust. Successful results report
`targetPinning: "proxy-dependent"` when a proxy is configured.

## Documentation

- [Features](docs/features.md) — overview, extraction pipeline, GitHub/YouTube
  handling, output formats, chunking, errors, and search ranking
- [Custom vertical extractors](docs/custom-verticals.md) — add your own site
  extractors (company wikis, niche sites) without forking
- [Usage guide](docs/usage.md) — common pi prompts and examples
- [Tools reference](docs/tools.md) — tool names, parameters, and defaults
- [Architecture](docs/architecture.md) — build, TUI rendering, FetchError system,
  CI, and security notes
- [Fork workflow](docs/fork-workflow.md) — keeping this fork in sync with
  upstream without diverging history
- [MCP server](docs/mcp.md) — use the tools from Claude Code, Claude Desktop,
  and other MCP clients without pi (`npx -y pi-webaio-mcp`)

## Contributing

We especially welcome contributors for new vertical extractors, search engines,
site-specific fetch fixes, anti-bot/paywall resilience, and docs. See
[`CONTRIBUTING.md`](CONTRIBUTING.md) for setup, testing, and contribution
checklists.

## Contributors

Thanks goes to these wonderful people:

<!-- ALL-CONTRIBUTORS-LIST:START - Do not remove or modify this section -->
<!-- prettier-ignore-start -->
<!-- markdownlint-disable -->
<table>
<tbody>
<tr>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/apmantza"><img src="https://avatars.githubusercontent.com/u/247365598?v=4" width="100px;" alt=""/><br /><sub><b>Apostolos Mantzaris</b></sub></a><br /><a href="#code-apmantza" title="Code">💻</a> <a href="#doc-apmantza" title="Documentation">📖</a> <a href="#ideas-apmantza" title="Ideas & Planning">🤔</a> <a href="#maintenance-apmantza" title="Maintenance">🚧</a> <a href="#review-apmantza" title="Reviewed Pull Requests">👀</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/ptbsare"><img src="https://avatars.githubusercontent.com/u/3147576?v=4" width="100px;" alt=""/><br /><sub><b>ptbsare</b></sub></a><br /><a href="#code-ptbsare" title="Code">💻</a> <a href="#bug-ptbsare" title="Bug reports">🐛</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/jacksenechal"><img src="https://avatars.githubusercontent.com/u/87883?v=4" width="100px;" alt=""/><br /><sub><b>Jack Senechal</b></sub></a><br /><a href="#code-jacksenechal" title="Code">💻</a></td>
      <td align="center" valign="top" width="14.28%"><a href="https://github.com/apps/dependabot"><img src="https://avatars.githubusercontent.com/in/29110?v=4" width="100px;" alt=""/><br /><sub><b>Dependabot</b></sub></a><br /><a href="#maintenance-dependabot[bot]" title="Maintenance">🚧</a></td>
    </tr>
</tbody>
</table>

<!-- markdownlint-restore -->
<!-- prettier-ignore-end -->
<!-- ALL-CONTRIBUTORS-LIST:END -->

If you land a pull request or report an issue that gets fixed, we'll add you here.

## License

pi-webaio is released under the [MIT License](LICENSE).
