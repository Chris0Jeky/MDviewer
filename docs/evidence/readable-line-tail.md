# Opening long text and source files: bounded line previews

Candidate against `6fc3a7ac495421cb200c7d24caef8b286f380c7b`. The reader already displayed
only 20,000 lines by default. It nevertheless split the **entire** file into strings before
discarding the tail. The candidate counts every delimiter in one scan, normalizes only the
visible prefix, and counts ASCII bytes without allocating an encoded copy. Counts and escaping,
literal blank lines, the existing empty-file conventions, and the source used by Edit stay intact.

## Local measurements

Synthetic `"note\n"` repeated two million times (10,000,000 ASCII bytes). Public `toReadable` for
`.log` and `.py`; actual default limit, not a smaller benchmark-only limit. Linux x86-64, Node
24.24.0, 192 MiB V8 old-space limit, five fresh processes per revision and format with alternating
revision order. Values are medians; peak RSS covers the entire child, not just JS allocations.

| Format | Base conversion | Candidate conversion | Base peak RSS | Candidate peak RSS |
|---|---:|---:|---:|---:|
| Plain text (.log) | 778.0 ms | 129.4 ms | 291,464 KiB | 76,008 KiB |
| Code (.py) | 724.0 ms | 113.4 ms | 201,204 KiB | 73,936 KiB |

- At 48 MiB old-space, base aborted on both inputs; the candidate completed both. That limit is
  **not** a process RSS limit. All completed samples reported 20,000 of 2,000,000 lines and identical
  Markdown on each revision. SHA-256 (log): `5deeb5ac495aa1445470addaa1187d30c1038d12f9143b32c91e93163f218292`;
  code: `b627e04d2ce6ecb07e3e0ae00658c69826eb9f35b8179cc0d3b4a4afeb6792c1`.
- The environment was shared; candidate code timings ranged from 76.8 to 331.0 ms.
  These are conversion measurements, **not** open-to-paint times, a browser memory limit,
  Windows-native measurements, or a promise about arbitrary files. Input strings are still held;
  an individual long visible line and an explicit “Show all” may still cost significant memory.
- Production Chromium browser-host smoke: open a `.log` through the app's Open command, verify
  the actual 20,000/20,001 cutoff, use Show all to reveal a unique suffix, then open Edit and
  compare the entire text. No native Windows or Firefox qualification inferred.

## Reproduce locally

On each checkout, install from its lockfile and run the same probe from the repository root.
For the baseline, copy **only the probe script** from this candidate; leave the reader unchanged.

```sh
node scripts/bench-readable-line-tail.mjs
# POSIX shell: this intentionally reproduces a child out-of-memory error on the baseline.
(ulimit -c 0; MDV_LINE_HEAP_MB=48 MDV_LINE_SAMPLES=1 node scripts/bench-readable-line-tail.mjs)
npm test -- tests/data-line-prefix.test.ts tests/data-code-diff.test.ts tests/data.test.ts
npm run webhost:build
npm run webhost:test -- --project=webhost-chromium tests/webhost-e2e/readable-line-tail.spec.ts
```

The probe is opt-in, uses synthetic text only, builds locally using the existing Vite dependency,
and removes its own temporary bundle. Timings do not gate CI. No dependencies or workflow changes.
