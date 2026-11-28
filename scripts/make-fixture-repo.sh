#!/usr/bin/env bash
# Turns fixtures/<name> into a bare git repository with one commit on main.
# Usage: scripts/make-fixture-repo.sh <fixture-name> <dest.git>
set -euo pipefail
src="$(cd "$(dirname "$0")/../fixtures/$1" && pwd)"
dest="$2"
work="$(mktemp -d)"
cp -R "$src/." "$work/"
git -C "$work" -c core.autocrlf=false init -q -b main
git -C "$work" -c core.autocrlf=false add -A
git -C "$work" -c user.name=fixture -c user.email=fixture@example.com commit -q -m "Initial commit"
rm -rf "$dest"
git clone -q --bare "$work" "$dest"
rm -rf "$work"
echo "$dest"
