import { evaluateGrid, colName } from "./src/spreadsheet.js";
import { buildTimberWorkbook, TIMBER_GRID_LAYOUT } from "./src/neracaTimberFormulas.js";

const years = [2008, 2009];
const values = new Map([
  [2008, { persediaanAwal: 100000, pertumbuhan: 5000, penanaman: 1000, konversiKerusakan: 500, penebangan: 2000, bondRate: 0, gos: 500000 }],
  [2009, { persediaanAwal: 0, pertumbuhan: 6000, penanaman: 1200, konversiKerusakan: 600, penebangan: 2500, bondRate: 0.07, gos: 520000 }],
]);
const byName = buildTimberWorkbook({ sheets: ["Jati Jawa"], valuesBySheet: new Map([["Jati Jawa", values]]), years });
const state = byName["JATI JAWA"];
const computed = evaluateGrid(state.rows, state.columns, byName, state.nama);
console.log("header:", JSON.stringify(state.rows[0]).slice(0, 120));
for (const [rowIdx, row] of state.rows.entries()) {
  if (rowIdx === 0) continue;
  const out = {};
  for (let c = 0; c < TIMBER_GRID_LAYOUT.length; c++) {
    const letter = colName(c);
    out[`${letter}:${TIMBER_GRID_LAYOUT[c].field}`] = computed.get(`${rowIdx}:${letter}`);
  }
  console.log("row", rowIdx + 1, JSON.stringify(out, null, 0));
}
console.log("raw N formula:", state.rows[1].N);
