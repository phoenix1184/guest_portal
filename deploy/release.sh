#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
version=$(<VERSION)
[[ $version =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]]
# package.json carries three parts: 5.9 -> 5.9.0, 5.9.1 stays 5.9.1
pkg=$version; [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || pkg=$version.0
# Minimum counts: a drop means tests were lost; any failure always stops the release.
min_app=713 min_desktop=32 min_mobile=31
case ${1:-} in --verify-only|'') ;; *) exit 2;; esac
[[ $# -le 1 ]]
if [[ -x /usr/local/bin/diskguard && ${DG_SCRIPT:-} != "$0" ]]; then
 exec /usr/local/bin/diskguard build env DG_SCRIPT="$0" bash "$0" "$@"
fi
unset DG_SCRIPT
for d in app admin; do
 grep -Fxq 'LABEL org.opencontainers.image.version="'"$version"'"' "$d/Dockerfile"
 [[ $(node -p "require('./$d/package.json').version") == "$pkg" ]]
done
if [[ -z ${1:-} ]]; then
for ref in guest-portal:$version guest-portal-admin:$version;do
 if docker image inspect "$ref" >/dev/null 2>&1;then echo "Refusing to overwrite $ref";exit 1;fi
done
fi
w=$(mktemp -d "$HOME/qa${version//./}.XXXXXXXX"); export TMPDIR=$w; ok=0
id=qa${version//./}-$$;export E2E_ADMIN_IMAGE=$id:admin E2E_PORTAL_IMAGE=$id:app E2E_RUNNER_IMAGE=$id:runner E2E_RESULTS_DIR=$w/results E2E_POSTGRES_IMAGE=postgres:19-alpine
# Working directory: removed after a successful run, kept with its logs after a failure.
trap 'docker image rm "$id:admin" "$id:app" "$id:runner" >/dev/null 2>&1 || :; if [[ $ok == 1 ]];then rm -rf "$w";else echo "QA logs (kept): $w";fi' EXIT
mkdir "$w/src"
cp -r app admin deploy compose.yaml .env.example VERSION "$w/src/"
cd "$w/src"
if find . \( -name .env -o -name '*.test.env' -o -name private -o -name secrets -o -type l \) | grep .;then exit 1;fi
python3 deploy/check-isolation.py --images |tee "$w/images"
for d in app admin; do
 img=$(awk -v d=$d '$1==d && $3=="isolation"{print $2}' "$w/images")
 [[ $(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$img") == "$version" ]]
 if [[ $d == admin ]]; then
  docker run --rm --network none --entrypoint node "$img" -e 'for(const n of ["QR_DISPLAY","ADMIN_LOGIN"])require("fs").readFileSync(`/app/docs/${n}.md`)'
 fi
 echo "$img" >"$w/$d"
done
t=$(docker build -q --target test --build-context admin_source=admin app)
docker run --rm --network none --env-file deploy/unit.env.example -e HOTSPOT_CREDENTIAL_ENCRYPTION_KEY="$(openssl rand -hex 32)" "$t" >"$w/tests" 2>&1 || { grep -E 'Error:|✖' "$w/tests" |tail -12;exit 1; }
app_pass=$(sed -n 's/^ℹ pass \([0-9]*\)$/\1/p' "$w/tests" | tail -1)
[[ ${app_pass:-0} -ge $min_app ]]
grep -E '^ℹ fail 0$' "$w/tests"
docker build --no-cache-filter test --progress plain --target test --build-context app_source=app admin >"$w/admin.log" 2>&1 || { tail -20 "$w/admin.log";exit 1; }
for p in desktop mobile;do
 # This is one guarded build. Check the critical limit again before each browser suite.
 python3 -c 'import os,sys; v=os.statvfs("."); sys.exit(0 if v.f_bavail > (v.f_blocks-v.f_bfree)/9 else "Disk usage at or above 90%")'
 DG_SCRIPT=app/inte/e2e/e2e.sh sh app/inte/e2e/e2e.sh --project=$p >"$w/$p.log" 2>&1 || { tail -16 "$w/$p.log";exit 1; }
 [[ $(docker image inspect -f '{{.Id}}' "$E2E_ADMIN_IMAGE") == "$(cat "$w/admin")" ]]
 [[ $(docker image inspect -f '{{.Id}}' "$E2E_PORTAL_IMAGE") == "$(cat "$w/app")" ]]
 tail -10 "$w/$p.log"
 passed=$(sed -n 's/.* \([0-9][0-9]*\) passed.*/\1/p' "$w/$p.log" | tail -1)
 if [[ $p == desktop ]];then min=$min_desktop;else min=$min_mobile;grep -i 'golden master' "$w/$p.log";fi
 [[ ${passed:-0} -ge $min ]]
 if grep -Eq ' [0-9]+ (failed|flaky)' "$w/$p.log";then exit 1;fi
 eval "e2e_$p=$passed"
done
# Record what was verified, next to the checkout. Only the tagging run writes it: --verify-only must leave the checkout untouched.
write_manifest() {
 printf '{\n "version": "%s",\n "verifiedAt": "%s",\n "appImage": "%s",\n "adminImage": "%s",\n "appTests": %s,\n "e2eDesktop": %s,\n "e2eMobile": %s\n}\n' \
  "$version" "$(date -u +%FT%TZ)" "$(cat "$w/app")" "$(cat "$w/admin")" "$app_pass" "$e2e_desktop" "$e2e_mobile" >"$root/release-manifest.json"
}
[[ ${1:-} != --verify-only ]] || { ok=1; exit 0; }
docker tag "$(cat "$w/app")" guest-portal:$version
docker tag "$(cat "$w/admin")" guest-portal-admin:$version
write_manifest
ok=1
