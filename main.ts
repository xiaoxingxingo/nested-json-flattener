// Fastest Nested JSON Flattener
//
// Reads the single .in file from the input directory: a JSON array of
// objects. Nested plain objects are flattened into dot-joined column
// names, arrays become compact JSON text, null becomes an empty cell.
// Columns are the union over all rows, sorted with the default string
// sort, and the result is written as CSV (LF line endings, a field is
// quoted only when it contains a comma, quote, LF or CR).
//
// Performance notes (measured against several synthetic shapes plus the
// public practice case):
//  - JSON.parse does the decoding; a hand-written scanner was slower.
//  - Flattening walks a path tree: each distinct key path is a node that
//    caches its column index, so repeated shapes never rebuild or re-hash
//    the dotted column name. A dotted key ("a.b") and a nested path
//    (a -> b) land on different tree nodes but resolve to the same column
//    through the name dictionary the first time each is seen.
//  - Cells are stored once, in final CSV form, in two flat arrays
//    (column index + text) with a start offset per row.
//  - Output assembly adapts to density: dense tables fill a reusable
//    cell array and join it; sparse tables (many columns, few values per
//    row) sort each row's packed (rank, position) pairs and emit comma
//    runs from a small precomputed table. Either way the output is
//    written in chunks instead of one giant string.

const fs = require('node:fs');

const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

const inputName = fs.readdirSync(inputDir).find((name) => name.endsWith('.in'));
const rows = JSON.parse(fs.readFileSync(inputDir + '/' + inputName, 'utf8'));

// --- CSV cell encoding -----------------------------------------------------

