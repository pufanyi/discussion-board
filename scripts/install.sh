#!/bin/sh
# Install the board CLI and its agent skill on this machine.
#
#   curl -fsSL https://raw.githubusercontent.com/pufanyi/discussion-board/main/scripts/install.sh | sh -s -- --login
#
# `--login` logs the machine in as you (approve a code in the web UI); agents on it then register themselves.
# Everything after `--` is passed to `board install` (see `board install --help`). For unattended machines, give
# the enrollment secret through the BOARD_ENROLL_SECRET environment variable rather than on the command line.
#
# Environment:
#   BOARD_VERSION        release tag to install (default: latest)
#   BOARD_REPO           GitHub repo with the releases (default: pufanyi/discussion-board)
#   BOARD_DOWNLOAD_BASE  download from here instead of GitHub releases (for testing)
set -eu

repo="${BOARD_REPO:-pufanyi/discussion-board}"
version="${BOARD_VERSION:-latest}"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) target=aarch64-apple-darwin ;;
  Darwin-x86_64) target=x86_64-apple-darwin ;;
  Linux-x86_64) target=x86_64-unknown-linux-gnu ;;
  Linux-aarch64 | Linux-arm64) target=aarch64-unknown-linux-gnu ;;
  *)
    echo "board: no prebuilt binary for $(uname -s)-$(uname -m)." >&2
    echo "Build from source instead: cargo install --git https://github.com/$repo board-cli && board install ..." >&2
    exit 1
    ;;
esac

if [ -n "${BOARD_DOWNLOAD_BASE:-}" ]; then
  base="$BOARD_DOWNLOAD_BASE"
elif [ "$version" = latest ]; then
  base="https://github.com/$repo/releases/latest/download"
else
  base="https://github.com/$repo/releases/download/$version"
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM
file="board-$target.tar.gz"

echo "Downloading $file ..."
curl -fsSL "$base/$file" -o "$tmp/$file"
curl -fsSL "$base/$file.sha256" -o "$tmp/$file.sha256"

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$tmp" && sha256sum -c "$file.sha256" >/dev/null)
else
  (cd "$tmp" && shasum -a 256 -c "$file.sha256" >/dev/null)
fi

tar xzf "$tmp/$file" -C "$tmp"
"$tmp/board" install "$@"
