import { colName, evaluateGrid, isErrorValue } from "./spreadsheet.js";

// ============================================================================
// Rumus LK Timber
// ----------------------------------------------------------------------------
// Halaman Hasil Pengolahan LK Timber menampilkan Tabel 1 (fisik), Tabel 2 (NPV),
// dan Tabel 3 (moneter) per tahun. Modul ini memetakan ketiga tabel tersebut ke
// satu grid A1 per lembar regional sehingga setiap sel formula punya alamat yang
// bisa dirujuk rumus — persis seperti lembar Excel aslinya. Contoh:
//
//   Jati Jawa!G11  -> Persediaan Akhir tahun 2017
//   Jati Jawa!O11  -> NPV tahun 2017
//
// Rumus bawaan di bawah mereproduksi perhitungan JS lama (calculateRegional)
// langkah demi langkah, termasuk urutan operasi, agar angka tidak berubah.
// Admin dapat menimpa rumus sel mana pun lewat dialog "Ubah Rumus".
// ============================================================================

const OPENING_STOCK_ENTRY_YEAR = 2020;

// Kolom nilai yang tersimpan per baris tahun (sama dengan FIELDS di halaman).
export const TIMBER_VALUE_FIELDS = [
  "persediaanAwal",
  "pertumbuhan",
  "penanaman",
  "konversiKerusakan",
  "penebangan",
  "bondRate",
  "gos",
  "moneterAwal",
  "moneterPertumbuhan",
  "moneterPenanaman",
  "moneterKerusakan",
  "moneterPenebangan",
  "moneterRevaluasi",
  "moneterAkhir",
];

export const EMPTY_TIMBER_VALUES = TIMBER_VALUE_FIELDS.reduce((acc, field) => {
  acc[field] = 0;
  return acc;
}, {});

// Urutan kolom menentukan alamat A1 setiap sel. Jangan diubah tanpa
// menyesuaikan rumus bawaan di bawah dan TIMBER_FORMULA_FIELDS di server.
export const TIMBER_GRID_LAYOUT = [
  { table: null, field: "tahun" },
  { table: "fisik", field: "persediaanAwal" },
  { table: "fisik", field: "pertumbuhan" },
  { table: "fisik", field: "penanaman" },
  { table: "fisik", field: "konversiKerusakan" },
  { table: "fisik", field: "penebangan" },
  { table: "fisik", field: "persediaanAkhir" },
  { table: "fisik", field: "perkiraanCadangan" },
  { table: "fisik", field: "lajuPersediaanAkhir" },
  { table: "npv", field: "bondRate" },
  { table: "npv", field: "gos" },
  { table: "npv", field: "resourceRent" },
  { table: "npv", field: "umurCadangan" },
  { table: "npv", field: "faktorDiskon" },
  { table: "npv", field: "npv" },
  { table: "npv", field: "npvPerStok" },
  { table: "moneter", field: "persediaanAwal" },
  { table: "moneter", field: "pertumbuhan" },
  { table: "moneter", field: "penanaman" },
  { table: "moneter", field: "konversiKerusakan" },
  { table: "moneter", field: "penebangan" },
  { table: "moneter", field: "revaluasi" },
  { table: "moneter", field: "stokAkhir" },
  { table: "moneter", field: "unitRent" },
];

const num = (value) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
};

const normalizeFormula = (formula) => String(formula ?? "").trim().replace(/^=/, "").trim();

export function timberColumnLetter(table, field) {
  const index = TIMBER_GRID_LAYOUT.findIndex(
    (entry) => entry.table === table && entry.field === field
  );
  return index < 0 ? "" : colName(index);
}

// Sel input = diisi manual; sel formula = dihitung otomatis (punya dialog Ubah Rumus).
export function timberCellKind(table, field, year) {
  if (table === "fisik") {
    if (field === "persediaanAwal") {
      return Number(year) > OPENING_STOCK_ENTRY_YEAR ? "formula" : "input";
    }
    if (["pertumbuhan", "penanaman", "konversiKerusakan", "penebangan"].includes(field)) {
      return "input";
    }
    return "formula";
  }
  if (table === "npv") {
    return field === "bondRate" || field === "gos" ? "input" : "formula";
  }
  return "formula";
}

