#!/bin/sh
# install arco without Node: downloads the arco executable for this machine from the npm registry
# (package @arcocode/<platform>-<arch>), checks it against the registry's checksum, and puts it in
# ~/.local/bin (or $ARCO_INSTALL_DIR). PATH isn't changed; the command to add it is printed.
#   curl -fsSL https://cdn.jsdelivr.net/npm/arcocode/install.sh | sh
#   curl -fsSL https://cdn.jsdelivr.net/npm/arcocode/install.sh | sh -s -- next     (or a version)
set -eu

SCOPE=@arcocode
REGISTRY=${NPM_CONFIG_REGISTRY:-https://registry.npmjs.org}
REGISTRY=${REGISTRY%/}
VERSION=${1:-latest}
DIR=${ARCO_INSTALL_DIR:-$HOME/.local/bin}

fail() {
  echo "arco install: $*" >&2
  exit 1
}
for tool in curl tar od; do command -v "$tool" >/dev/null 2>&1 || fail "needs $tool"; done

case $(uname -s) in
  Darwin) platform=darwin ;;
  Linux) platform=linux ;;
  *) fail "unsupported system $(uname -s) (on Windows: irm https://cdn.jsdelivr.net/npm/arcocode/install.ps1 | iex)" ;;
esac
case $(uname -m) in
  x86_64 | amd64) cpu=x64 ;;
  arm64 | aarch64) cpu=arm64 ;;
  *) fail "unsupported CPU $(uname -m)" ;;
esac
# a shell running under Rosetta on an Apple Silicon Mac still gets the native build.
if [ "$platform" = darwin ] && [ "$cpu" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then cpu=arm64; fi
libc=
if [ "$platform" = linux ] && { [ -f /etc/alpine-release ] || (ldd --version 2>&1 || true) | grep -qi musl; }; then libc=-musl; fi
pkg=$SCOPE/$platform-$cpu$libc

meta=$(curl -fsSL "$REGISTRY/$pkg/$VERSION") || fail "$pkg $VERSION isn't in $REGISTRY"
field() { printf '%s' "$meta" | tr ',{}' '\n\n\n' | sed -n "s/^ *\"$1\" *: *\"\([^\"]*\)\".*/\1/p" | head -n 1; }
version=$(field version)
tarball=$(field tarball)
integrity=$(field integrity)
[ -n "$tarball" ] && [ -n "$integrity" ] || fail "the registry's record for $pkg $VERSION has no download"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM
curl -fsSL "$tarball" -o "$tmp/pkg.tgz" || fail "download failed: $tarball"

# the registry's integrity is sha512 in base64; compare it in hex.
expected=$(printf '%s' "${integrity#sha512-}" | { base64 -d 2>/dev/null || base64 -D; } | od -An -v -tx1 | tr -d ' \n')
if command -v sha512sum >/dev/null 2>&1; then actual=$(sha512sum "$tmp/pkg.tgz" | cut -d ' ' -f 1)
elif command -v shasum >/dev/null 2>&1; then actual=$(shasum -a 512 "$tmp/pkg.tgz" | cut -d ' ' -f 1)
else fail "needs sha512sum or shasum to check the download"; fi
[ "$actual" = "$expected" ] || fail "the download doesn't match the registry's checksum"

tar -xzf "$tmp/pkg.tgz" -C "$tmp" package/bin
mkdir -p "$DIR"
# arco, and arco-hook (what agents' hooks run, beside it) when the package has it.
for f in arco arco-hook; do
  [ -f "$tmp/package/bin/$f" ] || continue
  chmod 755 "$tmp/package/bin/$f"
  mv -f "$tmp/package/bin/$f" "$DIR/$f.new"
  mv -f "$DIR/$f.new" "$DIR/$f"
done
[ -f "$DIR/arco" ] || fail "the package had no arco executable"
echo "installed arco $version to $DIR/arco"

case ":$PATH:" in
  *":$DIR:"*) ;;
  *)
    echo
    echo "$DIR is not on your PATH. To add it:"
    echo "  echo 'export PATH=\"$DIR:\$PATH\"' >> ~/.profile   (or your shell's rc file), then open a new terminal."
    ;;
esac
echo "Next: arco doctor"
echo "Its font and icons (OpenMono Nerd, about 11 MB, for you only): arco font install"
