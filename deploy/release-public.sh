#!/bin/bash
if [ -x /usr/local/bin/diskguard ] && [ "${DG_SCRIPT:-}" != "$0" ]; then
  exec /usr/local/bin/diskguard build env DG_SCRIPT="$0" bash "$0" "$@"
fi
unset DG_SCRIPT
set -euo pipefail
pub=$(realpath "${1:?public checkout required}")
cd "$(dirname "$0")/.."
for path in app/prod admin/prod app/public deploy/postgres app/inte/e2e/tests app/init_guest_portal.sql;do diff -qr "$path" "$pub/$path";done
python3 - "$pub" <<'PY'
import json,sys,pathlib
P=pathlib.Path
for d in ['app','admin']:
 for f in ['package.json','package-lock.json']:
  def read(p):
   x=json.loads((p/d/f).read_text());x.pop('version',None);x.get('packages',{}).get('',{}).pop('version',None);return x
  if read(P.cwd())!=read(P(sys.argv[1])):raise SystemExit(d+'/'+f+' differs')
PY
python3 deploy/check-isolation.py
cd "$pub"
bash deploy/release.sh