// Rumus bawaan per sel formula. rowNo = baris A1 tahun berjalan (baris 1 header),
// prevRowNo = baris tahun sebelumnya.
export function defaultTimberFormula(table, field, rowNo, prevRowNo, isFirstRow) {
  const key = `${table}.${field}`;
  switch (key) {
    case "fisik.persediaanAwal":
      return isFirstRow ? "" : `G${prevRowNo}`;
    case "fisik.persediaanAkhir":
      return `ROUND(B${rowNo}+C${rowNo}+D${rowNo}-E${rowNo}-F${rowNo},6)`;
    case "fisik.perkiraanCadangan":
      // Penyebut dijaga agar tidak pernah nol: mesin rumus mengevaluasi semua
      // argumen IF, sehingga pembagian nol pada cabang yang tidak dipakai tetap
      // menghasilkan #DIV/0!.
      return `IF(F${rowNo}>0,G${rowNo}/IF(F${rowNo}>0,F${rowNo},1),0)`;
    case "fisik.lajuPersediaanAkhir":
      return isFirstRow
        ? ""
        : `IF(G${prevRowNo}=0,0,(G${rowNo}/IF(G${prevRowNo}=0,1,G${prevRowNo}))*100-100)`;
    case "npv.resourceRent":
      return `(K${rowNo}*F${rowNo})/1000000`;
    case "npv.umurCadangan":
      return `H${rowNo}`;
    case "npv.faktorDiskon":
      return `IF(M${rowNo}<=0,0,IF(J${rowNo}=0,1,(1/IF(M${rowNo}<=0,1,M${rowNo}))*((1-POWER(1+J${rowNo},-M${rowNo}))/IF(J${rowNo}=0,1,J${rowNo}))))`;
    case "npv.npv":
      return `L${rowNo}*M${rowNo}*N${rowNo}`;
    case "npv.npvPerStok":
      return `IF(G${rowNo}>0,(O${rowNo}/IF(G${rowNo}>0,G${rowNo},1))*1000000,0)`;
    case "moneter.persediaanAwal":
      return isFirstRow ? "" : `O${prevRowNo}`;
    case "moneter.pertumbuhan":
      return isFirstRow ? "" : `C${rowNo}*(P${rowNo}/1000000)`;
    case "moneter.penanaman":
      return isFirstRow ? "" : `D${rowNo}*(P${rowNo}/1000000)`;
    case "moneter.konversiKerusakan":
      return isFirstRow ? "" : `E${rowNo}*(P${rowNo}/1000000)`;
    case "moneter.penebangan":
      return isFirstRow ? "" : `F${rowNo}*(P${rowNo}/1000000)`;
    case "moneter.revaluasi":
      return isFirstRow ? "" : `((P${rowNo}-P${prevRowNo})*B${rowNo})/1000000`;
    case "moneter.stokAkhir":
      return isFirstRow ? "" : `O${rowNo}`;
    case "moneter.unitRent":
      return isFirstRow ? "" : `IF(G${rowNo}>0,(O${rowNo}/IF(G${rowNo}>0,G${rowNo},1))*1000,0)`;
    default:
      return "";
  }
}

// Susun workbook virtual (semua lembar regional) agar rumus dapat merujuk
// sel lembar lain, mis. 'Rimba Jawa'!G11.
export function buildTimberWorkbook({ sheets, valuesBySheet, years, overridesBySheet, candidate }) {
  const byName = {};
  for (const sheet of sheets) {
    const columns = TIMBER_GRID_LAYOUT.map((_, index) => ({ key: colName(index) }));
    const header = {};
    TIMBER_GRID_LAYOUT.forEach((entry, index) => {
      header[colName(index)] = entry.field;
    });
    const rows = [header];
    const sheetValues = valuesBySheet ? valuesBySheet.get(sheet) : null;
    const sheetOverrides = overridesBySheet ? overridesBySheet.get(sheet) : null;

    years.forEach((year, index) => {
      const rowNo = index + 2;
      const prevRowNo = rowNo - 1;
      const isFirstRow = index === 0;
      const stored = (sheetValues && sheetValues.get(year)) || {};
      const row = {};

      TIMBER_GRID_LAYOUT.forEach((entry, colIndex) => {
        const letter = colName(colIndex);
        if (!entry.table) {
          row[letter] = year;
          return;
        }
        if (timberCellKind(entry.table, entry.field, year) === "input") {
          row[letter] = num(stored[entry.field]);
          return;
        }
        const isCandidate =
          candidate &&
          candidate.sheet === sheet &&
          candidate.table === entry.table &&
          candidate.field === entry.field &&
          Number(candidate.year) === Number(year);
        const override = sheetOverrides
          ? sheetOverrides.get(`${entry.table}.${entry.field}.${year}`)
          : null;
        const formula = isCandidate
          ? normalizeFormula(candidate.formula)
          : override && override.formula
            ? normalizeFormula(override.formula)
            : defaultTimberFormula(entry.table, entry.field, rowNo, prevRowNo, isFirstRow);
        row[letter] = formula ? `=${formula}` : 0;
      });

      rows.push(row);
    });

    byName[sheet.toUpperCase()] = { id: sheet, nama: sheet, rows, columns };
  }
  return byName;
}

