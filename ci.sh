#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export CI=true

# Keep the full pre-PR gate local. test.sh isolates credentials and user resources.
node --version
npm --version
npm ci --ignore-scripts
npm run build:offline
npm run check
# The desktop app's shell, the only Rust code. It embeds the screen built above (packages/desktop/dist).
cargo fmt -p relay-desktop --check
cargo clippy -p relay-desktop --all-targets --locked -- -D warnings
cargo test -p relay-desktop --locked
./test.sh

printf '\nLocal CI passed. Record the platform, Node version and validated commit in the PR.\n'
