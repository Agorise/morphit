#!/bin/sh
# ci-release-lane.sh — is the tag being released marked as a hotfix?
#
# release.yml runs the smoke suite three times before it publishes a release,
# which takes hours. When a fix protects people now, the maintainer marks the
# signed tag with a line of its own, `Hotfix: yes`
# (`bash scripts/eli5-release.sh <version> "<message>" --hotfix`), and pulses
# 2 and 3 end right away: every later step of those two jobs runs only when
# this script did not say hotfix=yes. Pulse 1, and everything the release job
# checks (the signature, the pinned key, main), stay as they are. The commit
# passed ci.yml's pulse before it was tagged, so a hotfix has passed two.
#
# Whatever keeps the mark from being read means three pulses, never one.
#
# In: TAG (the tag's name), GITHUB_OUTPUT. Out: hotfix=yes or hotfix=no.
set -eu
: "${TAG:?TAG is not set}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is not set}"

hotfix=no
# actions/checkout leaves the tag as a plain pointer at the commit, without its
# message (see "Restore annotated tag" in release.yml): fetch the tag itself.
if ! git fetch -q --force origin "+refs/tags/${TAG}:refs/tags/${TAG}"; then
	echo "::warning::could not read the tag ${TAG} again, so this pulse runs in full"
elif [ "$(git cat-file -t "refs/tags/${TAG}")" = tag ] &&
	git cat-file tag "refs/tags/${TAG}" | sed '1,/^$/d' | grep -qxF 'Hotfix: yes'; then
	hotfix=yes
fi

echo "hotfix=${hotfix}" >>"$GITHUB_OUTPUT"
if [ "$hotfix" = yes ]; then
	echo "${TAG} is signed as a hotfix: this pulse is skipped (pulse 1 passed on this commit)."
else
	echo "${TAG} is a normal release: this pulse runs in full."
fi