const NEEDS_QUOTES = /[,"\n\r]/;

// Quote a text field only when it contains a comma, quote, LF or CR;
// embedded quotes are doubled.
function csvText(s) {
  return NEEDS_QUOTES.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}

// An array cell is its compact JSON text, then CSV-quoted as needed.
// JSON text never contains a raw LF/CR, so only comma and quote matter.
// The common shapes skip work: [] is literal, a single scalar needs no
// quoting, a single string always contains quotes (its delimiters) so
// quoting is unconditional, and two or more elements guarantee a
// top-level comma.
function csvArray(v) {
  const n = v.length;
  if (n === 0) return '[]';
  if (n === 1) {
    const e = v[0];
    const t = typeof e;
    if (t === 'number') return '[' + e + ']';
    if (t === 'boolean') return e ? '[true]' : '[false]';
    if (e === null) return '[null]';
    const s = JSON.stringify(v);
    if (t === 'string') return '"' + s.replaceAll('"', '""') + '"';
    if (s.indexOf('"') >= 0) return '"' + s.replaceAll('"', '""') + '"';
    if (s.indexOf(',') >= 0) return '"' + s + '"';
    return s;
  }
  const s = JSON.stringify(v);
  return s.indexOf('"') >= 0 ? '"' + s.replaceAll('"', '""') + '"' : '"' + s + '"';
}

// --- Flatten ---------------------------------------------------------------
//
// Tree node: { kids, col, name }
//   kids: null-prototype dictionary from key to child node (so keys like
//         "__proto__" and "constructor" are ordinary entries)
//   col:  cached column index for leaves at this path, -1 until assigned
//   name: full dotted column name for this path

const colNames = []; // column index -> dotted name, in discovery order
const colIndex = Object.create(null); // dotted name -> column index
const cellCol = []; // per leaf: column index
const cellText = []; // per leaf: final CSV cell text
const rowStart = [0]; // per row: offset into cellCol/cellText

function walk(obj, node) {
  const kids = node.kids;
  for (const key in obj) {
    const v = obj[key];
    let child = kids[key];
    if (child === undefined) {
      child = {
        kids: Object.create(null),
        col: -1,
        name: node.name ? node.name + '.' + key : key,
      };
      kids[key] = child;
    }
    const t = typeof v;
    if (t === 'object' && v !== null && !Array.isArray(v)) {
      walk(v, child); // nested plain object: keep flattening
    } else {
      if (child.col < 0) {
        // First leaf at this path: resolve its column. A dotted key and
        // the equivalent nested path share a name, hence a column.
        let id = colIndex[child.name];
        if (id === undefined) {
          id = colNames.length;
          colIndex[child.name] = id;
          colNames.push(child.name);
        }
        child.col = id;
      }
      cellCol.push(child.col);
      cellText.push(
        t === 'string' ? csvText(v)
        : t === 'number' ? String(v) // same form as JSON.stringify
        : t === 'boolean' ? (v ? 'true' : 'false')
        : v === null ? '' // null: empty cell, but the column exists
        : csvArray(v),
      );
    }
  }
}

const root = { kids: Object.create(null), col: -1, name: '' };
for (let r = 0; r < rows.length; r++) {
  walk(rows[r], root);
  rowStart.push(cellCol.length);
}

// --- Emit ------------------------------------------------------------------

const sortedCols = colNames.slice().sort(); // default UTF-16 code-unit order
const nCols = sortedCols.length;
const nRows = rows.length;

// rank[column index] = position in the sorted header
const rank = new Int32Array(nCols);
for (let i = 0; i < nCols; i++) rank[colIndex[sortedCols[i]]] = i;

fs.mkdirSync(outputDir, { recursive: true });
const fd = fs.openSync(outputDir + '/' + inputName.slice(0, -3) + '.out', 'w');
const header = sortedCols.map(csvText).join(',');

const avgCellsPerRow = nRows ? cellCol.length / nRows : 0;
// Sparse assembly packs (rank, position) into one 32-bit integer, which
// needs both below 65536; a row can hold at most one cell per column, so
// bounding the column count bounds both. Wider tables use dense assembly.
if (nCols > 2 * avgCellsPerRow + 8 && nCols < 65536) {
  // Sparse: emit only the filled cells plus runs of commas for the gaps.
  // Short runs come from a precomputed table, longer ones from repeat().
  const tableCap = Math.min(nCols, 128);
  const commaRuns = [''];
  for (let i = 1; i <= tableCap; i++) commaRuns.push(','.repeat(i));

  let maxCells = 0;
  for (let r = 0; r < nRows; r++) {
    const k = rowStart[r + 1] - rowStart[r];
    if (k > maxCells) maxCells = k;
  }
  const packed = new Uint32Array(maxCells);

  let parts = [header, '\n'];
  for (let r = 0; r < nRows; r++) {
    const start = rowStart[r];
    const k = rowStart[r + 1] - start;
    if (k === 0) {
      if (nCols > 1) parts.push(nCols - 1 <= tableCap ? commaRuns[nCols - 1] : ','.repeat(nCols - 1));
      parts.push('\n');
    } else {
      for (let i = 0; i < k; i++) packed[i] = (rank[cellCol[start + i]] << 16) | i;
      if (k <= 48) {
        // Insertion sort beats the native sort call for short rows.
        for (let i = 1; i < k; i++) {
          const x = packed[i];
          let j = i - 1;
          while (j >= 0 && packed[j] > x) {
            packed[j + 1] = packed[j];
            j--;
          }
          packed[j + 1] = x;
        }
      } else {
        packed.subarray(0, k).sort();
      }
      let prev = -1;
      for (let i = 0; i < k; i++) {
        const p = packed[i];
        const rk = p >>> 16;
        const commas = prev < 0 ? rk : rk - prev;
        if (commas === 1) parts.push(',');
        else if (commas > 1) parts.push(commas <= tableCap ? commaRuns[commas] : ','.repeat(commas));
        parts.push(cellText[start + (p & 65535)]);
        prev = rk;
      }
      const tail = nCols - 1 - prev;
      if (tail === 1) parts.push(',');
      else if (tail > 1) parts.push(tail <= tableCap ? commaRuns[tail] : ','.repeat(tail));
      parts.push('\n');
    }
    if (parts.length >= 2048) {
      fs.writeSync(fd, parts.join(''));
      parts = [];
    }
  }
  if (parts.length) fs.writeSync(fd, parts.join(''));
} else {
  // Dense: scatter each row into a reusable cell array and join it.
  const cells = new Array(nCols);
  let chunk = header + '\n';
  for (let r = 0; r < nRows; r++) {
    cells.fill('');
    for (let i = rowStart[r]; i < rowStart[r + 1]; i++) {
      cells[rank[cellCol[i]]] = cellText[i];
    }
    chunk += cells.join(',') + '\n';
    if (chunk.length >= 16384) {
      fs.writeSync(fd, chunk);
      chunk = '';
    }
  }
  if (chunk) fs.writeSync(fd, chunk);
}
fs.closeSync(fd);
