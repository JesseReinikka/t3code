#!/usr/bin/env bash
# Builds a fork release's SSH runtimes in an Ubuntu container, as upstream's release jobs do:
#   fork/build-runtime.sh <X.Y.Z-combined.N> <public-config.env>
# Run it in a throwaway worktree of the release's `combined` commit: it stamps the package
# manifests with the version. It leaves release-cli/ (archives and SHA256SUMS) plus the stamped
# apps/server/dist and apps/desktop/dist-electron that the Windows patch packs.
set -euo pipefail
VERSION="$1"
PUBLIC_CONFIG="$2"
UPSTREAM_VERSION="${VERSION%-combined.*}"
[ "$UPSTREAM_VERSION" != "$VERSION" ] || { echo "Not a fork release version: $VERSION" >&2; exit 1; }

if [ "${T3_FORK_RUNTIME_CONTAINER:-}" != 1 ]; then
  exec podman run --rm -e T3_FORK_RUNTIME_CONTAINER=1 \
    -v "$(git rev-parse --show-toplevel):/src" -v "$(realpath "$PUBLIC_CONFIG"):/public-config.env:ro" \
    public.ecr.aws/docker/library/ubuntu:24.04 bash /src/fork/build-runtime.sh "$VERSION" /public-config.env
fi

OUT=/src/release-cli
WORK=/work
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl git xz-utils zip unzip patchelf libatomic1 python3 build-essential jq >/dev/null
# Upstream release jobs build with the exact engines.node version; the executables embed it.
NODE_VERSION="$(jq -r .engines.node /src/package.json)"
git config --global --add safe.directory /src

mkdir -p "$WORK" && cd "$WORK"
fetch() { curl -fsSL --retry 5 --retry-all-errors -o "$1" "$2"; }

fetch SHASUMS256.txt "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
fetch "node-v$NODE_VERSION-linux-x64.tar.xz" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz"
grep " node-v$NODE_VERSION-linux-x64.tar.xz\$" SHASUMS256.txt | sha256sum -c -
tar -xJf "node-v$NODE_VERSION-linux-x64.tar.xz" -C /usr/local --strip-components=1
npm install -g --silent "pnpm@$(jq -r .packageManager /src/package.json | cut -d@ -f2)"

# native/ is upstream's, so the archives carry the upstream release's resource monitors.
UP="https://github.com/pingdotgg/t3code/releases/download/v$UPSTREAM_VERSION"
fetch upstream-SHA256SUMS "$UP/SHA256SUMS"
mkdir -p monitor
for key in linux-x64 win32-x64; do
  ext=tar.gz; [ "$key" = win32-x64 ] && ext=zip
  name="t3-$UPSTREAM_VERSION-$key.$ext"
  fetch "$name" "$UP/$name"
  grep " \*\?$name\$" upstream-SHA256SUMS | sed 's/ \*/  /' | sha256sum -c -
  mkdir -p "x-$key"
  if [ "$ext" = zip ]; then unzip -q "$name" -d "x-$key"; else tar -xzf "$name" -C "x-$key"; fi
  # Each archive has one root: t3-<version>-win32-x64 on Windows, unversioned t3-linux-x64 since 0.1.18.
  cp -r "x-$key"/*/resource-monitor/"$key" monitor/
done

cd /src
export PATH="/src/node_modules/.bin:$PATH"
# The official release's public T3 Connect values; upstream's trace sink stays out of fork builds.
set -a; . /public-config.env; set +a
export T3CODE_TELEMETRY_CHANNEL=dev APP_VERSION="$VERSION" T3CODE_DESKTOP_DEV=0
pnpm install --frozen-lockfile --reporter=silent
rm -rf apps/server/dist apps/server/dist-exe apps/web/dist apps/desktop/dist-electron "$OUT"
node scripts/update-release-package-versions.ts "$VERSION"
vp run --no-cache build:desktop:bundle
node scripts/apply-web-brand-assets.ts production apps/server/dist/client

# Each build-exe empties dist-exe, so archive each executable before the next build.
for platform in linux win; do
  if [ "$platform" = linux ]; then
    node apps/server/scripts/cli.ts build-exe --verbose
  else
    node apps/server/scripts/cli.ts build-exe --verbose --target win-x64
  fi
  node scripts/build-cli-archive.ts --platform "$platform" --arch x64 --version "$VERSION" \
    --resource-monitor-dir "$WORK/monitor" --output-dir "$OUT"
done
node scripts/smoke-cli-archive.ts --archive "$OUT/t3-$VERSION-linux-x64.tar.gz" --expect-version "$VERSION"
(cd "$OUT" && sha256sum t3-*.tar.gz t3-*.zip > SHA256SUMS && cat SHA256SUMS)
