# Running and deploying MDviewer

MDviewer is a static, client-side application. Hosting serves the application code, fonts, and
syntax grammars; Markdown documents and generated PDFs stay in the visitor's browser. There is no
conversion backend, database, or document API. The production origin also loads the Pulseboard SDK
(`public/pulseboard.js`), which sends content-free usage data to the owner's collector; it is inert on
every other origin, including previews, Tailscale and local serves (README "Privacy and usage data").

Preparing a versioned release (version bump, changelog, Windows installer, tag) is a separate workflow:
[`RELEASE.md`](RELEASE.md). Merging a release PR to `main` deploys the web app, like any other merge.

## Recommended paths

| Need | Best fit | Cost | Important tradeoff |
| --- | --- | --- | --- |
| Permanent public URL | Cloudflare Pages | Free tier is ample | Anyone with the URL can load the app |
| Private access from your devices | Tailscale Serve | Free Personal plan | This PC and the local server must stay running |
| Temporary public demo | Cloudflare Quick Tunnel | Free | Random URL; development-only, no uptime guarantee |
| Stable authenticated self-hosting | Named Cloudflare Tunnel + Access | Free tier may fit | Requires Cloudflare account/domain configuration |
| Same LAN only | Built-in server on `0.0.0.0` | Free | Plain HTTP; may require a Windows Firewall rule |

The best default is **Cloudflare Pages**. MDviewer does not need a server process, so static hosting
is cheaper, more available, and simpler than keeping this PC online. Use **Tailscale Serve** when the
URL should remain private or when you specifically want this machine to be the host.

## Live production deployment

