#!/bin/sh
# Fills site/dist/ with the landing page as it is in the last commit.
set -eu
cd "$(dirname "$0")"
rm -rf dist
mkdir dist
git -C .. archive HEAD index.html stain.webp | tar -x -C dist

# Cloudflare Web Analytics for the deployed page only (Phil, 2026-11-28). The token stays out of the repo, so a fork
# that builds this never reports to his account: set CF_BEACON_TOKEN in the deploying shell and the beacon is added to
# each page's </body>; without it the page is published as committed.
if [ -n "${CF_BEACON_TOKEN:-}" ]; then
  case "$CF_BEACON_TOKEN" in *[!0-9a-f]*) echo "CF_BEACON_TOKEN must be hex" >&2; exit 1 ;; esac
  find dist -name '*.html' -exec perl -0pi -e 's#</body>#<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon=\x27{"token":"$ENV{CF_BEACON_TOKEN}"}\x27></script>\n</body>#' {} +
fi
