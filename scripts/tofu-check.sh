#!/usr/bin/env bash
# Checks the OpenTofu config offline: fmt, then validate and test in each
# directory with tests. The tests use dummy keys, so no AWS credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE

tofu fmt -check -recursive tofu
for dir in tofu/site tofu/github-roles tofu/examples/standalone; do
  echo "== $dir"
  (cd "$dir" && tofu init -backend=false -input=false >/dev/null && tofu validate && tofu test)
done
node --test tofu/site/placeholder/index.test.mjs tofu/site/viewer-request/index.test.mjs
