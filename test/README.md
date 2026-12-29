# Synod black-box conformance tests

They drive built programs from outside and need nothing of their sources. Run from the folder that holds `package.json`, with Bun, the `version.txt` Blood build of both programs and a `nats-server` on `PATH` (or `NATS_SERVER_BIN=/path/to/nats-server`):

```sh
bun install --frozen-lockfile
SYNOD_GATE_BIN=/absolute/path/to/synod-gate \
SYNOD_HUB_BIN=/absolute/path/to/hub \
bun run test
```

Both variables are required absolute executable paths. Missing values are errors. Each test owns a temporary NATS server, gate, ports, `HOME`, and state directory. `bun run test` gives every file its own `bun test` process, one after another; several such processes at once are fine, `bun test --parallel` is not. Run one file with `bun test test/gate-recovery.test.ts` (with the two variables).

The fake harness is `test/fake-adapter.ts`, passed as an absolute executable through `HUB_ADAPTER`. NATS checks use the `@nats-io` packages in `package.json`. `bun run typecheck` checks the types of the tests.

The scenarios (`SC-<n>`) and the rule ids in the tests and comments (such as `CLI-28`) are the ids of the project's behaviour specification, which is not part of this folder. The opencode plugin has its own test, `plugin/opencode.test.js`, part of `bun run test`.
