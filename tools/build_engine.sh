#!/bin/sh
# Build the embedded engine from verified upstream archives. No npm repack.
set -eu
cd "$(dirname "$0")/.."
dest=${1:-web/swipl-bundle.js}
work=$(mktemp -d)
container=
cleanup() {
  if [ -n "$container" ]; then docker rm "$container" >/dev/null; fi
  rm -rf "$work"
}
trap cleanup EXIT
python3 - "$work" <<'PY'
from pathlib import Path
import hashlib,json,subprocess,sys
engine=json.loads(Path('dependencies/swi-wasm.json').read_text())
for name,item in engine['inputs'].items():
    path=Path(sys.argv[1])/name
    subprocess.run(['curl','-fsSL','--retry','3',item['url'],'-o',str(path)],check=True)
    if hashlib.sha256(path.read_bytes()).hexdigest()!=item['sha256']:
        raise SystemExit('Checksum mismatch for '+name)
PY
docker build --iidfile "$work/image" -f tools/engine.Dockerfile "$work"
container=$(docker create "$(cat "$work/image")")
docker cp "$container:/swipl-devel/build.wasm/src/swipl-bundle.js" "$work/swipl-bundle.js"
node tests/wasm/engine-version.cjs "$work/swipl-bundle.js"
cp "$work/swipl-bundle.js" "$dest"
shasum -a 256 "$dest"
