#!/usr/bin/env bash
# Arguments: a local pytest clone containing 8.4.2, its preconfigured venv, a fresh output path.
set -euo pipefail
src=$(realpath "$1")
venv=$(realpath "$2")
dst=$3
here=$(cd "$(dirname "$0")" && pwd)
rev=bfae4224fd554d3d7f2c277a4cc092b6ec6af3ae
mkdir "$dst"
mkdir "$dst/pytest"
git -C "$src" archive "$rev" | tar -xf - -C "$dst/pytest"
cp "$here"/task.json "$dst/"
cp -r "$here"/hidden "$dst/"
cp "$here"/pt "$dst/pytest/"
chmod +x "$dst/pytest/pt"
cp "$venv"/lib/python*/site-packages/_pytest/_version.py "$dst/pytest/src/_pytest/"
python3 - "$dst/pytest/src/_pytest/runner.py" <<'PY'
from pathlib import Path
import sys
p=Path(sys.argv[1])
s=p.read_text()
old='except TEST_OUTCOME as e:\n                    these_exceptions'
order='BaseExceptionGroup(msg, these_exceptions[::-1])'
assert s.count(old)==s.count(order)==1
p.write_text(s.replace(old,old.replace('TEST_OUTCOME','Exception')).replace(order,order.replace('[::-1]','')))
PY
