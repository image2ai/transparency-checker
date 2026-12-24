"""Opens names.csv in LibreOffice and lists the type of each first cell. No cell may be a formula."""
import re
import subprocess
import sys
from pathlib import Path

d = Path(sys.argv[1]).resolve()
subprocess.run(["soffice", f"-env:UserInstallation=file://{d}/lo", "--headless", "--convert-to", "fods", "--outdir", str(d), str(d / "names.csv")],
               check=True, capture_output=True, timeout=80)
x = (d / "names.fods").read_text(encoding="utf-8")
body = x[x.index("<office:spreadsheet"):]
formulas = re.findall(r'table:formula="[^"]*"', body)
rows = re.findall(r"<table:table-row.*?</table:table-row>", body, re.S)
print("rows", len(rows), "formulas", formulas)
kinds = []
for r in rows[1:]:
    c = re.search(r"<table:table-cell(.*?)>(.*?)</table:table-cell>", r, re.S)
    if c:
        kind = re.search(r'value-type="(\w+)"', c[1])
        kinds.append(kind[1] if kind else "?")
        print(kinds[-1], "|", re.sub("<[^>]+>", "", c[2]).strip()[:60])
sys.exit(bool(formulas) or len(kinds) != len(rows) - 1 or set(kinds) != {"string"})
