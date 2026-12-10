// Pemeriksaan sementara: bandingkan perhitungan JS lama halaman Timber dengan
// modul rumus baru (neracaTimberFormulas.js). Dihapus setelah verifikasi.
import { buildTimberWorkbook, timberRowsFromGrid } from "./src/neracaTimberFormulas.js";

const OPENING_STOCK_ENTRY_YEAR = 2020;
const FIELDS = [
  "persediaanAwal", "pertumbuhan", "penanaman", "konversiKerusakan", "penebangan",
  "bondRate", "gos", "moneterAwal", "moneterPertumbuhan", "moneterPenanaman",
  "moneterKerusakan", "moneterPenebangan", "moneterRevaluasi", "moneterAkhir",
];
const EMPTY_VALUES = FIELDS.reduce((acc, f) => { acc[f] = 0; return acc; }, {});
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const round = (v) => Math.round(num(v) * 1e6) / 1e6;
const discountFactor = (rate, years) => {
  if (!Number.isFinite(years) || years <= 0) return 0;
  if (rate === 0) return 1;
  return (1 / years) * ((1 - Math.pow(1 + rate, -years)) / rate);
};
function physicalFromValues(values, previous) {
  const persediaanAkhir = round(values.persediaanAwal + values.pertumbuhan + values.penanaman - values.konversiKerusakan - values.penebangan);
  return {
    persediaanAwal: num(values.persediaanAwal),
    pertumbuhan: num(values.pertumbuhan),
    penanaman: num(values.penanaman),
    konversiKerusakan: num(values.konversiKerusakan),
    penebangan: num(values.penebangan),
    persediaanAkhir,
    perkiraanCadangan: values.penebangan > 0 ? persediaanAkhir / values.penebangan : 0,
    lajuPersediaanAkhir: previous && previous.fisik.persediaanAkhir ? (persediaanAkhir / previous.fisik.persediaanAkhir) * 100 - 100 : 0,
  };
}
function calculateRegional(valuesByYear, years) {
  const rows = [];
  years.forEach((year, index) => {
    const previous = index > 0 ? rows[index - 1] : null;
    const values = { ...EMPTY_VALUES, ...(valuesByYear.get(year) || {}) };
    if (year > OPENING_STOCK_ENTRY_YEAR && previous) values.persediaanAwal = previous.fisik.persediaanAkhir;
    const fisik = physicalFromValues(values, previous);
    const resourceRent = (num(values.gos) * fisik.penebangan) / 1e6;
    const umurCadangan = fisik.perkiraanCadangan;
    const faktorDiskon = discountFactor(num(values.bondRate), umurCadangan);
    const npv = resourceRent * umurCadangan * faktorDiskon;
    const npvPerStok = fisik.persediaanAkhir > 0 ? (npv / fisik.persediaanAkhir) * 1e6 : 0;
    const skala = npvPerStok / 1e6;
    const moneter = previous ? {
      persediaanAwal: previous.npv.npv,
      pertumbuhan: num(values.pertumbuhan) * skala,
      penanaman: num(values.penanaman) * skala,
      konversiKerusakan: num(values.konversiKerusakan) * skala,
      penebangan: num(values.penebangan) * skala,
      revaluasi: ((npvPerStok - previous.npv.npvPerStok) * num(values.persediaanAwal)) / 1e6,
      stokAkhir: npv,
      unitRent: fisik.persediaanAkhir > 0 ? (npv / fisik.persediaanAkhir) * 1000 : 0,
    } : { persediaanAwal: 0, pertumbuhan: 0, penanaman: 0, konversiKerusakan: 0, penebangan: 0, revaluasi: 0, stokAkhir: 0, unitRent: 0 };
    rows.push({ year, values, fisik, npv: { bondRate: num(values.bondRate), gos: num(values.gos), resourceRent, umurCadangan, faktorDiskon, npv, npvPerStok }, moneter });
  });
  return rows;
}

const years = Array.from({ length: 17 }, (_, i) => 2008 + i);
let seed = 12345;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

let maxDiff = 0;
let mismatches = 0;
let checks = 0;
for (let run = 0; run < 60; run++) {
  const valuesByYear = new Map();
  for (const year of years) {
    valuesByYear.set(year, {
      persediaanAwal: Math.round(rnd() * 900000),
      pertumbuhan: Math.round(rnd() * 40000),
      penanaman: Math.round(rnd() * 12000),
      konversiKerusakan: Math.round(rnd() * 9000),
      penebangan: rnd() > 0.1 ? Math.round(rnd() * 20000) : 0,
      bondRate: run % 7 === 0 ? 0 : Number((rnd() * 0.12).toFixed(4)),
      gos: Math.round(rnd() * 900000),
    });
  }
  const legacy = calculateRegional(valuesByYear, years);
  const byName = buildTimberWorkbook({ sheets: ["Jati Jawa"], valuesBySheet: new Map([["Jati Jawa", valuesByYear]]), years });
  const next = timberRowsFromGrid({ byName, sheet: "Jati Jawa", years, valuesBySheet: new Map([["Jati Jawa", valuesByYear]]) });

  next.forEach((row, i) => {
    const old = legacy[i];
    for (const group of ["fisik", "npv", "moneter"]) {
      for (const key of Object.keys(old[group])) {
        checks++;
        const a = old[group][key];
        const b = row[group][key];
        const diff = Math.abs(a - b);
        if (diff > maxDiff) maxDiff = diff;
        if (diff > 1e-9) {
          mismatches++;
          if (mismatches <= 5) console.log(`BEDA ${row.year} ${group}.${key}: lama=${a} baru=${b}`);
        }
      }
    }
  });
}
console.log(`checks=${checks} mismatches=${mismatches} maxDiff=${maxDiff}`);

// Kasus ekstrem: semua nilai nol (penebangan 0, rate 0, stok 0).
const zeroValues = new Map(years.map((year) => [year, { ...EMPTY_VALUES }]));
const legacyZero = calculateRegional(zeroValues, years);
const zeroByName = buildTimberWorkbook({ sheets: ["Jati Jawa"], valuesBySheet: new Map([["Jati Jawa", zeroValues]]), years });
const nextZero = timberRowsFromGrid({ byName: zeroByName, sheet: "Jati Jawa", years, valuesBySheet: new Map([["Jati Jawa", zeroValues]]) });
let zeroBad = 0;
nextZero.forEach((row, i) => {
  for (const group of ["fisik", "npv", "moneter"]) {
    for (const key of Object.keys(legacyZero[i][group])) {
      const a = legacyZero[i][group][key];
      const b = row[group][key];
      if (!Number.isFinite(b) || Math.abs(a - b) > 1e-9) {
        zeroBad++;
        if (zeroBad <= 5) console.log(`ZERO BEDA ${row.year} ${group}.${key}: lama=${a} baru=${b}`);
      }
    }
  }
});
console.log(`zero-case mismatches=${zeroBad}`);