function computeSheet(byName, sheet) {
  const state = byName ? byName[String(sheet || "").toUpperCase()] : null;
  if (!state) return null;
  return { state, computed: evaluateGrid(state.rows, state.columns, byName, state.nama) };
}

// Ubah hasil evaluasi grid kembali ke bentuk baris yang dipakai halaman:
// { year, values, fisik, npv, moneter, formulas }.
export function timberRowsFromGrid({ byName, sheet, years, valuesBySheet }) {
  const result = computeSheet(byName, sheet);
  if (!result) return [];
  const { state, computed } = result;
  const read = (letter, rowNo) => computed.get(`${rowNo - 1}:${letter}`);
  const sheetValues = valuesBySheet ? valuesBySheet.get(sheet) : null;

  return years.map((year, index) => {
    const rowNo = index + 2;
    const stored = (sheetValues && sheetValues.get(year)) || {};
    const formulas = {};
    TIMBER_GRID_LAYOUT.forEach((entry, colIndex) => {
      if (!entry.table) return;
      const raw = state.rows[rowNo - 1][colName(colIndex)];
      if (typeof raw === "string" && raw.startsWith("=")) {
        formulas[`${entry.table}.${entry.field}`] = raw.slice(1);
      }
    });

    const fisik = {
      persediaanAwal: num(read("B", rowNo)),
      pertumbuhan: num(read("C", rowNo)),
      penanaman: num(read("D", rowNo)),
      konversiKerusakan: num(read("E", rowNo)),
      penebangan: num(read("F", rowNo)),
      persediaanAkhir: num(read("G", rowNo)),
      perkiraanCadangan: num(read("H", rowNo)),
      lajuPersediaanAkhir: num(read("I", rowNo)),
    };
    const npv = {
      bondRate: num(read("J", rowNo)),
      gos: num(read("K", rowNo)),
      resourceRent: num(read("L", rowNo)),
      umurCadangan: num(read("M", rowNo)),
      faktorDiskon: num(read("N", rowNo)),
      npv: num(read("O", rowNo)),
      npvPerStok: num(read("P", rowNo)),
    };
    const moneter = {
      persediaanAwal: num(read("Q", rowNo)),
      pertumbuhan: num(read("R", rowNo)),
      penanaman: num(read("S", rowNo)),
      konversiKerusakan: num(read("T", rowNo)),
      penebangan: num(read("U", rowNo)),
      revaluasi: num(read("V", rowNo)),
      stokAkhir: num(read("W", rowNo)),
      unitRent: num(read("X", rowNo)),
    };

    // Sama seperti perhitungan lama: Persediaan Awal 2021+ mengikuti
    // Persediaan Akhir tahun sebelumnya.
    const values = { ...EMPTY_TIMBER_VALUES, ...stored, persediaanAwal: fisik.persediaanAwal };

    return { year, values, fisik, npv, moneter, formulas };
  });
}

export function timberCellRef(sheet, table, field, year, years) {
  const letter = timberColumnLetter(table, field);
  const index = (years || []).indexOf(Number(year));
  if (!letter || index < 0) return "";
  return `${sheet}!${letter}${index + 2}`;
}

// Pratinjau rumus baru: seluruh lembar dihitung ulang dengan rumus kandidat
// sehingga hasilnya sudah memperhitungkan dampak ke sel lain.
export function previewTimberFormula(options) {
  const { candidate, years } = options;
  if (!candidate) return { error: "Sel rumus tidak dikenali." };
  const letter = timberColumnLetter(candidate.table, candidate.field);
  const index = (years || []).indexOf(Number(candidate.year));
  if (!letter || index < 0) return { error: "Sel rumus tidak ditemukan pada tabel." };

  const byName = buildTimberWorkbook(options);
  const result = computeSheet(byName, candidate.sheet);
  if (!result) return { error: "Lembar tidak ditemukan." };
  const value = result.computed.get(`${index + 1}:${letter}`);
  if (isErrorValue(value)) return { error: `Rumus menghasilkan ${value}.` };
  if (typeof value !== "number") return { error: "Rumus tidak menghasilkan angka." };
  if (!Number.isFinite(value)) return { error: "Hasil rumus bukan angka yang valid." };
  return { value };
}

