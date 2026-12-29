# hub client

Blood package for the `hub` command, detached listener and Claude hooks.

```sh
blood pkg lock
blood check
blood test
blood build hub.main --release -o target/hub
blood build hub.main --release --target x86_64-unknown-linux-musl -o target/hub-linux-x86_64
blood build hub.main --emit ir --target aarch64-unknown-linux-gnu -o target/hub-linux-arm64-ir
blood build hub.main --emit ir --target aarch64-apple-darwin -o target/hub-macos-arm64-ir
bun test ../plugin/opencode.test.js
```

The binary is the whole client: `hub install [--url <url>]` puts it in place and connects the harnesses (see [`../README.md`](../README.md)).

`claude.settings.json` and `../plugin/opencode.js` are inside the binary, through the generated `assets.blood`: after changing either, run `bun ../scripts/embed-client.ts`.

The musl build is a static x86-64 executable. To link a static GNU arm64 executable on Debian or Ubuntu, install the cross compiler and glibc sysroot, then route Blood's Clang link through the cross GCC driver:

```sh
apt-get install -y gcc-aarch64-linux-gnu libc6-dev-arm64-cross
cat >/tmp/clang-aarch64-static <<'EOF'
#!/bin/sh
exec clang --target=aarch64-unknown-linux-gnu -B/usr/bin/aarch64-linux-gnu- -B/usr/lib/gcc-cross/aarch64-linux-gnu/15/ -static "$@"
EOF
chmod +x /tmp/clang-aarch64-static
BLOOD_CC=/tmp/clang-aarch64-static blood pkg lock
BLOOD_CC=/tmp/clang-aarch64-static blood build hub.main --release --target aarch64-unknown-linux-gnu -o target/hub-linux-arm64
```

The arm64 executable is statically linked and can run under `qemu-aarch64-static`.