- Stable URL: **https://mdviewer-c9r.pages.dev/**
- Cloudflare Pages project: `mdviewer`
- Production branch: `main`
- First production deployment: `e3bd9770` from merge commit `7f4eedf`
- Current production deployment: `491cca03` from merge commit
  `88ceb56ea920a593dca1f25a478ec46e6c3207d5` (2026-12-20). This was the first **automatic** deploy:
  the push of #445's merge started
  [run 50666334663](https://github.com/Chris0Jeky/MDviewer/actions/runs/50666334663), whose
  freshness check found `88ceb56` was `main`'s head and uploaded. Immutable URL
  **https://491cca03.mdviewer-c9r.pages.dev/**.
- Previous production deployment / rollback target: `bf04155f` from `51b9758` (2026-10-02) —
  **https://bf04155f.mdviewer-c9r.pages.dev/**, id
  `bf04155f-f343-4f8a-b5cd-9bc78fff2977`. Rollback is available through Pages →
  `mdviewer` → Deployments → All deployments → this target's actions →
  “Rollback to this deployment”; it was not exercised.
- Earlier production deployment: `f97778db` from `df50e7a` —
  **https://f97778db.mdviewer-c9r.pages.dev/**, id `f97778db-22ac-4637-b40c-758ecd96885e`.
- Earlier production deployment: `c3509120` from merge commit `a56b2f5` (2026-09-27,
  performance budget + 250 kB confirm gate on all ingestion paths, Pulseboard
  SDK 3.3.0) —
  immutable URL **https://c3509120.mdviewer-c9r.pages.dev/**
- Earlier production deployments: `f73c4f85` from `b566e23` (2026-09-26),
  `cdc831b1` from `0da2e26` (2026-09-26), `c3dee6ad` from `578590c`
  (2026-09-26), `f353480c` from `4e7d99a` (2026-09-26) and `3378378d` from
  `8a9c942` (2026-08-16, QA-sweep + PWA release).
- Live smoke of `491cca03` (2026-12-20, agent, from a cloud session): the stable and immutable URLs
  return HTTP 200 with the entry title `MDviewer — Markdown to PDF`. The four security headers
  above are present. `/sw.js` and `/manifest.webmanifest` return `max-age=0, must-revalidate`, and
  hashed `/assets/*` are `immutable`. `/pulseboard.js` is byte-identical to `public/pulseboard.js`
  (SHA-256 `da773b93…c4a2c4`), and `/SOURCE.txt` names `88ceb56`. `npm run smoke:egress` passed
  on both URLs: 734 requests, all same-origin, across load, sample pagination, vector export and
  PDF download. That probe needed the fix in this change to run against the current app.
- Previous automated verification: 2026-10-02 — stable/immutable URLs return HTTP 200 with
  bytes matching the qualified directory and the entry title; security headers
  (`Cross-Origin-Opener-Policy: same-origin`, `Referrer-Policy: no-referrer`,
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`) present;
  `/sw.js` and `/manifest.webmanifest` return `max-age=0, must-revalidate`;
  hashed Workbox is immutable. `/pulseboard.js` serves SDK 3.3.1 byte-identical
  to the artifact/lock (SHA-256
  `da773b93631ce3439aeb74446d0018972d9c1e23a05ea7c2d6d895f3a4c4a2c4`);
  `/SOURCE.txt` names the full `51b9758` revision. Stable-site Chromium boot
  rendered 7 sample sheets with zero console/page errors; `npm run smoke:egress` against the
  immutable URL passes (498 requests, all same-origin — the app phones
  nowhere), exercising both export paths. Before direct upload, exact-main Windows
  `agent:check` passed 529 unit tests plus four server tests, typecheck/lint/artifact
  guard; build and all 109 preview Chromium tests passed (one worker, zero retries,
  skips or flakes). All three hosted checks passed in
  [run 37076417364](https://github.com/Chris0Jeky/MDviewer/actions/runs/37076417364).
  The 230-file manifest matched before/after E2E and before cached Wrangler 4.114.0
  uploaded 103 files (126 already uploaded). Hooks and all 14 skills validated.
  Real-browser install, the
  update-toast flow, and the full Beta-bar acceptance remain operator work
  (AI-7 step 5, AI-8).

The current project uses Wrangler direct upload. To publish a new verified `main` build from an
authenticated maintainer machine:

```powershell
npm run build
npm exec --yes wrangler@4.114.0 -- pages deploy dist --project-name mdviewer --branch main
```

`4.114.0` is the exact Wrangler version used and reviewed for the first deployment; upgrade it as a
separate reviewed change. Direct upload does not automatically deploy later Git pushes, and Cloudflare
does not allow an existing Direct Upload project to switch to Git integration. To preserve the current
project and stable URL while automating deployments, use the reviewed workflow below with this pinned
Wrangler version and scoped Cloudflare API-token/account-id secrets. Alternatively, create a new
Git-integrated Pages project and plan the URL or custom-domain migration explicitly.

### Automated deploy (MD1)

`.github/workflows/deploy.yml` is the reviewed CI-compatible direct-upload path. Since the
owner decision of 2026-12-20 it runs on **every push to `main`**, docs-only pushes included. It has no path filter
because a filtered docs push could supersede an app build that then never uploads; a docs
push just uploads the same bytes again. The live job uploads only if its commit is still
`main`'s head when it reaches the upload (`scripts/deploy-is-head.sh`). The queue does not
guarantee order, so an older queued or re-run build skips with a notice and never replaces a
newer one; the newer push's own run deploys. If the guard cannot read `main`'s head, the job
fails and nothing is uploaded. Whether a person must approve is an
environment setting: while `production` has a required reviewer, each upload waits for that
approval (the first automatic deploy did). With none, it uploads straight away. Either way,
check that the run went green and smoke the live URL below. The `production` environment allows
`main` only and holds the Cloudflare credentials as environment secrets. A manual dispatch still works. Live uploads run from `main`; a dry run can verify a reviewed branch
before merge (`gh workflow run deploy.yml --ref <reviewed-branch> -f dry_run=true`). Both paths
use Node 24, install with strict engine checks, run `agent:check`, build once and run the full Chromium E2E suite against that production
bundle. `scripts/deployment-artifact.mjs` records a sorted file/SHA-256 inventory before E2E,
requires `SOURCE.txt` to identify the exact full revision URL, and rechecks the inventory after
E2E. Only a successful gate uploads `dist/` and the manifest as one immutable Actions artifact.

The separate dry and live jobs download that producer's exact artifact ID in the same run;
download digest mismatches fail, and the manifest verifier rejects changed, missing or extra
files and a different source SHA. The manifest stays outside the Pages upload directory.
Neither consumer rebuilds. The dry job references no GitHub environment or Cloudflare secrets,
so it needs no production approval and creates no GitHub deployment. The live job uses
`production`, verifies the downloaded bytes before reading credentials, uploads those bytes
with Wrangler `4.114.0`, and confirms Cloudflare recorded this SHA. The post-deploy live smoke
below still applies to every automated deploy — the workflow uploads; the runbook verifies.

Real dispatch acceptance is required; static tests do not prove hosted job behavior:

Acceptance passed on reviewed head `25d3cca6a84d15824f6d8bfec3fc917c67d29f4e`
in [dry run 37075799089](https://github.com/Chris0Jeky/MDviewer/actions/runs/37075799089):
producer and dry consumer passed, live job skipped, no pending approval and no new
production deployment record. The consumer downloaded the producer's exact artifact
ID `11256367413` (SHA-256
`e6c959cf5abe1169f65505c9492269a3750cd4dda929a0c1c30fb1a64146b031`) and verified
all 230 files and full SOURCE revision. A second dry dispatch,
[37076144920](https://github.com/Chris0Jeky/MDviewer/actions/runs/37076144920), also
passed with live skipped and unchanged records; no live dispatch was made. This
closes #120's dry-path acceptance. (AI-9 stayed open until the first automatic live deploy;
the owner closed it on 2026-12-20.)

1. Dispatch the reviewed branch with `dry_run=true` and record the run URL and actual head SHA.
2. Confirm the build/E2E and dry jobs pass, the live job is skipped, and the downloaded
   artifact ID, file inventory and `SOURCE.txt` identify that run's SHA.
3. Confirm the run has no pending environment approvals and creates no new `production`
   deployment record. A dry run never counts as a live promotion.

One-time operator setup (the credentials gate stays human — never commit these):

1. Cloudflare dashboard → Manage Account → API tokens → Create Token with Account /
   Cloudflare Pages / Edit on this account only (the **Edit Cloudflare Workers**
   template also works for Wrangler Pages uploads — prefer the narrower custom
   token).
2. Repository → Settings → Environments → New environment `production` (or open
   the one the first dry run auto-created), then:
   - Deployment branches and tags → Selected branches → add `main` only. This is the
     real branch control: a dispatch runs the workflow file from its own ref, so the
     in-workflow "Refuse non-main refs" step can be edited away on any branch. It
     binds only while `main` itself stays protected (merge protection, AI-5): a
     workflow pushed straight to `main` passes the policy.
   - Required reviewers → **none** for automatic deploys (owner decision 2026-12-20). With a
     reviewer set, every merge to `main` waits for that person's approval before it goes live.
     Add yourself back to restore that promotion gate. The separate dry job uses no
     environment and never waits.
   - Environment secrets → add `CLOUDFLARE_API_TOKEN` (the token) and
     `CLOUDFLARE_ACCOUNT_ID` (Manage Account → Account ID). Keep them out of
     repository secrets: those are readable by a workflow on any branch, which the
     two controls above do not cover.
3. Prove the dry path above (no secrets needed), then let a merge to `main` deploy and run the
   live smoke. This setup is done: the first automatic upload (`491cca03`, 2026-12-20) passed
   the live smoke and the owner closed AI-9 the same day, with no required reviewer. The
   established authenticated-maintainer direct-upload fallback above remains available for an
   approved, verified build.

Upgrade the pinned Wrangler as a single reviewed change spanning the workflow and
this runbook. Keep the direct-upload notes below: they remain the fallback when
Actions is unavailable.

Confirm what is actually live rather than inferring it from GitHub:

```powershell
npm exec --yes wrangler@4.114.0 -- pages deployment list --project-name mdviewer --json
```

After a deployment, smoke both the stable and immutable URLs, inspect the entry title and hashed
asset response, and confirm the `_headers` policy. Do not record Wrangler tokens or Cloudflare account
identifiers in the repository.

Run the live egress probe against the immutable URL and record its verdict in the deploy record:

```powershell
npm run smoke:egress -- https://<deployment-id>.mdviewer-c9r.pages.dev/
```

It renders the sample, runs both export paths, and fails on any request outside the page origin —
proof the app itself phones nowhere. (The SDK is inert under automation by design, so the probe
observes the app alone.) In CI, `tests/pulse-egress.test.ts` executes the vendored SDK in isolated
jsdom realms at the registered HTTPS origin. Automation, GPC and DNT must suppress all observed
egress after explicit opt-in, event calls, queued timers and lifecycle flushes. A control without
privacy signals must send the region hint and both event lanes only to the collector. The test
intercepts fetch, beacon, XHR, WebSocket/EventSource, worker/importScripts and resource-element
destinations, supplies synthetic responses, and refuses any resource request that bypasses its
interceptor. Element `innerHTML`, `outerHTML` and `insertAdjacentHTML` hooks inspect parsed
resource attributes synchronously, including detached subtrees and images that jsdom does not
load. DOM observation also inspects inserted/removed nodes and changed attributes. CSS
background URLs, navigation, dynamic imports and other parsing APIs remain outside these
behavioral observers. Guard inversions and synthetic alternate sinks are exercised in memory
to verify that these assertions detect regressions; no fixture contacts a live service. Static
source allow-lists supplement this behavior coverage. The `/pulseboard.js` byte-identity check below
extends the checked artifact identity to the served bytes; jsdom does not replace the live
browser probe or the manual Beta-bar acceptance gate.

Building from a downloaded source archive (no `.git`) is supported: `npm run build`
still produces a distribution, and `dist/SOURCE.txt` says so honestly. Such a tree
carries no revision on its own, so whoever produced the archive can identify it with
`MDVIEWER_SOURCE_ID` (a release tag or an archive checksum), which the notice then
names verbatim. Inside a Git checkout the variable is ignored — exact HEAD is the
stronger claim.

## Offline support and installability

MDviewer ships a Workbox-generated service worker (`vite-plugin-pwa`, `generateSW` mode) and a
web-app manifest. `dist/sw.js`, `dist/workbox-<hash>.js`, and `dist/manifest.webmanifest` are
build artifacts — nothing to configure at deploy time.

- The precache is deliberately the **whole** application (~371 entries, ~14 MiB): every lazy
  chunk (Paged.js, Mermaid 13, jsPDF/html2canvas-pro, Shiki
  grammars and engine), the KaTeX `woff2` fonts, and the PDFium `wasm` engine (~4.4 MiB,
  fetched by `src/pdf/engine.ts` when a PDF first opens) — the `.wasm` glob and the 8 MiB
  per-file precache limit exist so Workbox does not silently drop it. This is what makes
  Print / Download / math / opening a PDF genuinely work offline instead of only *appearing*
  to work until the first export. A first visit to either web entry (`/` or `/desktop.html`;
  both register the worker, the shell through `src/desktop/pwa.ts` in the web build only)
  downloads the precache in the background.
- Updates use **prompt, not auto-update**: after a deploy, an already-open session shows a
  "new version available" toast and reloads only when the user accepts. Returning users can be
  one deploy behind until they do.
- The manifest declares `standalone`, `start_url: "/"`, and 192/512/maskable icons, so the app
  is installable from Chrome/Edge and via iOS "Add to Home Screen".
- `public/_headers` serves `/sw.js` and `/manifest.webmanifest` with
  `max-age=0, must-revalidate` (a stale `sw.js` would pin users to an old precache and hide the
  update prompt) and the hashed `/workbox-*.js` as immutable. After each deploy, smoke-check
  those `Cache-Control` values along with the existing header checks.
- Brand assets (favicon, manifest icons, OG card) regenerate from the single source
  `public/favicon.svg` via `node scripts/generate-icons.mjs` (uses the pinned Playwright
  Chromium; no extra dependency).
- Offline proof lives in `tests/e2e/offline.spec.ts` and only runs against the production
  bundle: `npm run build`, then
  `E2E_TARGET=preview npx playwright test tests/e2e/offline.spec.ts`.

## One command or one click on this PC

Install Node.js 24.15.0 or newer within the 24.x line (or Node 26+), clone the repository, then run:

```powershell
npm install
npm start
```

`npm start` makes a fresh production build, serves it at `http://127.0.0.1:4173`, and opens the
default browser. On Windows, double-click **Start MDviewer.cmd** for the same result. The server binds
to loopback by default, so other machines cannot reach it accidentally.

To serve an already-built `dist/` without rebuilding:

```powershell
npm run serve
```

Options are available after `--`, for example `npm run serve -- --port 8080 --open`. Stop the server
with Ctrl+C or by closing its terminal.

## Permanent public URL: Cloudflare Pages and automation choices

Cloudflare's Vite guide uses exactly this repository's build contract: `npm run build` and output
directory `dist`. A newly created Git-connected Pages project can rebuild after pushes. The current
`mdviewer` project was created by Wrangler direct upload and cannot be converted in place.

1. Push the branch you want to publish to GitHub.
2. In Cloudflare: **Workers & Pages → Create application → Pages → Import an existing Git repository**.
3. Select this repository and set:
   - Production branch: `main`
   - Build command: `npm run build`
   - Build output directory: `dist`
   - Node version: `22` (set `NODE_VERSION=22` if the build UI does not infer it)
4. Deploy, test the `*.pages.dev` URL, and optionally attach a custom domain.

The free-plan limits currently include 500 builds/month, 20,000 files, and 25 MiB per file. The
MDviewer build is comfortably below those file-count and per-file limits. The committed `_headers`
file supplies baseline browser security and long-lived caching for hashed assets. Production source
maps are disabled; set `SOURCE_MAPS=true` only for a deliberate debugging build.

Official references: [Cloudflare Pages Vite deployment](https://developers.cloudflare.com/pages/framework-guides/deploy-a-vite3-project/),
[Direct Upload limitations](https://developers.cloudflare.com/pages/get-started/direct-upload/),
and [Cloudflare Pages limits](https://developers.cloudflare.com/pages/platform/limits/).

## Private access from anywhere: Tailscale Serve

Install Tailscale on this PC and each device that should access MDviewer, sign them into the same
tailnet, then use two terminals:

```powershell
# Terminal 1
npm start

# Terminal 2
tailscale serve --bg 4173
tailscale serve status
```

Tailscale supplies an HTTPS URL and proxies it to the loopback-only MDviewer server. Its Personal
plan currently permits six free users. The app is reachable only according to the tailnet's access
rules; it is not placed on the public Internet.

To remove the endpoint:

```powershell
tailscale serve reset
```

Official references: [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) and
[free Personal plan](https://tailscale.com/docs/account/manage-plans/free-plans-discounts).

## Temporary public link from this PC: Cloudflare Quick Tunnel

Install `cloudflared`, start MDviewer, then open a second terminal:

```powershell
# Terminal 1
npm start

# Terminal 2
cloudflared tunnel --url http://localhost:4173
```

The second command prints a random `trycloudflare.com` URL. Anyone with it can load the application,
so treat it as public and stop `cloudflared` after the demo. Cloudflare explicitly describes Quick
Tunnels as testing/development only, with no uptime guarantee and a 200 in-flight-request limit.

Official reference: [Cloudflare Quick Tunnels](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/).

For a stable URL hosted by this PC, create a named Cloudflare Tunnel and put Cloudflare Access in
front of it. Access acts as an identity-aware proxy and can require email one-time PIN or an identity
provider before forwarding a request. See [Cloudflare Access for self-hosted apps](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/).

## Same-network access

```powershell
npm start -- --host 0.0.0.0 --port 4173
```

Then visit `http://<this-pc-ip>:4173` from the other device. This deliberately exposes the server on
the local network and uses unencrypted HTTP. Prefer Tailscale for regular use; do not forward this
port from the router to the Internet.

## What “called remotely” means today

The remote product is the browser application: open its URL, load Markdown locally, and export the
PDF locally. There is intentionally no HTTP endpoint such as `POST /convert`, because implementing
one would upload documents to a browser-automation worker and change the privacy, security, cost,
font, and pagination model. If automation becomes a requirement, build it as a separately named
service with authentication, upload limits, isolated Chromium jobs, cleanup guarantees, and explicit
privacy language rather than silently turning this local-first app into a document-processing server.
