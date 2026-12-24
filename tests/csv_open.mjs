// Writes a CSV with hostile file names. tests/csv_open.py opens it in LibreOffice and checks every cell.
import { readFileSync, writeFileSync } from 'node:fs';
import vm from 'node:vm';

const core = vm.runInNewContext(`${readFileSync(new URL('../src/core.js', import.meta.url), 'utf8')}\n({toCsv})`);
const names = ['=1+1.png', '+1+1.png', '-1+1.png', '@SUM(1).png', '  =1+1.png', '\t=1+1.png', '\r\n=1+1.png', 'a"b,c.png', 'line\nbreak.png',
  '="x"&"y".png', '=HYPERLINK("http://a.b","c")', '\uff1d1+1.png', '\u202e=1+1.png', "'=1+1.png", '1;2|3.png', '2026-12-23', '00123'];
writeFileSync(process.argv[2], core.toCsv(names.map((name) => ({ name, status: 'corrupt' })), ['=2+2.png', '2026-12-24'], 60));
console.log(names.length, 'names in the list, 2 past it, and 1 row for the rest');
