#!/bin/sh
set -eu
test "$#" -eq 3 || { echo "usage: publish.sh data-dir remote branch" >&2; exit 2; }
data_dir=$(cd "$1" && pwd)
remote=$(git remote get-url "$2" 2>/dev/null || printf '%s\n' "$2")
case "$remote" in
    /*|*://*|*@*:*) ;;
    *) remote=$(cd "$(dirname "$remote")" && pwd)/$(basename "$remote");;
esac
target="refs/heads/$3"
git check-ref-format "$target"
test "$target" = refs/heads/data || { echo "refusing to replace a branch other than data" >&2; exit 2; }
remote_ref=$(git ls-remote --refs "$remote" "$target")
previous=$(printf '%s\n' "$remote_ref" | cut -f1)
if [ "${DATA_BASE_SHA+x}" = x ] && [ "$previous" != "$DATA_BASE_SHA" ]; then
    echo "data changed during the grade run; retry from the latest data revision" >&2
    exit 1
fi
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT HUP INT TERM
for file in levels_latest.json scorecard.json meta.json; do
    cp "$data_dir/$file" "$staging/"
done
if test -f "$data_dir/bundle.json"; then cp "$data_dir/bundle.json" "$staging/"; fi
for dir in episodes state; do
    if test -d "$data_dir/$dir"; then
        mkdir "$staging/$dir"
        for path in "$data_dir/$dir"/*.gz; do
            test -f "$path" || continue
            cp "$path" "$staging/$dir/"
        done
    fi
done
git -C "$staging" init --quiet
git -C "$staging" add .
git -C "$staging" -c user.name=tape-reading-crypto-bot \
    -c user.email=tape-reading-crypto-bot@users.noreply.github.com -c commit.gpgsign=false \
    commit --quiet -m "Publish tape reader data"
# Actions' checkout token is scoped to the private Git config of the original checkout.
if auth=$(git config --local --get http.https://github.com/.extraheader); then
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader GIT_CONFIG_VALUE_0="$auth" \
        git -C "$staging" push --force-with-lease="$target:$previous" "$remote" "HEAD:$target"
else
    git -C "$staging" push --force-with-lease="$target:$previous" "$remote" "HEAD:$target"
fi
