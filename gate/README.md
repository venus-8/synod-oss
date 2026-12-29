# synod-gate

This package builds the gate process with Blood and a static nats.c archive.
Set `NATS_DIR` to a target-compatible nats.c install directory containing `include/`
and `lib/libnats_static.a`. Blood accepts FFI paths inside the package, so copy the
headers and archive to ignored `vendor/` before building; nothing is vendored in Git.

`version.blood` holds what `synod-gate --version` and the start line report. It says `dev` in the
tree; only the image build (`../Dockerfile`, build arg `SYNOD_VERSION`) writes a release tag into its
own copy.

```sh
rm -rf vendor && mkdir vendor
cp -a "$NATS_DIR/include" vendor/
cp -a "$NATS_DIR/lib" vendor/
blood pkg lock
blood check
blood lint
nats-server -js -a 127.0.0.1 -p 14223 -sd "/tmp/synod-gate-test-$$" &
nats_pid=$!
trap 'kill "$nats_pid" 2>/dev/null || true' EXIT
sleep 1
blood test
blood build -o synod-gate
```

For x86-64 musl, install a musl nats.c archive and run:
`BLOOD_CC=clang blood build --target x86_64-unknown-linux-musl -o synod-gate`.

For arm64 glibc, install `gcc-aarch64-linux-gnu libc6-dev-arm64-cross`, build nats.c
with `aarch64-linux-gnu-gcc` and `-DNATS_BUILD_WITH_TLS=OFF -DNATS_BUILD_LIB_SHARED=OFF`,
copy that install to `vendor/`, then run:
`BLOOD_CC=clang blood build --target aarch64-unknown-linux-gnu -o synod-gate-arm64`.
The nats.c archive is statically linked; the arm64 executable uses the glibc sysroot.
