const express = require("express");
const fs = require("fs");
const { logAudit } = require("./auditLog");
const { pool } = require("./db");
const { requireRole } = require("./auth");
const ExcelJS = require("exceljs");
const path = require("path");

const REGIONAL_SHEETS = ["Jati Jawa", "Rimba Jawa", "Rimba Luar Jawa"];
const OPENING_STOCK_ENTRY_YEAR = "2020";
const TIMBER_SHEETS = [
  "Jati Jawa",
  "Rimba Jawa",
  "Rimba Luar Jawa",
  "Rekap JJ",
  "Rekap RJ",
  "Rekap RLJ",
  "Rekap",
];
const TIMBER_INPUT_FIELDS = [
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

// Sel formula pada lembar regional LK Timber yang boleh diubah admin lewat
// dialog "Ubah Rumus". Harus sejalan dengan TIMBER_GRID_LAYOUT di
// client/src/neracaTimberFormulas.js.
const TIMBER_FORMULA_FIELDS = {
  fisik: ["persediaanAwal", "persediaanAkhir", "perkiraanCadangan", "lajuPersediaanAkhir"],
  npv: ["resourceRent", "umurCadangan", "faktorDiskon", "npv", "npvPerStok"],
  moneter: [
    "persediaanAwal",
    "pertumbuhan",
    "penanaman",
    "konversiKerusakan",
    "penebangan",
    "revaluasi",
    "stokAkhir",
    "unitRent",
  ],
};

// Teks label dari sel Excel: mendukung string, angka, richText, hyperlink, dan
// hasil formula. String() biasa akan menghasilkan "[object Object]" untuk sel
// berformat (mis. label "NPV per stok akhir (Rp/m3)" pada workbook Timber).
function cellText(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  if (typeof v === "object") {
    if (Array.isArray(v.richText)) return v.richText.map((r) => (r && r.text) || "").join("");
    if (v.text !== undefined) return v.text === null ? "" : String(v.text);
    if (v.result !== undefined && v.result !== null) return String(v.result);
    if (v.hyperlink !== undefined) return String(v.hyperlink);
  }
  return String(v);
}

// Baris INPUT yang boleh diimpor dari Excel. Baris turunan (perubahanNeto,
// persediaanAkhir, laju pertumbuhan, seluruh Neraca Moneter, agregat Indonesia)
// TIDAK diimpor karena selalu dihitung ulang oleh engine agar konsisten.
const PHYSICAL_INPUT_ROWS = [
  { id: "persediaanAwal", label: "1. Persediaan Awal", satuan: "000 MÂ³" },
  { id: "pertumbuhan", label: "2. Pertumbuhan Alami", satuan: "000 MÂ³" },
  { id: "penanaman", label: "3. Penanaman (Reboisasi)", satuan: "000 MÂ³" },
  { id: "konversiKerusakan", label: "4. Konversi & Kerusakan", satuan: "000 MÂ³" },
  { id: "penebangan", label: "5. Penebangan (Produksi Kayu)", satuan: "000 MÂ³" },
];
const RENT_INPUT_ROWS = [{ id: "unitRent", label: "Unit Rent Kayu", satuan: "Rp / MÂ³" }];
const REGIONAL_ROW_SECTION = {
  persediaanAwal: "physical",
  pertumbuhan: "physical",
  penanaman: "physical",
  konversiKerusakan: "physical",
  penebangan: "physical",
  unitRent: "rent",
};

function isOpeningStockAutoYear(year, yearIndex) {
  return yearIndex > 0 && String(year) !== OPENING_STOCK_ENTRY_YEAR;
}

// Pemetaan label baris pada workbook LK Neraca Hutan asli (format lama) ke id
// baris input internal. "STOP" menandai mulai blok Neraca Moneter yang barisnya
// BERLABEL SAMA namun nilainya turunan, sehingga tidak boleh diimpor.
function classifyOriginalRow(label) {
  const s = cellText(label).trim().toLowerCase().replace(/\s+/g, " ");
  if (!s) return null;
  if (s.includes("neraca moneter")) return "STOP";
  if (s.includes("unit rent")) {
    if (s.includes("pertumbuhan")) return null;
    return "unitRent";
  }
  const m = s.match(/^(\d)\.\s*(.+)$/);
  if (m) {
    const rest = m[2];
    if (m[1] === "1" && rest.includes("persediaan awal")) return "persediaanAwal";
    if (m[1] === "2" && rest.includes("pertumbuhan")) return "pertumbuhan";
    if (m[1] === "3" && rest.includes("penanaman")) return "penanaman";
    if (m[1] === "4" && rest.includes("konversi")) return "konversiKerusakan";
    if (m[1] === "5" && rest.includes("penebangan")) return "penebangan";
  }
  return null;
}

// Pemetaan label KOMPONEN (kolom header pada layout tertranspose, mis. workbook
// LK Timber: tahun di kolom A, komponen di baris "Rincian"). Bergerak tanpa
// nomor urut, jadi dicocokkan berbasis kata kunci.
function classifyColumnLabel(label) {
  const s = cellText(label).trim().toLowerCase().replace(/\s+/g, " ");
  if (!s) return null;
  if (s.includes("unit rent")) return s.includes("pertumbuhan") ? null : "unitRent";
  // Workbook Timber: kolom hasil NPV dibagi stok akhir (Rp/m3) itulah Unit Rent
  // yang dipakai Tabel 3-nya (di sheet Jati Jawa kolom ini dilabeli "Unit Rent").
  if (s.includes("npv per stok")) return "unitRent";
  if (s.includes("resource rent")) return null;
  if (s.includes("persediaan akhir")) return null;
  if (s.includes("persediaan awal")) return "persediaanAwal";
  if (s.includes("pertumbuhan") || s.includes("growth")) {
    if (s.includes("laju") || s.includes("rate")) return null;
    return "pertumbuhan";
  }
  if (s.includes("penanaman") || s.includes("planting")) return "penanaman";
  if (s.includes("konversi") || s.includes("losses")) return "konversiKerusakan";
  if (s.includes("penebangan") || s.includes("harvest")) return "penebangan";
  return null;
}

function resolveTimberTemplatePath() {
  const dir = path.join(__dirname, "storage", "templates");
  const candidates = [
    "LK kayu atau timber .xlsx",
    "LK kayu atau timber.xlsx",
    "LK Kayu atau Timber.xlsx",
    "1. LK Kayu atau Timber (1).xlsx",
    "2. LK Timber.xlsx",
  ];
  for (const name of candidates) {
    const full = path.join(dir, name);
    if (fs.existsSync(full)) return { full, name };
  }
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const match = files.find((f) => /lk.*kayu.*timber|timber/i.test(f) && /\.xlsx$/i.test(f));
  if (match) return { full: path.join(dir, match), name: match };
  const err = new Error("File acuan LK Kayu/Timber (.xlsx) tidak ditemukan di folder server/storage/templates.");
  err.status = 404;
  throw err;
}

async function readTimberTemplateDefaults(templatePathArg) {
  const templatePath = templatePathArg || resolveTimberTemplatePath().full;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(templatePath);
  const defaults = new Map();
  const physicalFields = new Set([
    "persediaanAwal",
    "pertumbuhan",
    "penanaman",
    "konversiKerusakan",
    "penebangan",
  ]);

  REGIONAL_SHEETS.forEach((sheetName) => {
    const sheet = workbook.getWorksheet(sheetName);
    if (!sheet) throw new Error(`Sheet "${sheetName}" tidak ada di workbook LK Timber bawaan.`);

    let section = null;
    let columns = {};
    for (let rowNumber = 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
      const row = sheet.getRow(rowNumber);
      const firstText = cellText(row.getCell(1).value).trim();
      const title = firstText.toLowerCase().match(/^tabel\s*([123])\b/);
      if (title) {
        section = title[1] === "1" ? "physical" : title[1] === "2" ? "npv" : null;
        columns = {};
        continue;
      }

      const headerCells = [];
      row.eachCell({ includeEmpty: false }, (cell, columnNumber) => {
        headerCells.push({ cell, columnNumber, label: cellText(cell.value).trim().toLowerCase() });
      });
      const rateHeader = headerCells.find(({ label }) =>
        /discount rate|government bond/.test(label)
      );
      if (rateHeader) {
        section = "npv";
        const gosHeader = headerCells.find(({ label }) => /gos\s+per\s+unit/.test(label));
        const resourceRentHeader = headerCells.find(({ label }) => /resource rent/.test(label));
        const gosColumn = gosHeader ? gosHeader.columnNumber : rateHeader.columnNumber + 1;
        columns = { [rateHeader.columnNumber]: "bondRate" };
        if (!resourceRentHeader || gosColumn < resourceRentHeader.columnNumber) {
          columns[gosColumn] = "gos";
        }
        continue;
      }

      if (section !== "npv" && section !== null) {
        const physicalColumns = {};
        headerCells.forEach(({ cell, columnNumber }) => {
          const field = classifyColumnLabel(cell.value);
          if (physicalFields.has(field)) physicalColumns[columnNumber] = field;
        });
        if (Object.keys(physicalColumns).length) {
          section = "physical";
          columns = physicalColumns;
          continue;
        }
      }

      if (!section || !/^\d{4}$/.test(firstText)) continue;
      const year = Number(firstText);
      let values = defaults.get(`${sheetName}::${year}`);
      if (!values) {
        values = {};
        defaults.set(`${sheetName}::${year}`, values);
      }
      Object.entries(columns).forEach(([columnNumber, field]) => {
        if (field === "persediaanAwal" && year > 2020) return;
        const cellValue = row.getCell(Number(columnNumber)).value;
        const raw =
          cellValue && typeof cellValue === "object" && cellValue.result !== undefined
            ? cellValue.result
            : cellValue;
        const numeric = raw === null || raw === undefined || raw === "" ? 0 : Number(raw);
        values[field] = Number.isFinite(numeric) ? numeric : 0;
      });
    }
  });
  return defaults;
}

// Pemetaan baris sheet "Data Penunjang" workbook LK asli (label di kolom B) ke id
// record internal. Hanya record yang dikenal aplikasi yang diimpor.
function matchPenunjangRecord(label, unit) {
  const s = cellText(label).trim().toLowerCase().replace(/\s+/g, " ");
  const u = cellText(unit).trim().toLowerCase().replace(/\s+/g, " ");
  if (!s) return null;
  if (s.includes("kebakaran")) {
    // Hanya baris LUAS kebakaran (Ha). Baris "Kebakaran" lain di sheet ini
    // adalah nilai kerugian (000 Rp / 000 M3) atau turunan (+ konversi, luar Jawa).
    if (u && u !== "ha") return null;
    if (!s.includes("luas kebakaran")) return null;
    if (s.includes("konversi") || s.includes("luar jawa")) return null;
    return "luas_kebakaran";
  }
  if (s.includes("realisasi reboisasi")) {
    if (u && u !== "ha") return null;
    return "reboisasi";
  }
  if (s.includes("produksi kayu bulat")) {
    if (u && u !== "m3") return null;
    return "produksi_kayu_bulat";
  }
  if (s.includes("rate of return") || s.includes("imbal hasil") || s.includes("govt bond")) {
    return "rate_of_return";
  }
  return null;
}

// Sheet "lebar" sumber Unit Rent / GOS per unit (Rp/MÂ³) untuk beberapa komoditas
// sekaligus (mis. sheet "GOS per unit" workbook LK Timber): nama komoditas ada di
// baris header per blok kolom, kolom Rp/MÂ³ berada di dalam blok tsb, dan daftar
// tahun berjalan di kolom A.
function detectWideUnitRent(ws, includeHidden) {
  const txt = cellText;
  const norm = (x) => txt(x).trim().replace(/\s+/g, " ").toLowerCase();

  const commodityCols = {};
  for (let r = 1; r <= Math.min(ws.rowCount, 3); r++) {
    ws.getRow(r).eachCell({ includeEmpty: false }, (cell, col) => {
      if (!includeHidden && ws.getColumn(col).hidden) return;
      const c = REGIONAL_SHEETS.find((s) => norm(cell.value) === s.toLowerCase());
      if (c && commodityCols[c] === undefined) commodityCols[c] = col;
    });
  }
  const entries = Object.entries(commodityCols).sort((a, b) => a[1] - b[1]);
  if (entries.length === 0) return null;

  const rentCol = {};
  for (let i = 0; i < entries.length; i++) {
    const [c, start] = entries[i];
    const end = i + 1 < entries.length ? entries[i + 1][1] : ws.columnCount + 1;
    for (let col = start; col < end; col++) {
      if (!includeHidden && ws.getColumn(col).hidden) continue;
      const h = `${norm(ws.getRow(1).getCell(col).value)} ${norm(ws.getRow(2).getCell(col).value)}`;
      if (h.includes("gos per unit") || h.includes("unit rent") || h.includes("rp/m3") || h.includes("rp / m3")) {
        rentCol[c] = col;
        break;
      }
    }
  }
  if (Object.keys(rentCol).length === 0) return null;

  const out = {};
  for (let r = 1; r <= ws.rowCount; r++) {
    if (!includeHidden && ws.getRow(r).hidden) continue;
    const m = txt(ws.getRow(r).getCell(1).value).trim().match(/^(\d{4})/);
    if (!m) continue;
    Object.entries(rentCol).forEach(([c, col]) => {
      const val = toNumber(ws.getRow(r).getCell(col).value);
      if (val === null) return;
      (out[c] = out[c] || {})[m[1]] = val;
    });
  }
  return Object.keys(out).length ? out : null;
}

function round2(val) {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 100) / 100;
}

function round4(val) {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 10000) / 10000;
}

function calculateRegionalSheet(sheetData) {
  const years = sheetData.years || [];
  if (years.length === 0) return sheetData;

  const phys = sheetData.physical || {};
  const rent = sheetData.rent || {};
  const mon = sheetData.monetary || {};

  phys.persediaanAwal = phys.persediaanAwal || {};
  phys.pertumbuhan = phys.pertumbuhan || {};
  phys.penanaman = phys.penanaman || {};
  phys.konversiKerusakan = phys.konversiKerusakan || {};
  phys.penebangan = phys.penebangan || {};
  phys.perubahanNeto = {};
  phys.persediaanAkhir = {};
  phys.perkiraanCadangan = {};
  phys.lajuPertumbuhanAkhir = {};

  rent.unitRent = rent.unitRent || {};
  rent.pertumbuhanUnitRent = {};

  mon.persediaanAwal = mon.persediaanAwal || {};
  mon.pertumbuhan = {};
  mon.penanaman = {};
  mon.konversiKerusakan = {};
  mon.penebangan = {};
  mon.perubahanNeto = {};
  mon.revaluasi = {};
  mon.persediaanAkhir = {};
  mon.lajuPertumbuhanAkhir = {};

  sheetData.physical = phys;
  sheetData.rent = rent;
  sheetData.monetary = mon;

  for (let i = 0; i < years.length; i++) {
    const yr = years[i];
    const prevYr = i > 0 ? years[i - 1] : null;

    if (isOpeningStockAutoYear(yr, i) && prevYr) {
      phys.persediaanAwal[yr] = phys.persediaanAkhir[prevYr] !== undefined ? phys.persediaanAkhir[prevYr] : 0;
    } else if (i > 0 && prevYr && phys.persediaanAwal[yr] === undefined) {
      phys.persediaanAwal[yr] = phys.persediaanAkhir[prevYr] !== undefined ? phys.persediaanAkhir[prevYr] : 0;
    } else if (i === 0 || phys.persediaanAwal[yr] === null || phys.persediaanAwal[yr] === "") {
      phys.persediaanAwal[yr] = parseFloat(phys.persediaanAwal[yr]) || 0;
    }

    const awalFisik = parseFloat(phys.persediaanAwal[yr]) || 0;
    const tumbuhFisik = parseFloat(phys.pertumbuhan[yr]) || 0;
    const tanamFisik = parseFloat(phys.penanaman[yr]) || 0;
    const konversiFisik = parseFloat(phys.konversiKerusakan[yr]) || 0;
    const tebangFisik = parseFloat(phys.penebangan[yr]) || 0;

    const netoFisik = round2(tumbuhFisik + tanamFisik - konversiFisik - tebangFisik);
    phys.perubahanNeto[yr] = netoFisik;

    const akhirFisik = round2(awalFisik + netoFisik);
    phys.persediaanAkhir[yr] = akhirFisik;
    phys.perkiraanCadangan[yr] = tebangFisik > 0 ? round2(akhirFisik / tebangFisik) : 0;

    if (i > 0 && prevYr && phys.persediaanAkhir[prevYr]) {
      const prevAkhirFisik = phys.persediaanAkhir[prevYr];
      phys.lajuPertumbuhanAkhir[yr] = round4(((akhirFisik - prevAkhirFisik) / prevAkhirFisik) * 100);
    } else {
      phys.lajuPertumbuhanAkhir[yr] = 0;
    }

    const curRent = parseFloat(rent.unitRent[yr]) || 0;
    if (i > 0 && prevYr && rent.unitRent[prevYr]) {
      const prevRent = parseFloat(rent.unitRent[prevYr]) || 0;
      rent.pertumbuhanUnitRent[yr] = prevRent !== 0 ? round4(((curRent - prevRent) / prevRent) * 100) : 0;
    } else {
      rent.pertumbuhanUnitRent[yr] = 0;
    }

    if (i > 0 && prevYr) {
      mon.persediaanAwal[yr] = mon.persediaanAkhir[prevYr] !== undefined ? mon.persediaanAkhir[prevYr] : 0;
    } else if (mon.persediaanAwal[yr] === undefined || mon.persediaanAwal[yr] === null || mon.persediaanAwal[yr] === "") {
      mon.persediaanAwal[yr] = round2((awalFisik * curRent) / 1000000);
    } else {
      mon.persediaanAwal[yr] = parseFloat(mon.persediaanAwal[yr]) || 0;
    }

    const awalMoneter = parseFloat(mon.persediaanAwal[yr]) || 0;

    const tumbuhMoneter = round2((tumbuhFisik * curRent) / 1000000);
    const tanamMoneter = round2((tanamFisik * curRent) / 1000000);
    const konversiMoneter = round2((konversiFisik * curRent) / 1000000);
    const tebangMoneter = round2((tebangFisik * curRent) / 1000000);
    const netoMoneter = round2((netoFisik * curRent) / 1000000);

    mon.pertumbuhan[yr] = tumbuhMoneter;
    mon.penanaman[yr] = tanamMoneter;
    mon.konversiKerusakan[yr] = konversiMoneter;
    mon.penebangan[yr] = tebangMoneter;
    mon.perubahanNeto[yr] = netoMoneter;

    let reval = 0;
    if (i > 0 && prevYr && rent.unitRent[prevYr]) {
      const prevRent = parseFloat(rent.unitRent[prevYr]) || 0;
      reval = round2((awalFisik * (curRent - prevRent)) / 1000000);
    } else {
      reval = parseFloat(mon.revaluasi[yr]) || 0;
    }
    mon.revaluasi[yr] = reval;

    const akhirMoneter = round2(awalMoneter + netoMoneter + reval);
    mon.persediaanAkhir[yr] = akhirMoneter;

    if (i > 0 && prevYr && mon.persediaanAkhir[prevYr]) {
      const prevAkhirMon = mon.persediaanAkhir[prevYr];
      mon.lajuPertumbuhanAkhir[yr] = prevAkhirMon !== 0 ? round4(((akhirMoneter - prevAkhirMon) / prevAkhirMon) * 100) : 0;
    } else {
      mon.lajuPertumbuhanAkhir[yr] = 0;
    }
  }

  return sheetData;
}

function calculateNationalSheet(allSheets, years) {
  const jj = allSheets["Jati Jawa"];
  const rj = allSheets["Rimba Jawa"];
  const rlj = allSheets["Rimba Luar Jawa"];

  const indonesia = {
    name: "Indonesia",
    commodity: "Rekap Nasional",
    region: "Indonesia",
    years: [...years],
    physical: {
      persediaanAwal: {},
      pertumbuhan: {},
      penanaman: {},
      konversiKerusakan: {},
      penebangan: {},
      perubahanNeto: {},
      persediaanAkhir: {},
      perkiraanCadangan: {},
      lajuPertumbuhanAkhir: {},
    },
    rent: {
      unitRent: {},
      pertumbuhanUnitRent: {},
    },
    monetary: {
      persediaanAwal: {},
      pertumbuhan: {},
      penanaman: {},
      konversiKerusakan: {},
      penebangan: {},
      perubahanNeto: {},
      revaluasi: {},
      persediaanAkhir: {},
      lajuPertumbuhanAkhir: {},
    },
  };

  for (let i = 0; i < years.length; i++) {
    const yr = years[i];
    const prevYr = i > 0 ? years[i - 1] : null;

    const awal = round2((jj.physical.persediaanAwal[yr] || 0) + (rj.physical.persediaanAwal[yr] || 0) + (rlj.physical.persediaanAwal[yr] || 0));
    const tumbuh = round2((jj.physical.pertumbuhan[yr] || 0) + (rj.physical.pertumbuhan[yr] || 0) + (rlj.physical.pertumbuhan[yr] || 0));
    const tanam = round2((jj.physical.penanaman[yr] || 0) + (rj.physical.penanaman[yr] || 0) + (rlj.physical.penanaman[yr] || 0));
    const konversi = round2((jj.physical.konversiKerusakan[yr] || 0) + (rj.physical.konversiKerusakan[yr] || 0) + (rlj.physical.konversiKerusakan[yr] || 0));
    const tebang = round2((jj.physical.penebangan[yr] || 0) + (rj.physical.penebangan[yr] || 0) + (rlj.physical.penebangan[yr] || 0));
    const neto = round2((jj.physical.perubahanNeto[yr] || 0) + (rj.physical.perubahanNeto[yr] || 0) + (rlj.physical.perubahanNeto[yr] || 0));
    const akhir = round2((jj.physical.persediaanAkhir[yr] || 0) + (rj.physical.persediaanAkhir[yr] || 0) + (rlj.physical.persediaanAkhir[yr] || 0));

    indonesia.physical.persediaanAwal[yr] = awal;
    indonesia.physical.pertumbuhan[yr] = tumbuh;
    indonesia.physical.penanaman[yr] = tanam;
    indonesia.physical.konversiKerusakan[yr] = konversi;
    indonesia.physical.penebangan[yr] = tebang;
    indonesia.physical.perubahanNeto[yr] = neto;
    indonesia.physical.persediaanAkhir[yr] = akhir;
    indonesia.physical.perkiraanCadangan[yr] = tebang > 0 ? round2(akhir / tebang) : 0;

    if (i > 0 && prevYr && indonesia.physical.persediaanAkhir[prevYr]) {
      const prevAkhir = indonesia.physical.persediaanAkhir[prevYr];
      indonesia.physical.lajuPertumbuhanAkhir[yr] = round4(((akhir - prevAkhir) / prevAkhir) * 100);
    } else {
      indonesia.physical.lajuPertumbuhanAkhir[yr] = 0;
    }

    const awalMon = round2((jj.monetary.persediaanAwal[yr] || 0) + (rj.monetary.persediaanAwal[yr] || 0) + (rlj.monetary.persediaanAwal[yr] || 0));
    const tumbuhMon = round2((jj.monetary.pertumbuhan[yr] || 0) + (rj.monetary.pertumbuhan[yr] || 0) + (rlj.monetary.pertumbuhan[yr] || 0));
    const tanamMon = round2((jj.monetary.penanaman[yr] || 0) + (rj.monetary.penanaman[yr] || 0) + (rlj.monetary.penanaman[yr] || 0));
    const konversiMon = round2((jj.monetary.konversiKerusakan[yr] || 0) + (rj.monetary.konversiKerusakan[yr] || 0) + (rlj.monetary.konversiKerusakan[yr] || 0));
    const tebangMon = round2((jj.monetary.penebangan[yr] || 0) + (rj.monetary.penebangan[yr] || 0) + (rlj.monetary.penebangan[yr] || 0));
    const netoMon = round2((jj.monetary.perubahanNeto[yr] || 0) + (rj.monetary.perubahanNeto[yr] || 0) + (rlj.monetary.perubahanNeto[yr] || 0));
    const revalMon = round2((jj.monetary.revaluasi[yr] || 0) + (rj.monetary.revaluasi[yr] || 0) + (rlj.monetary.revaluasi[yr] || 0));
    const akhirMon = round2((jj.monetary.persediaanAkhir[yr] || 0) + (rj.monetary.persediaanAkhir[yr] || 0) + (rlj.monetary.persediaanAkhir[yr] || 0));

    indonesia.monetary.persediaanAwal[yr] = awalMon;
    indonesia.monetary.pertumbuhan[yr] = tumbuhMon;
    indonesia.monetary.penanaman[yr] = tanamMon;
    indonesia.monetary.konversiKerusakan[yr] = konversiMon;
    indonesia.monetary.penebangan[yr] = tebangMon;
    indonesia.monetary.perubahanNeto[yr] = netoMon;
    indonesia.monetary.revaluasi[yr] = revalMon;
    indonesia.monetary.persediaanAkhir[yr] = akhirMon;

    if (i > 0 && prevYr && indonesia.monetary.persediaanAkhir[prevYr]) {
      const prevAkhirMon = indonesia.monetary.persediaanAkhir[prevYr];
      indonesia.monetary.lajuPertumbuhanAkhir[yr] = round4(((akhirMon - prevAkhirMon) / prevAkhirMon) * 100);
    } else {
      indonesia.monetary.lajuPertumbuhanAkhir[yr] = 0;
    }

    if (akhir > 0) {
      indonesia.rent.unitRent[yr] = round2((akhirMon * 1000000) / akhir);
    } else {
      indonesia.rent.unitRent[yr] = 0;
    }
  }

  indonesia.rent.pertumbuhanUnitRent = {};
  for (let i = 0; i < years.length; i++) {
    const yr = years[i];
    const prevYr = i > 0 ? years[i - 1] : null;
    if (i > 0 && prevYr && indonesia.rent.unitRent[prevYr]) {
      const prevRent = indonesia.rent.unitRent[prevYr];
      const curRent = indonesia.rent.unitRent[yr];
      indonesia.rent.pertumbuhanUnitRent[yr] = prevRent !== 0 ? round4(((curRent - prevRent) / prevRent) * 100) : 0;
    } else {
      indonesia.rent.pertumbuhanUnitRent[yr] = 0;
    }
  }

  allSheets.Indonesia = indonesia;
  return indonesia;
}

function recalculateAll(data) {
  const sheets = data.sheets;
  const years = data.years;

  REGIONAL_SHEETS.forEach((sh) => {
    if (sheets[sh]) calculateRegionalSheet(sheets[sh]);
  });

  calculateNationalSheet(sheets, years);

  return data;
}

function getInitialSpreadsheetData() {
  const years = [
    "2014", "2015", "2016", "2017", "2018",
    "2019", "2020", "2021", "2022", "2023", "2024",
  ];

  const data = {
    meta: {
      title: "Sistem Pengolahan & Input Neraca Fisik & Moneter Hutan (Sisnerling)",
      version: "2.0.0",
      description: "Spreadsheet input data & pengolahan otomatis dengan formula di belakang layar.",
    },
    years,
    sheets: {
      "Jati Jawa": {
        name: "Jati Jawa",
        commodity: "Kayu Jati",
        region: "Pulau Jawa",
        years: [...years],
        physical: {
          persediaanAwal: { 2014: 108342.5 },
          pertumbuhan: {
            2014: 4912.4, 2015: 4945.1, 2016: 4980.2, 2017: 5012.8, 2018: 5030.5,
            2019: 5045.2, 2020: 5062.1, 2021: 5074.8, 2022: 5082.3, 2023: 5090.1, 2024: 5096.8,
          },
          penanaman: {
            2014: 25.4, 2015: 22.1, 2016: 18.9, 2017: 17.2, 2018: 16.5,
            2019: 15.8, 2020: 15.2, 2021: 14.8, 2022: 14.5, 2023: 14.2, 2024: 14.1,
          },
          konversiKerusakan: {
            2014: 412.3, 2015: 450.8, 2016: 480.2, 2017: 510.6, 2018: 540.2,
            2019: 570.4, 2020: 600.1, 2021: 625.3, 2022: 648.5, 2023: 668.2, 2024: 686.8,
          },
          penebangan: {
            2014: 445.6, 2015: 430.2, 2016: 420.5, 2017: 415.3, 2018: 410.2,
            2019: 408.5, 2020: 405.1, 2021: 402.4, 2022: 400.1, 2023: 397.8, 2024: 395.5,
          },
        },
        rent: {
          unitRent: {
            2014: 142500, 2015: 145752, 2016: 148200, 2017: 151400, 2018: 154800,
            2019: 158200, 2020: 161500, 2021: 165200, 2022: 169100, 2023: 173400, 2024: 178200,
          },
        },
        monetary: {
          persediaanAwal: { 2014: 15438.8 },
        },
      },
      "Rimba Jawa": {
        name: "Rimba Jawa",
        commodity: "Kayu Rimba",
        region: "Pulau Jawa",
        years: [...years],
        physical: {
          persediaanAwal: { 2014: 435120.4 },
          pertumbuhan: {
            2014: 17120.5, 2015: 17250.2, 2016: 17400.1, 2017: 17550.8, 2018: 17680.4,
            2019: 17800.2, 2020: 17920.5, 2021: 18010.2, 2022: 18090.5, 2023: 18150.2, 2024: 18205.3,
          },
          penanaman: {
            2014: 85.2, 2015: 72.4, 2016: 60.1, 2017: 48.5, 2018: 39.2,
            2019: 31.4, 2020: 25.1, 2021: 20.4, 2022: 17.8, 2023: 15.6, 2024: 14.2,
          },
          konversiKerusakan: {
            2014: 380.5, 2015: 410.2, 2016: 445.6, 2017: 480.1, 2018: 510.4,
            2019: 535.8, 2020: 558.2, 2021: 575.4, 2022: 588.6, 2023: 595.4, 2024: 600.2,
          },
          penebangan: {
            2014: 520.1, 2015: 505.4, 2016: 490.2, 2017: 475.6, 2018: 460.1,
            2019: 448.2, 2020: 435.6, 2021: 425.1, 2022: 418.4, 2023: 412.5, 2024: 408.1,
          },
        },
        rent: {
          unitRent: {
            2014: 34500, 2015: 35800, 2016: 37200, 2017: 38900, 2018: 40500,
            2019: 42100, 2020: 43800, 2021: 45600, 2022: 47500, 2023: 49600, 2024: 51800,
          },
        },
        monetary: {
          persediaanAwal: { 2014: 15011.7 },
        },
      },
      "Rimba Luar Jawa": {
        name: "Rimba Luar Jawa",
        commodity: "Kayu Rimba",
        region: "Luar Jawa",
        years: [...years],
        physical: {
          persediaanAwal: { 2014: 4215800.0 },
          pertumbuhan: {
            2014: 25100.0, 2015: 24800.0, 2016: 24500.0, 2017: 24200.0, 2018: 23950.0,
            2019: 23750.0, 2020: 23600.0, 2021: 23500.0, 2022: 23420.0, 2023: 23350.0, 2024: 23297.3,
          },
          penanaman: {
            2014: 6800.0, 2015: 6950.0, 2016: 7100.0, 2017: 7250.0, 2018: 7380.0,
            2019: 7480.0, 2020: 7550.0, 2021: 7600.0, 2022: 7640.0, 2023: 7670.0, 2024: 7699.3,
          },
          konversiKerusakan: {
            2014: 145000.0, 2015: 138000.0, 2016: 130000.0, 2017: 122000.0, 2018: 115000.0,
            2019: 109000.0, 2020: 104000.0, 2021: 100500.0, 2022: 98000.0, 2023: 96200.0, 2024: 95017.5,
          },
          penebangan: {
            2014: 46800.0, 2015: 47500.0, 2016: 48400.0, 2017: 49500.0, 2018: 50600.0,
            2019: 51500.0, 2020: 52300.0, 2021: 53000.0, 2022: 53600.0, 2023: 54100.0, 2024: 54503.7,
          },
        },
        rent: {
          unitRent: {
            2014: 28500, 2015: 29800, 2016: 31200, 2017: 32600, 2018: 34100,
            2019: 35800, 2020: 37500, 2021: 39200, 2022: 41000, 2023: 43100, 2024: 45200,
          },
        },
        monetary: {
          persediaanAwal: { 2014: 120150.3 },
        },
      },
      "Data Penunjang": {
        name: "Data Penunjang & Parameter",
        commodity: "Parameter Makro & Fisik",
        region: "Nasional",
        years: [...years],
        records: [
          {
            id: "luas_kebakaran",
            name: "Luas Kebakaran Hutan Indonesia",
            satuan: "Ha",
            values: {
              2014: 44090, 2015: 2611411, 2016: 438360, 2017: 165484, 2018: 510564,
              2019: 1649258, 2020: 296942, 2021: 358867, 2022: 204894, 2023: 1161193, 2024: 130955,
            },
          },
          {
            id: "reboisasi",
            name: "Realisasi Reboisasi (Penanaman)",
            satuan: "Ha",
            values: {
              2014: 158200, 2015: 162400, 2016: 171500, 2017: 185200, 2018: 198400,
              2019: 210500, 2020: 225400, 2021: 238900, 2022: 247500, 2023: 252100, 2024: 257098,
            },
          },
          {
            id: "produksi_kayu_bulat",
            name: "Produksi Kayu Bulat Indonesia",
            satuan: "M3",
            values: {
              2014: 24500000, 2015: 25200000, 2016: 26100000, 2017: 27300000, 2018: 28500000,
              2019: 29400000, 2020: 30100000, 2021: 30800000, 2022: 31400000, 2023: 31800000, 2024: 32071074,
            },
          },
          {
            id: "rate_of_return",
            name: "Tingkat Imbal Hasil (Govt Bond Rate - CPI)",
            satuan: "%",
            values: {
              2014: 4.12, 2015: 4.35, 2016: 4.2, 2017: 3.95, 2018: 4.45,
              2019: 4.1, 2020: 3.75, 2021: 3.6, 2022: 3.85, 2023: 3.9, 2024: 3.95,
            },
          },
        ],
      },
    },
  };

  return recalculateAll(data);
}

let state = null;

const DEFAULT_DATASET_NAME = "Baseline (Acuan BPS)";
const NERACA_STATE_KEY = "default";

async function save() {
  if (!state) return;
  state.meta = state.meta || {};
  state.meta.updatedAt = new Date().toISOString();
  await pool.query(
    `INSERT INTO neraca_hutan_state (state_key, state_json) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE state_json = VALUES(state_json)`,
    [NERACA_STATE_KEY, JSON.stringify(state)]
  );
}

async function initNeracaState() {
  const [[row]] = await pool.query(
    "SELECT state_json FROM neraca_hutan_state WHERE state_key = ?",
    [NERACA_STATE_KEY]
  );
  if (row && row.state_json) {
    const normalized = normalizeState(
      typeof row.state_json === "string" ? JSON.parse(row.state_json) : row.state_json
    );
    if (normalized) {
      state = normalized;
      return state;
    }
  }
  state = freshState();
  await save();
  return state;
}

function newDatasetId() {
  return "ds_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function makeDataset(name, source, data, extra) {
  const now = new Date().toISOString();
  return { id: newDatasetId(), name, source, createdAt: now, updatedAt: now, data, ...(extra || {}) };
}

// Normalisasi state: dukung format lama (single { years, sheets }) -> multi-dataset.
function normalizeState(raw) {
  if (raw && Array.isArray(raw.datasets) && raw.datasets.length) {
    raw.activeDatasetId = raw.datasets.some((d) => d.id === raw.activeDatasetId)
      ? raw.activeDatasetId
      : raw.datasets[0].id;
    raw.datasets.forEach((d) => {
      if (!d.data || !Array.isArray(d.data.years) || !d.data.sheets) {
        d.data = getInitialSpreadsheetData();
      }
      recalculateAll(d.data);
    });
    return raw;
  }
  if (raw && raw.sheets && raw.years) {
    const legacy = { meta: raw.meta || {}, years: raw.years, sheets: raw.sheets };
    const ds = makeDataset(DEFAULT_DATASET_NAME, "baseline", legacy);
    return { meta: raw.meta || {}, activeDatasetId: ds.id, datasets: [ds] };
  }
  return null;
}

function freshState() {
  const ds = makeDataset(DEFAULT_DATASET_NAME, "baseline", getInitialSpreadsheetData());
  return {
    meta: { title: "Sistem Pengolahan & Input Neraca Fisik & Moneter Hutan (Sisnerling)" },
    activeDatasetId: ds.id,
    datasets: [ds],
  };
}

function loadOrInit() {
  if (!state) {
    state = freshState();
    save().catch((err) => console.error("[neraca] gagal menyimpan state awal:", err.message));
  }
  return state;
}

function datasetList() {
  const s = loadOrInit();
  return s.datasets.map((d) => ({
    id: d.id,
    name: d.name,
    source: d.source,
    sourceFilename: d.sourceFilename || null,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    years: (d.data && d.data.years) || [],
    includeHidden: d.includeHidden,
  }));
}

function activeDataset() {
  const s = loadOrInit();
  return s.datasets.find((d) => d.id === s.activeDatasetId) || s.datasets[0];
}

function getDataset(id) {
  if (!id) return activeDataset();
  const dataset = loadOrInit().datasets.find((d) => d.id === id);
  if (!dataset) {
    const err = new Error("Dataset tujuan tidak ditemukan!");
    err.status = 404;
    throw err;
  }
  return dataset;
}

function activeData() {
  return activeDataset().data;
}

function getNeracaCellValue(cell) {
  if (
    !cell ||
    !cell.datasetId ||
    !cell.sheet ||
    !cell.section ||
    !cell.row ||
    !cell.year
  ) {
    const err = new Error("Identitas sel neraca yang akan dipulihkan tidak lengkap.");
    err.status = 400;
    throw err;
  }
  const ds = getDataset(cell.datasetId);
  const sheetObj = ds.data.sheets[cell.sheet];
  if (!sheetObj) {
    const err = new Error(`Sheet "${cell.sheet}" tidak ditemukan pada dataset yang akan dipulihkan.`);
    err.status = 404;
    throw err;
  }
  if (cell.section === "data_penunjang") {
    if (cell.sheet !== "Data Penunjang") {
      const err = new Error("Sheet data penunjang pada snapshot tidak valid.");
      err.status = 400;
      throw err;
    }
    const record = (sheetObj.records || []).find((item) => item.id === cell.row);
    if (!record || !ds.data.years.includes(String(cell.year))) {
      const err = new Error("Sel neraca yang akan dipulihkan tidak ditemukan.");
      err.status = 404;
      throw err;
    }
    return record.values[cell.year] ?? 0;
  }
  if (
    !REGIONAL_SHEETS.includes(cell.sheet) ||
    REGIONAL_ROW_SECTION[cell.row] !== cell.section ||
    !ds.data.years.includes(String(cell.year))
  ) {
    const err = new Error("Sel neraca yang akan dipulihkan tidak valid.");
    err.status = 400;
    throw err;
  }
  return sheetObj[cell.section]?.[cell.row]?.[cell.year] ?? 0;
}

function readNeracaCellValues(cells) {
  if (!Array.isArray(cells) || !cells.length) {
    const err = new Error("Snapshot perubahan neraca tidak valid.");
    err.status = 400;
    throw err;
  }
  return cells.map((cell) => ({ ...cell, value: getNeracaCellValue(cell) }));
}

async function applyNeracaCellValues(cells) {
  const current = readNeracaCellValues(cells);
  if (cells.some((cell) => !Number.isFinite(Number(cell.value)))) {
    const err = new Error("Nilai pada snapshot neraca tidak valid.");
    err.status = 400;
    throw err;
  }
  const datasets = new Map();
  cells.forEach((cell) => {
    const ds = getDataset(cell.datasetId);
    if (!datasets.has(ds.id)) datasets.set(ds.id, ds);
    const sheetObj = ds.data.sheets[cell.sheet];
    if (cell.section === "data_penunjang") {
      const record = sheetObj.records.find((item) => item.id === cell.row);
      record.values[cell.year] = Number(cell.value);
    } else {
      if (!sheetObj[cell.section][cell.row]) sheetObj[cell.section][cell.row] = {};
      sheetObj[cell.section][cell.row][cell.year] = Number(cell.value);
    }
  });
  datasets.forEach((ds) => {
    recalculateAll(ds.data);
    ds.updatedAt = new Date().toISOString();
  });
  await save();
  return current;
}

// Response lengkap ke klien: data dataset aktif + daftar dataset.
function neracaResponse(datasetId = null) {
  const dataset = datasetId ? getDataset(datasetId) : activeDataset();
  return {
    ...dataset.data,
    activeDatasetId: dataset.id,
    datasets: datasetList(),
  };
}

async function selectDataset(id) {
  const s = loadOrInit();
  if (!s.datasets.some((d) => d.id === id)) {
    const err = new Error("Dataset tidak ditemukan!");
    err.status = 404;
    throw err;
  }
  s.activeDatasetId = id;
  await save();
  return s;
}

async function renameDataset(id, name) {
  const s = loadOrInit();
  const ds = s.datasets.find((d) => d.id === id);
  if (!ds) {
    const err = new Error("Dataset tidak ditemukan!");
    err.status = 404;
    throw err;
  }
  const clean = String(name || "").trim();
  if (!clean) {
    const err = new Error("Nama dataset tidak boleh kosong!");
    err.status = 400;
    throw err;
  }
  ds.name = clean.slice(0, 120);
  ds.updatedAt = new Date().toISOString();
  await save();
  return s;
}

async function deleteDataset(id) {
  const s = loadOrInit();
  if (s.datasets.length <= 1) {
    const err = new Error("Minimal harus ada satu dataset. Dataset terakhir tidak dapat dihapus.");
    err.status = 400;
    throw err;
  }
  const idx = s.datasets.findIndex((d) => d.id === id);
  if (idx === -1) {
    const err = new Error("Dataset tidak ditemukan!");
    err.status = 404;
    throw err;
  }
  s.datasets.splice(idx, 1);
  if (s.activeDatasetId === id) s.activeDatasetId = s.datasets[0].id;
  await save();
  return s;
}

async function addYear(year, beforeCommit) {
  const ds = activeDataset();
  const data = ds.data;
  let target = year === undefined || year === null ? "" : String(year).trim();
  if (!target) {
    const lastYear = parseInt(data.years[data.years.length - 1], 10);
    target = String(lastYear + 1);
  }
  if (!/^\d+$/.test(target)) {
    const err = new Error("Tahun harus berupa bilangan bulat.");
    err.status = 400;
    throw err;
  }
  const numericTarget = Number(target);
  if (!Number.isInteger(numericTarget) || numericTarget < 1900 || numericTarget > 2100) {
    const err = new Error("Tahun harus berupa bilangan bulat antara 1900 dan 2100.");
    err.status = 400;
    throw err;
  }
  if (data.years.some((value) => Number(value) === numericTarget)) {
    const err = new Error(`Tahun ${target} sudah ada di dalam tabel!`);
    err.status = 400;
    throw err;
  }

  const sortedYears = [...data.years].sort((a, b) => Number(a) - Number(b));
  const latestYear = sortedYears.length ? Number(sortedYears[sortedYears.length - 1]) : null;
  if (latestYear !== null && numericTarget !== latestYear + 1) {
    const err = new Error(
      `Tahun harus berurutan. Tahun terakhir adalah ${latestYear}, jadi tahun berikutnya harus ${latestYear + 1}.`
    );
    err.status = 400;
    throw err;
  }
  const previousYear =
    [...sortedYears].reverse().find((value) => Number(value) < numericTarget) || sortedYears[0] || null;

  if (beforeCommit) await beforeCommit(target, previousYear);

  data.years.push(target);
  data.years.sort((a, b) => Number(a) - Number(b));

  REGIONAL_SHEETS.forEach((shName) => {
    const sh = data.sheets[shName];
    if (!sh) return;
    sh.years = [...data.years];
    PHYSICAL_INPUT_ROWS.concat(RENT_INPUT_ROWS).forEach(({ id }) => {
      const section = id === "unitRent" ? sh.rent : sh.physical;
      if (section && section[id]) section[id][target] = previousYear ? section[id][previousYear] || 0 : 0;
    });
  });

  const dp = data.sheets["Data Penunjang"];
  if (dp && dp.records) {
    dp.years = [...data.years];
    dp.records.forEach((r) => {
      r.values[target] = previousYear ? r.values[previousYear] || 0 : 0;
    });
  }

  recalculateAll(data);
  ds.updatedAt = new Date().toISOString();
  await save();
  return { data, target, previousYear };
}

async function removeYear(year, beforeCommit) {
  const ds = activeDataset();
  const data = ds.data;
  const target = year === undefined || year === null ? "" : String(year).trim();
  if (!/^\d+$/.test(target)) {
    const err = new Error("Tahun harus berupa bilangan bulat.");
    err.status = 400;
    throw err;
  }
  const numericTarget = Number(target);
  if (!Number.isInteger(numericTarget) || numericTarget < 1900 || numericTarget > 2100) {
    const err = new Error("Tahun harus berupa bilangan bulat antara 1900 dan 2100.");
    err.status = 400;
    throw err;
  }
  const matched = data.years.find((value) => Number(value) === numericTarget);
  if (!matched) {
    const err = new Error(`Tahun ${target} tidak ditemukan di dalam tabel!`);
    err.status = 404;
    throw err;
  }
  if (data.years.length <= 1) {
    const err = new Error("Tidak dapat menghapus satu-satunya tahun yang tersedia.");
    err.status = 400;
    throw err;
  }

  if (beforeCommit) await beforeCommit(numericTarget);

  data.years = data.years.filter((value) => Number(value) !== numericTarget);
  Object.values(data.sheets || {}).forEach((sh) => {
    if (!sh || typeof sh !== "object") return;
    if (Array.isArray(sh.years)) sh.years = sh.years.filter((value) => Number(value) !== numericTarget);
    ["physical", "rent", "monetary"].forEach((section) => {
      Object.values(sh[section] || {}).forEach((row) => {
        if (!row || typeof row !== "object") return;
        delete row[matched];
        delete row[String(numericTarget)];
      });
    });
    if (Array.isArray(sh.records)) {
      sh.records.forEach((record) => {
        if (!record || !record.values) return;
        delete record.values[matched];
        delete record.values[String(numericTarget)];
      });
    }
  });

  recalculateAll(data);
  ds.updatedAt = new Date().toISOString();
  await save();
  return { data, target: matched };
}

async function updateCell({ datasetId, sheet, section, row, year, value }) {
  const ds = getDataset(datasetId);
  const data = ds.data;
  const sheetObj = data.sheets[sheet];
  if (!sheetObj) {
    const err = new Error(`Sheet "${sheet}" tidak ditemukan!`);
    err.status = 404;
    throw err;
  }

  const numVal = parseFloat(value);
  const cleanVal = isNaN(numVal) ? 0 : numVal;

  if (section === "data_penunjang") {
    const rec = (sheetObj.records || []).find((r) => r.id === row);
    if (rec) rec.values[year] = cleanVal;
  } else {
    if (!sheetObj[section]) sheetObj[section] = {};
    if (!sheetObj[section][row]) sheetObj[section][row] = {};
    sheetObj[section][row][year] = cleanVal;
  }

  recalculateAll(data);
  ds.updatedAt = new Date().toISOString();
  await save();
  return data;
}

async function resetData() {
  const ds = activeDataset();
  ds.data = getInitialSpreadsheetData();
  ds.updatedAt = new Date().toISOString();
  await save();
  return ds.data;
}

function buildCsv(data, targetSheet) {
  const sh = data.sheets[targetSheet];
  if (!sh) return null;

  const years = data.years;
  const lines = [];

  lines.push('"SISNERLING - TABEL PENGOLAHAN DAN INPUT NERACA HUTAN"');
  lines.push(`"Sheet: ${targetSheet} | Komoditas: ${sh.commodity || ""} | Wilayah: ${sh.region || ""}"`);
  lines.push(`"Tanggal Unduh: ${new Date().toLocaleString("id-ID")}"`);
  lines.push("");

  lines.push(`"I. NERACA FISIK (000 M3)",${years.map((y) => `"${y}"`).join(",")}`);
  const physRows = [
    { label: "1. Persediaan Awal", key: "persediaanAwal" },
    { label: "2. Pertumbuhan", key: "pertumbuhan" },
    { label: "3. Penanaman", key: "penanaman" },
    { label: "4. Konversi & Kerusakan", key: "konversiKerusakan" },
    { label: "5. Penebangan", key: "penebangan" },
    { label: "6. Perubahan Neto [fx]", key: "perubahanNeto" },
    { label: "7. Persediaan Akhir [fx]", key: "persediaanAkhir" },
    { label: "Laju Pertumbuhan (%) [fx]", key: "lajuPertumbuhanAkhir" },
  ];
  physRows.forEach((r) => {
    const vals = years.map((y) => (sh.physical && sh.physical[r.key] ? sh.physical[r.key][y] || 0 : 0));
    lines.push(`"${r.label}",${vals.join(",")}`);
  });

  lines.push("");
  lines.push(`"II. UNIT RENT (Rp/M3)",${years.map((y) => `"${y}"`).join(",")}`);
  lines.push(`"Unit Rent",${years.map((y) => (sh.rent && sh.rent.unitRent ? sh.rent.unitRent[y] || 0 : 0)).join(",")}`);
  lines.push(`"Pertumbuhan Unit Rent (%) [fx]",${years.map((y) => (sh.rent && sh.rent.pertumbuhanUnitRent ? sh.rent.pertumbuhanUnitRent[y] || 0 : 0)).join(",")}`);

  lines.push("");
  lines.push(`"III. NERACA MONETER (Miliar Rp)",${years.map((y) => `"${y}"`).join(",")}`);
  const monRows = [
    { label: "1. Persediaan Awal [fx]", key: "persediaanAwal" },
    { label: "2. Pertumbuhan [fx]", key: "pertumbuhan" },
    { label: "3. Penanaman [fx]", key: "penanaman" },
    { label: "4. Konversi & Kerusakan [fx]", key: "konversiKerusakan" },
    { label: "5. Penebangan [fx]", key: "penebangan" },
    { label: "6. Perubahan Neto [fx]", key: "perubahanNeto" },
    { label: "7. Revaluasi [fx]", key: "revaluasi" },
    { label: "8. Persediaan Akhir [fx]", key: "persediaanAkhir" },
    { label: "Laju Pertumbuhan Nilai (%) [fx]", key: "lajuPertumbuhanAkhir" },
  ];
  monRows.forEach((r) => {
    const vals = years.map((y) => (sh.monetary && sh.monetary[r.key] ? sh.monetary[r.key][y] || 0 : 0));
    lines.push(`"${r.label}",${vals.join(",")}`);
  });

  return lines.join("\r\n");
}

function sheetKind(name) {
  const n = String(name || "").trim().replace(/\s+/g, " ").toLowerCase();
  const regional = REGIONAL_SHEETS.find((s) => s.toLowerCase() === n);
  if (regional) return { kind: "regional", sheet: regional };
  if (n === "data penunjang") return { kind: "penunjang", sheet: "Data Penunjang" };
  return null;
}

// Ubah nilai sel Excel (number | string | objek formula) menjadi angka atau null.
function toNumber(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "object") {
    if (v.result !== undefined && v.result !== null) return toNumber(v.result);
    if (Array.isArray(v.richText)) return toNumber(v.richText.map((t) => t.text).join(""));
    return null;
  }
  const cleaned = String(v)
    .replace(/[^\d.,\-]/g, "")
    .replace(/\.(?=\d{3}\b)/g, "")
    .replace(",", ".");
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : null;
}

// Bangun workbook template berisi baris INPUT (bukan baris fx) tiap sheet.
function buildTemplateWorkbook(data) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "SISNERLING";
  const years = data.years;
  const setupCols = (ws, widths) => {
    ws.columns.forEach((col, i) => {
      col.width = widths[i] || 14;
    });
  };

  REGIONAL_SHEETS.forEach((name) => {
    const sh = data.sheets[name] || {};
    const ws = wb.addWorksheet(name);
    ws.addRow(["ID", "Komponen / Indikator", "Satuan", ...years]);
    PHYSICAL_INPUT_ROWS.forEach((r) => {
      const series = (sh.physical && sh.physical[r.id]) || {};
      ws.addRow([r.id, r.label, r.satuan, ...years.map((y) => (series[y] !== undefined ? series[y] : 0))]);
    });
    RENT_INPUT_ROWS.forEach((r) => {
      const series = (sh.rent && sh.rent[r.id]) || {};
      ws.addRow([r.id, r.label, r.satuan, ...years.map((y) => (series[y] !== undefined ? series[y] : 0))]);
    });
    setupCols(ws, [22, 38, 10, ...years.map(() => 14)]);
  });

  const dp = data.sheets["Data Penunjang"];
  if (dp && dp.records) {
    const ws = wb.addWorksheet("Data Penunjang");
    ws.addRow(["ID", "Indikator Parameter", "Satuan", ...years]);
    dp.records.forEach((rec) => {
      ws.addRow([rec.id, rec.name, rec.satuan, ...years.map((y) => (rec.values[y] !== undefined ? rec.values[y] : 0))]);
    });
    setupCols(ws, [26, 40, 10, ...years.map(() => 14)]);
  }

  return wb;
}

// Buat dataset BARU dari workbook Excel. Dataset lama TIDAK diubah sama sekali.
// options.includeHidden === false -> sheet/baris/kolom tersembunyi DILEWATI.
// Default true (sertakan data tersembunyi) agar data tetap lengkap.
// options._skipSave === true -> parse saja, jangan push/save (dipakai reimport).
async function createDatasetFromImport(buffer, name, options = {}) {
  const includeHidden = !(options && options.includeHidden === false);
  const skipSave = !!(options && options._skipSave);
  const base = getInitialSpreadsheetData();
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch (err) {
    const e = new Error("File tidak dapat dibaca. Pastikan berformat .xlsx yang valid.");
    e.status = 400;
    throw e;
  }

  const updates = [];
  const yearSet = new Set();
  const matchedSheets = [];
  const allSheets = [];
  const wideRent = {};
  const recordIds = new Set((base.sheets["Data Penunjang"].records || []).map((rec) => rec.id));

  const hiddenRow = (ws, r) => !includeHidden && ws.getRow(r).hidden;
  const hiddenCol = (ws, c) => !includeHidden && ws.getColumn(c).hidden;

  const collectYears = (ws, rowIdx) => {
    const years = {};
    let last = 0;
    const row = ws.getRow(rowIdx);
    for (let c = 1; c <= ws.columnCount; c++) {
      const raw = row.getCell(c).value;
      const t = cellText(raw).trim();
      if (/^\d{4}$/.test(t)) {
        const y = parseInt(t, 10);
        // Blok tahun hanya berlaku selama berurutan; begitu berbeda, itu tabel
        // kedua pada sheet yang sama dan TIDAK boleh menimpa tabel utama.
        if (last && y !== last + 1) break;
        last = y;
        if (!hiddenCol(ws, c)) years[c] = t;
      } else if (last && t) {
        break;
      }
    }
    return years;
  };

  const findRowByLabel = (ws, label, maxRows) => {
    for (let r = 1; r <= Math.min(ws.rowCount, maxRows); r++) {
      const a = ws.getRow(r).getCell(1).value;
      if (a !== null && a !== undefined && cellText(a).trim().toLowerCase() === label) return r;
    }
    return 0;
  };

  wb.eachSheet((ws) => {
    allSheets.push(ws.name);
    if (!includeHidden && ws.state && ws.state !== "visible") return;

    // Sumber Unit Rent "lebar" (mis. sheet "GOS per unit") bisa berasal dari sheet
    // apa pun, jadi dideteksi lebih dulu sebelum filter nama sheet.
    const wide = detectWideUnitRent(ws, includeHidden);
    if (wide) {
      Object.entries(wide).forEach(([c, series]) => {
        const t = (wideRent[c] = wideRent[c] || {});
        Object.entries(series).forEach(([y, v]) => {
          if (t[y] === undefined) t[y] = v;
        });
      });
    }

    const info = sheetKind(ws.name);
    if (!info) return;

    const local = [];

    // --- Layout A: template SISNERLING (kolom A berisi ID) ---
    let templateHeader = 0;
    for (let r = 1; r <= Math.min(ws.rowCount, 12); r++) {
      const a = ws.getRow(r).getCell(1).value;
      if (a !== null && a !== undefined && cellText(a).trim().toLowerCase() === "id") {
        templateHeader = r;
        break;
      }
    }

    if (templateHeader) {
      const yearCols = collectYears(ws, templateHeader);
      for (let r = templateHeader + 1; r <= ws.rowCount; r++) {
        if (hiddenRow(ws, r)) continue;
        const row = ws.getRow(r);
        const rawId = row.getCell(1).value;
        const id = cellText(rawId).trim();
        if (!id) continue;
        if (info.kind === "regional") {
          const section = REGIONAL_ROW_SECTION[id];
          if (!section) continue;
          Object.entries(yearCols).forEach(([col, year]) => {
            const val = toNumber(row.getCell(Number(col)).value);
            if (val === null) return;
            local.push({ section, row: id, year, value: val });
          });
        } else {
          if (!recordIds.has(id)) continue;
          Object.entries(yearCols).forEach(([col, year]) => {
            const val = toNumber(row.getCell(Number(col)).value);
            if (val === null) return;
            local.push({ section: "data_penunjang", row: id, year, value: val });
          });
        }
      }
    }

    // --- Layout B: workbook LK Neraca Hutan asli (label teks di kolom A,
    //     tahun pada baris header "Perincian"/"Rincian"). Baris Neraca Moneter
    //     diabaikan karena berlabel sama namun turunan. ---
    if (local.length === 0 && info.kind === "regional") {
      const headRow =
        findRowByLabel(ws, "perincian", 12) ||
        findRowByLabel(ws, "rincian", 12) ||
        findRowByLabel(ws, "komponen", 12);
      if (headRow) {
        const yearCols = collectYears(ws, headRow);
        let stop = false;
        for (let r = headRow + 1; r <= ws.rowCount && !stop; r++) {
          if (hiddenRow(ws, r)) continue;
          const raw = ws.getRow(r).getCell(1).value;
          const label = cellText(raw).trim();
          if (!label) continue;
          const kind = classifyOriginalRow(label);
          if (kind === "STOP") { stop = true; continue; }
          if (!kind) continue;
          const section = REGIONAL_ROW_SECTION[kind];
          if (!section) continue;
          Object.entries(yearCols).forEach(([col, year]) => {
            const val = toNumber(ws.getRow(r).getCell(Number(col)).value);
            if (val === null) return;
            local.push({ section, row: kind, year, value: val });
          });
        }
      }
    }

    // --- Layout C: tertranspose (tahun di kolom A, komponen di baris header),
    //     mis. workbook LK Timber. Diproses PER BLOK: Tabel 1 (fisik), Tabel 2
    //     (Unit Rent), Tabel 3 (Neraca Moneter) dilewati karena turunan. ---
    if (local.length === 0 && info.kind === "regional") {
      const findTitleRow = (headRow) => {
        for (let r = headRow - 1; r >= Math.max(1, headRow - 4); r--) {
          const tA = cellText(ws.getRow(r).getCell(1).value);
          if (tA && /tabel\s*\d/i.test(tA)) return r;
        }
        return 0;
      };
      // Kelompokkan baris header per blok tabel (satu judul bisa punya dua
      // baris header identik, mis. "Tahun" berulang pada workbook Timber).
      const headerRows = {};
      const blocks = {};
      for (let r = 1; r <= ws.rowCount; r++) {
        const a = ws.getRow(r).getCell(1).value;
        const h = cellText(a).trim().toLowerCase();
        if (h !== "rincian" && h !== "perincian" && h !== "tahun") continue;
        headerRows[r] = true;
        const titleRow = findTitleRow(r);
        const key = titleRow || r;
        if (!blocks[key]) {
          blocks[key] = { title: "", titleRow, headerRows: [] };
          if (titleRow) {
            blocks[key].title = cellText(ws.getRow(titleRow).getCell(1).value).toLowerCase();
          }
        }
        blocks[key].headerRows.push(r);
      }

      let physicalDone = false;
      Object.values(blocks).forEach((block) => {
        if (block.title.includes("moneter")) return;

        const compCols = {};
        const collectHeaders = (rowIdx) => {
          ws.getRow(rowIdx).eachCell({ includeEmpty: false }, (cell, col) => {
            if (hiddenCol(ws, col)) return;
            const id = classifyColumnLabel(cell.value);
            if (id && REGIONAL_ROW_SECTION[id]) compCols[col] = id;
          });
        };
        block.headerRows.forEach(collectHeaders);
        // Label judul kadang memuat nama kolom (mis. "Unit Rent" di baris judul
        // Tabel 2 workbook Timber, sedangkan baris header-nya "NPV per stok akhir").
        if (block.titleRow) collectHeaders(block.titleRow);
        if (!Object.keys(compCols).length) return;

        const hasPhysical = Object.keys(compCols).some((c) => compCols[c] !== "unitRent");
        if (physicalDone && hasPhysical) return;

        const ownHeaders = {};
        block.headerRows.forEach((hr) => { ownHeaders[hr] = true; });
        for (let r = Math.min(...block.headerRows) + 1; r <= ws.rowCount; r++) {
          if (hiddenRow(ws, r)) continue;
          const rawA = ws.getRow(r).getCell(1).value;
          const aStr = cellText(rawA).trim();
          if (/^\d{4}$/.test(aStr)) {
            Object.entries(compCols).forEach(([col, id]) => {
              const val = toNumber(ws.getRow(r).getCell(Number(col)).value);
              if (val === null) return;
              local.push({ section: REGIONAL_ROW_SECTION[id], row: id, year: aStr, value: val });
            });
            continue;
          }
          if (ownHeaders[r]) continue; // baris header ganda di blok yang sama
          break; // baris lain = blok/teks berikutnya
        }
        if (hasPhysical) physicalDone = true;
      });
    }

    // --- Layout D: sheet "Data Penunjang" workbook LK asli (label di kolom B,
    //     header tahun berisi 4 digit pada baris awal). ---
    if (local.length === 0 && info.kind === "penunjang") {
      let headRow = 0;
      for (let r = 1; r <= Math.min(ws.rowCount, 12); r++) {
        if (Object.keys(collectYears(ws, r)).length >= 3) {
          headRow = r;
          break;
        }
      }
      if (headRow) {
        const yearCols = collectYears(ws, headRow);
        const dpBest = new Map();
        for (let r = headRow + 1; r <= ws.rowCount; r++) {
          if (hiddenRow(ws, r)) continue;
          const a = ws.getRow(r).getCell(1).value;
          const b = ws.getRow(r).getCell(2).value;
          const label = `${cellText(a)} ${cellText(b)}`;
          const unit = ws.getRow(r).getCell(5).value;
          const id = matchPenunjangRecord(label, unit);
          if (!id) continue;
          const prio = id === "luas_kebakaran" && /total/.test(label.toLowerCase()) ? 2 : 1;
          Object.entries(yearCols).forEach(([col, year]) => {
            const val = toNumber(ws.getRow(r).getCell(Number(col)).value);
            if (val === null || val < 0) return;
            const key = `${id}|${year}`;
            const prev = dpBest.get(key);
            if (!prev || prio > prev.prio) {
              dpBest.set(key, { section: "data_penunjang", row: id, year, value: val, prio });
            }
          });
        }
        dpBest.forEach(({ prio, ...entry }) => local.push(entry));
      }
    }

    if (local.length === 0) return;
    matchedSheets.push(ws.name);
    local.forEach((u) => {
      yearSet.add(u.year);
      updates.push({ sheet: info.sheet, ...u });
    });
  });

  Object.values(wideRent).forEach((series) => {
    Object.keys(series).forEach((y) => yearSet.add(y));
  });

  if (matchedSheets.length === 0) {
    const found = allSheets.length ? allSheets.slice(0, 10).join(", ") : "(tidak ada sheet)";
    console.log(`[neraca-import] GAGAL "${name}": sheet ditemukan -> ${found}`);
    const e = new Error(
      `Tidak ada data yang dikenali. Sheet di file Anda: ${found}. Gunakan file dari tombol "Template Excel", atau workbook LK Neraca Hutan asli (sheet: Jati Jawa, Rimba Jawa, Rimba Luar Jawa, Data Penunjang).`
    );
    e.status = 400;
    throw e;
  }

  const years = yearSet.size
    ? Array.from(yearSet).sort((a, b) => parseInt(a, 10) - parseInt(b, 10))
    : [...base.years];

  // Scaffold lengkap (semua sheet ada), nilai diambil hanya dari file.
  const sheets = {};
  REGIONAL_SHEETS.forEach((shName) => {
    const m = base.sheets[shName];
    sheets[shName] = {
      name: shName,
      commodity: m.commodity,
      region: m.region,
      years: [...years],
      physical: {},
      rent: {},
      monetary: {},
    };
  });
  const dpMeta = base.sheets["Data Penunjang"];
  sheets["Data Penunjang"] = {
    name: "Data Penunjang",
    commodity: dpMeta.commodity,
    region: dpMeta.region,
    years: [...years],
    records: dpMeta.records.map((r) => ({ id: r.id, name: r.name, satuan: r.satuan, values: {} })),
  };

  let cells = 0;
  updates.forEach((u) => {
    const sh = sheets[u.sheet];
    if (!sh) return;
    if (u.section === "data_penunjang") {
      const rec = (sh.records || []).find((r) => r.id === u.row);
      if (rec) {
        rec.values[u.year] = u.value;
        cells += 1;
      }
    } else {
      if (!sh[u.section]) sh[u.section] = {};
      if (!sh[u.section][u.row]) sh[u.section][u.row] = {};
      sh[u.section][u.row][u.year] = u.value;
      cells += 1;
    }
  });

  // Unit Rent dari sheet "lebar" (mis. "GOS per unit") hanya dipakai sebagai
  // cadangan bila sheet regional itu sendiri tidak memiliki Unit Rent.
  Object.entries(wideRent).forEach(([shName, series]) => {
    const sh = sheets[shName];
    if (!sh) return;
    if (Object.keys(sh.rent.unitRent || {}).length > 0) return;
    sh.rent.unitRent = sh.rent.unitRent || {};
    Object.entries(series).forEach(([y, v]) => {
      if (sh.rent.unitRent[y] === undefined) {
        sh.rent.unitRent[y] = v;
        cells += 1;
      }
    });
  });

  const imported = { meta: base.meta, years, sheets };
  recalculateAll(imported);

  // Dump MENTAH semua cell dari semua sheet (termasuk nilai formula cached)
  // agar pengguna bisa melihat isi file Excel apa adanya di tab "Import Mentah".
  const rawSheets = [];
  wb.eachSheet((ws) => {
    if (!includeHidden && ws.state && ws.state !== "visible") return;
    const cells = [];
    ws.eachRow({ includeEmpty: false }, (row, r) => {
      row.eachCell({ includeEmpty: false }, (cell, c) => {
        const raw = cell.value;
        if (raw === null || raw === undefined || raw === "") return;
        let v = null;
        let t = "text";
        if (typeof raw === "number") { v = raw; t = "number"; }
        else if (raw instanceof Date) { v = raw.toISOString().slice(0, 10); t = "date"; }
        else if (raw && typeof raw === "object") {
          if (raw.formula !== undefined || raw.sharedFormula !== undefined) {
            v = toNumber(raw.result);
            t = v !== null ? "formula" : "formula-empty";
          } else if (Array.isArray(raw.richText)) {
            v = raw.richText.map((x) => x.text || "").join("");
          } else if (raw.text !== undefined) { v = raw.text; }
          else if (raw.hyperlink !== undefined) { v = raw.hyperlink; t = "link"; }
          else { v = cellText(raw); }
        } else { v = String(raw); }
        if (v === null || v === "" || v === undefined) {
          if (t !== "formula-empty") return;
          v = "";
        }
        cells.push({ r, c, v, t });
      });
    });
    rawSheets.push({
      name: ws.name,
      state: ws.state || "visible",
      rowCount: ws.rowCount,
      colCount: ws.columnCount,
      cells,
    });
  });

  const s = loadOrInit();
  const label = String(name || "Import Excel").trim().slice(0, 120) || "Import Excel";
  const ds = makeDataset(label, "import", {
    ...imported,
    rawSheets,
  }, {
    includeHidden,
    sourceBase64: options.sourceBase64 || null,
    sourceFilename: name || null,
  });
  if (!skipSave) {
    s.datasets.push(ds);
    s.activeDatasetId = ds.id;
    await save();
  }

  console.log(
    `[neraca-import] OK "${name}": ${cells} sel, ${matchedSheets.length} sheet (${matchedSheets.join(", ")}), hidden=${includeHidden ? "disertakan" : "dilewati"}`
  );
  return { dataset: ds, stats: { sheets: matchedSheets.length, cells, years, includeHidden } };
}

// Re-parse dataset aktif dari file Excel asli yang tersimpan, dengan mode
// includeHidden baru. Mengganti data di tempat (tidak membuat dataset baru).
async function reimportActiveDataset(includeHidden) {
  const s = loadOrInit();
  const ds = s.datasets.find((d) => d.id === s.activeDatasetId);
  if (!ds) {
    const err = new Error("Dataset aktif tidak ditemukan!");
    err.status = 404;
    throw err;
  }
  if (!ds.sourceBase64) {
    const err = new Error(
      "Dataset ini tidak memiliki file Excel asli tersimpan (dataset baseline). Import file Excel terlebih dahulu, lalu ubah toggle."
    );
    err.status = 400;
    throw err;
  }
  const buffer = Buffer.from(String(ds.sourceBase64).replace(/^data:.*;base64,/, ""), "base64");
  const { dataset: newDs, stats } = await createDatasetFromImport(buffer, ds.sourceFilename || ds.name, {
    includeHidden,
    sourceBase64: ds.sourceBase64,
    _skipSave: true,
  });
  // Ganti data dataset lama dengan hasil reparse, pertahankan id & nama.
  ds.data = newDs.data;
  ds.includeHidden = includeHidden;
  ds.sourceFilename = newDs.sourceFilename;
  ds.updatedAt = new Date().toISOString();
  s.activeDatasetId = ds.id;
  await save();
  console.log(
    `[neraca-reimport] OK "${ds.name}": ${stats.cells} sel, hidden=${includeHidden ? "disertakan" : "dilewati"}`
  );
  return { stats };
}

function createNeracaRouter({ onChange } = {}) {
  const router = express.Router();
  const notifyChange = (action) => {
    if (onChange) onChange({ action, updatedAt: new Date().toISOString() });
  };
  const notifyTimberChange = (action) => {
    if (onChange) onChange({ module: "timber", action, updatedAt: new Date().toISOString() });
  };
  const logActivity = (req, action, description, recordId = null) => {
    return logAudit({
      userId: req.user.id,
      action,
      module: "neraca",
      description,
      recordId,
      req,
    });
  };

  const taskSelect = `
    SELECT t.*,
           DATE_FORMAT(t.deadline_at, '%Y-%m-%dT%H:%i:%sZ') AS deadline_at_utc,
           COALESCE(u.nama, t.assignee_name) AS recipient_name,
           creator.nama AS creator_name, reviewer.nama AS reviewer_name
    FROM neraca_tasks t
    LEFT JOIN users u ON u.id = t.assignee_id
    LEFT JOIN users creator ON creator.id = t.created_by
    LEFT JOIN users reviewer ON reviewer.id = t.reviewed_by`;
  const taskResponse = (task, existingDatasetIds) => {
    const { deadline_at_utc, ...record } = task;
    return {
      ...record,
      deadline_at: deadline_at_utc || record.deadline_at,
      dataset_available: existingDatasetIds.has(String(task.dataset_id)),
    };
  };
  const getTask = async (id) => {
    const [[task]] = await pool.query(`${taskSelect} WHERE t.id = ?`, [id]);
    return task || null;
  };
  const parseDeadline = (value) => {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) {
      const err = new Error("Tenggat waktu wajib diisi dengan tanggal yang valid.");
      err.status = 400;
      throw err;
    }
    return date.toISOString().slice(0, 19).replace("T", " ");
  };
  const ensureTaskWriteAccess = async (req, taskId, datasetId) => {
    if (req.user.role !== "user_entry") return;
    const [[boundTask]] = await pool.query(
      "SELECT id FROM neraca_tasks WHERE dataset_id = ? LIMIT 1",
      [String(datasetId)]
    );
    if (!boundTask) return;
    if (!taskId) {
      const err = new Error("Pilih dan mulai tugas Neraca yang terkait sebelum menyimpan data.");
      err.status = 403;
      throw err;
    }
    const [[task]] = await pool.query(
      "SELECT id, assignee_id, dataset_id, status FROM neraca_tasks WHERE id = ?",
      [Number(taskId)]
    );
    if (!task || Number(task.assignee_id) !== Number(req.user.id)) {
      const err = new Error("Tugas tidak ditemukan atau bukan milik akun Anda.");
      err.status = 403;
      throw err;
    }
    if (String(task.dataset_id) !== String(datasetId)) {
      const err = new Error("Dataset tidak sesuai dengan tugas yang dipilih.");
      err.status = 403;
      throw err;
    }
    if (task.status !== "in_progress") {
      const err = new Error("Tugas harus berstatus Sedang dikerjakan untuk menyimpan perubahan.");
      err.status = 409;
      throw err;
    }
  };

  router.get("/", (req, res) => {
    try {
      res.json(neracaResponse(req.query.datasetId || null));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.get("/tasks", requireRole("user_entry", "admin"), async (req, res) => {
    try {
      const isAdmin = req.user.role === "admin";
      const where = isAdmin ? "" : "WHERE t.assignee_id = ?";
      const params = isAdmin ? [] : [req.user.id];
      const [rows] = await pool.query(
        `${taskSelect} ${where}
         ORDER BY FIELD(t.status, 'submitted', 'revision_requested', 'in_progress', 'not_started', 'completed'),
                  t.deadline_at ASC, t.updated_at DESC`,
        params
      );
      const datasetIds = new Set(loadOrInit().datasets.map((dataset) => String(dataset.id)));
      res.json(rows.map((task) => taskResponse(task, datasetIds)));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.get("/results", requireRole("admin"), async (_req, res) => {
    try {
      const [rows] = await pool.query(
        `${taskSelect}
         WHERE t.status IN ('submitted', 'completed')
         ORDER BY t.submitted_at DESC, t.updated_at DESC`
      );
      const datasets = loadOrInit().datasets;
      const existingDatasetIds = new Set(datasets.map((dataset) => String(dataset.id)));
      const tasks = rows.map((task) => taskResponse(task, existingDatasetIds));
      const tasksByDataset = new Map();
      tasks.forEach((task) => {
        const datasetId = String(task.dataset_id);
        if (task.dataset_available && !tasksByDataset.has(datasetId)) {
          tasksByDataset.set(datasetId, task);
        }
      });

      const yearlyTotals = new Map();
      tasksByDataset.forEach((task, datasetId) => {
        const dataset = datasets.find((item) => String(item.id) === datasetId);
        if (!dataset || !dataset.data) return;
        const data = dataset.data;
        const national = data.sheets && data.sheets.Indonesia;
        const physical = national && national.physical;
        const monetary = national && national.monetary;

        (Array.isArray(data.years) ? data.years : []).forEach((rawYear) => {
          const year = String(rawYear);
          const totals = yearlyTotals.get(year) || {
            year,
            datasetCount: 0,
            physicalStock: 0,
            physicalChange: 0,
            monetaryStock: 0,
          };
          totals.datasetCount += 1;
          const addIfPresent = (target, values) => {
            const value = values && values[year];
            if (value === null || value === undefined || value === "") return;
            const numeric = Number(value);
            if (Number.isFinite(numeric)) totals[target] += numeric;
          };
          addIfPresent("physicalStock", physical && physical.persediaanAkhir);
          addIfPresent("physicalChange", physical && physical.perubahanNeto);
          addIfPresent("monetaryStock", monetary && monetary.persediaanAkhir);
          yearlyTotals.set(year, totals);
        });
      });

      res.json({
        tasks,
        datasetCount: tasksByDataset.size,
        unavailableTaskCount: tasks.filter((task) => !task.dataset_available).length,
        years: [...yearlyTotals.values()].sort((a, b) => Number(a.year) - Number(b.year)),
      });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  const parseTimberValues = (raw) => {
    let values = raw;
    if (typeof values === "string") {
      try {
        values = JSON.parse(values);
      } catch {
        values = {};
      }
    }
    const result = {};
    TIMBER_INPUT_FIELDS.forEach((field) => {
      const numeric = Number(values && values[field]);
      result[field] = Number.isFinite(numeric) ? numeric : 0;
    });
    return result;
  };

  router.get("/timber/years", async (_req, res) => {
    try {
      const years = activeDataset()
        .data.years.map(Number)
        .filter((year) => Number.isInteger(year))
        .sort((a, b) => a - b);
      res.json({ years });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.get("/timber/hasil", async (_req, res) => {
    try {
      const [rows] = await pool.query(
        `SELECT sheet, tahun, nilai, updated_by, updated_at
         FROM hasil_pengolahan_timber
         ORDER BY FIELD(sheet, ?, ?, ?, ?, ?, ?, ?), tahun`,
        TIMBER_SHEETS
      );
      res.json({
        sheets: TIMBER_SHEETS,
        rows: rows.map((row) => ({
          sheet: row.sheet,
          year: Number(row.tahun),
          values: parseTimberValues(row.nilai),
          updatedBy: row.updated_by,
          updatedAt: row.updated_at,
        })),
      });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.post("/timber/hasil/reset-to-template", requireRole("admin"), async (req, res) => {
    try {
      const template = resolveTimberTemplatePath();
      const defaults = await readTimberTemplateDefaults(template.full);
      const connection = await pool.getConnection();
      const oldCells = [];
      const newCells = [];
      const updatedRows = new Set();
      try {
        await connection.beginTransaction();
        const [rows] = await connection.query(
          `SELECT sheet, tahun, nilai
           FROM hasil_pengolahan_timber
           WHERE sheet IN (?, ?, ?)
           FOR UPDATE`,
          REGIONAL_SHEETS
        );
        const existingByKey = new Map(
          rows.map((row) => [`${row.sheet}::${Number(row.tahun)}`, row])
        );
        for (const [key, sourceValues] of defaults) {
          const [sheet, rawYear] = key.split("::");
          const year = Number(rawYear);
          const existing = existingByKey.get(key);
          const previousValues = parseTimberValues(existing ? existing.nilai : undefined);
          const restoredValues = parseTimberValues(sourceValues);
          const changedFields = TIMBER_INPUT_FIELDS.filter(
            (field) => String(previousValues[field]) !== String(restoredValues[field])
          );
          changedFields.forEach((field) => {
            oldCells.push({ sheet, year, field, value: previousValues[field] });
            newCells.push({ sheet, year, field, value: restoredValues[field] });
          });
          if (!changedFields.length) continue;
          await connection.query(
            `INSERT INTO hasil_pengolahan_timber (sheet, tahun, nilai, updated_by)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE nilai = VALUES(nilai), updated_by = VALUES(updated_by)`,
            [sheet, year, JSON.stringify(restoredValues), req.user.id]
          );
          updatedRows.add(key);
        }
        await connection.commit();
      } catch (err) {
        await connection.rollback();
        throw err;
      } finally {
        connection.release();
      }

      if (newCells.length) {
        await logAudit({
          userId: req.user.id,
          action: "update",
          module: "timber",
          description: `Mereset ${newCells.length} nilai LK Timber ke acuan ${template.name}`,
          recordId: "template-reset",
          oldData: { timberCells: oldCells },
          newData: { timberCells: newCells },
          req,
        });
        notifyTimberChange("reset");
      }
      res.json({
        message: newCells.length
          ? `${newCells.length} nilai pada ${updatedRows.size} baris LK Timber dikembalikan ke data acuan "${template.name}".`
          : `Data regional LK Timber sudah sesuai dengan data acuan "${template.name}".`,
        updatedCells: newCells.length,
        updatedRows: updatedRows.size,
        template: template.name,
      });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.put("/timber/hasil/:sheet/:year", requireRole("user_entry", "admin"), async (req, res) => {
    try {
      const sheet = String(req.params.sheet || "");
      if (!TIMBER_SHEETS.includes(sheet)) {
        const err = new Error("Sheet Timber tidak dikenali.");
        err.status = 400;
        throw err;
      }
      const year = Number(req.params.year);
      if (!Number.isInteger(year) || year < 1900 || year > 2100) {
        const err = new Error("Tahun harus berupa bilangan bulat antara 1900 dan 2100.");
        err.status = 400;
        throw err;
      }
      const raw = req.body && req.body.values;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        const err = new Error("Nilai hasil pengolahan Timber harus berupa objek.");
        err.status = 400;
        throw err;
      }
      const values = {};
      TIMBER_INPUT_FIELDS.forEach((field) => {
        if (raw[field] === undefined) {
          values[field] = 0;
          return;
        }
        const numeric = Number(raw[field]);
        if (!Number.isFinite(numeric)) {
          const err = new Error(`Nilai ${field} harus berupa angka.`);
          err.status = 400;
          throw err;
        }
        values[field] = numeric;
      });
      if (values.bondRate < 0 || values.gos < 0) {
        const err = new Error("Discount rate dan GOS per unit tidak boleh negatif.");
        err.status = 400;
        throw err;
      }

      const [[existing]] = await pool.query(
        "SELECT nilai FROM hasil_pengolahan_timber WHERE sheet = ? AND tahun = ? LIMIT 1",
        [sheet, year]
      );
      const oldValues = parseTimberValues(existing ? existing.nilai : undefined);
      const changedFields = TIMBER_INPUT_FIELDS.filter(
        (field) => String(oldValues[field]) !== String(values[field])
      );

      await pool.query(
        `INSERT INTO hasil_pengolahan_timber (sheet, tahun, nilai, updated_by)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE nilai = VALUES(nilai), updated_by = VALUES(updated_by)`,
        [sheet, year, JSON.stringify(values), req.user.id]
      );

      if (changedFields.length) {
        const oldCells = changedFields.map((field) => ({ sheet, year, field, value: oldValues[field] }));
        const newCells = changedFields.map((field) => ({ sheet, year, field, value: values[field] }));
        await logAudit({
          userId: req.user.id,
          action: "edit",
          module: "timber",
          description: `Mengubah ${changedFields.length} nilai LK Timber (${sheet} ${year})`,
          recordId: `${sheet}:${year}`,
          oldData: { timberCells: oldCells },
          newData: { timberCells: newCells },
          req,
        });
      }

      const [[saved]] = await pool.query(
        "SELECT updated_at FROM hasil_pengolahan_timber WHERE sheet = ? AND tahun = ?",
        [sheet, year]
      );
      res.json({ sheet, year, values, updatedAt: saved ? saved.updated_at : null });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.delete("/timber/hasil/:sheet/:year", requireRole("user_entry", "admin"), async (req, res) => {
    try {
      const sheet = String(req.params.sheet || "");
      if (!TIMBER_SHEETS.includes(sheet)) {
        const err = new Error("Sheet Timber tidak dikenali.");
        err.status = 400;
        throw err;
      }
      const year = Number(req.params.year);
      if (!Number.isInteger(year)) {
        const err = new Error("Tahun tidak valid.");
        err.status = 400;
        throw err;
      }
      const [[existing]] = await pool.query(
        "SELECT nilai FROM hasil_pengolahan_timber WHERE sheet = ? AND tahun = ? LIMIT 1",
        [sheet, year]
      );
      if (!existing) {
        const err = new Error("Data hasil pengolahan Timber tidak ditemukan.");
        err.status = 404;
        throw err;
      }
      const oldValues = parseTimberValues(existing.nilai);
      await pool.query(
        "DELETE FROM hasil_pengolahan_timber WHERE sheet = ? AND tahun = ?",
        [sheet, year]
      );
      const oldCells = TIMBER_INPUT_FIELDS.map((field) => ({ sheet, year, field, value: oldValues[field] }));
      const newCells = TIMBER_INPUT_FIELDS.map((field) => ({ sheet, year, field, value: 0 }));
      await logAudit({
        userId: req.user.id,
        action: "delete",
        module: "timber",
        description: `Menghapus hasil pengolahan Timber sheet ${sheet} tahun ${year}`,
        recordId: `${sheet}:${year}`,
        oldData: { timberCells: oldCells },
        newData: { timberCells: newCells },
        req,
      });
      res.json({ ok: true, sheet, year });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  // ===== Rumus kustom LK Timber (dialog "Ubah Rumus") =====
  // Sel formula pada lembar regional dihitung di browser memakai mesin rumus
  // spreadsheet; server hanya menyimpan timpaan rumus + riwayatnya.
  router.get("/timber/formulas", async (_req, res) => {
    try {
      const [rows] = await pool.query(
        `SELECT sheet, tabel, field, tahun, formula, versi, updated_by, updated_at
           FROM timber_formula_cells
          ORDER BY sheet, tabel, field, tahun`
      );
      res.json({
        overrides: rows.map((row) => ({
          sheet: row.sheet,
          table: row.tabel,
          field: row.field,
          year: Number(row.tahun),
          formula: row.formula,
          version: Number(row.versi),
          updatedBy: row.updated_by,
          updatedAt: row.updated_at,
        })),
      });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.get("/timber/formula/history", requireRole("admin"), async (req, res) => {
    try {
      const sheet = String(req.query.sheet || "");
      const tabel = String(req.query.tabel || "");
      const field = String(req.query.field || "");
      const year = Number(req.query.year);
      if (!TIMBER_SHEETS.includes(sheet) || !Number.isInteger(year)) {
        return res.status(400).json({ error: "Identitas sel Timber tidak valid" });
      }
      const [rows] = await pool.query(
        `SELECT h.id, h.old_formula, h.new_formula, h.changed_at, u.nama AS changed_by_name
           FROM timber_formula_history h
           LEFT JOIN users u ON u.id = h.changed_by
          WHERE h.sheet = ? AND h.tabel = ? AND h.field = ? AND h.tahun = ?
          ORDER BY h.id DESC
          LIMIT 5`,
        [sheet, tabel, field, year]
      );
      res.json(
        rows.map((row) => ({
          id: Number(row.id),
          oldFormula: row.old_formula,
          newFormula: row.new_formula,
          changedAt: row.changed_at,
          changedByName: row.changed_by_name || null,
        }))
      );
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.put("/timber/formula", requireRole("admin"), async (req, res) => {
    try {
      const sheet = String((req.body && req.body.sheet) || "");
      const tabel = String((req.body && req.body.tabel) || "");
      const field = String((req.body && req.body.field) || "");
      const year = Number(req.body && req.body.tahun);
      const baseVersion = Number(req.body && req.body.base_version);

      if (!REGIONAL_SHEETS.includes(sheet)) {
        const err = new Error("Rumus hanya dapat diubah pada lembar regional LK Timber.");
        err.status = 400;
        throw err;
      }
      const allowedFields = TIMBER_FORMULA_FIELDS[tabel];
      if (!allowedFields || !allowedFields.includes(field)) {
        const err = new Error("Sel ini bukan sel formula yang dapat diubah.");
        err.status = 400;
        throw err;
      }
      if (!Number.isInteger(year) || year < 1900 || year > 2100) {
        const err = new Error("Tahun sel rumus tidak valid.");
        err.status = 400;
        throw err;
      }
      if (field === "persediaanAwal" && year <= Number(OPENING_STOCK_ENTRY_YEAR)) {
        const err = new Error("Persediaan Awal sampai 2020 adalah sel input, bukan sel formula.");
        err.status = 400;
        throw err;
      }

      // Rumus kosong berarti kembali ke rumus bawaan (baris timpaan dihapus).
      const rawFormula = req.body && req.body.formula;
      const newFormula = String(rawFormula ?? "").trim().replace(/^=/, "").trim();
      if (newFormula.length > 4000) {
        const err = new Error("Rumus terlalu panjang (maksimal 4000 karakter).");
        err.status = 400;
        throw err;
      }

      const [[existing]] = await pool.query(
        `SELECT formula, versi FROM timber_formula_cells
          WHERE sheet = ? AND tabel = ? AND field = ? AND tahun = ?`,
        [sheet, tabel, field, year]
      );
      const currentVersion = existing ? Number(existing.versi) : 0;
      if (Number.isSafeInteger(baseVersion) && baseVersion >= 0 && baseVersion !== currentVersion) {
        return res.status(409).json({
          error: "Rumus sel ini sudah diubah pengguna lain. Muat ulang halaman sebelum menyimpan.",
          current: { formula: existing ? existing.formula : "", version: currentVersion },
        });
      }
      const oldFormula = existing ? existing.formula : "";

      if (!newFormula) {
        if (!existing) {
          return res.json({ sheet, tabel, field, year, formula: "", version: 0, removed: false });
        }
        await pool.query(
          "DELETE FROM timber_formula_cells WHERE sheet = ? AND tabel = ? AND field = ? AND tahun = ?",
          [sheet, tabel, field, year]
        );
      } else {
        await pool.query(
          `INSERT INTO timber_formula_cells (sheet, tabel, field, tahun, formula, versi, updated_by)
           VALUES (?, ?, ?, ?, ?, 1, ?)
           ON DUPLICATE KEY UPDATE formula = VALUES(formula), versi = versi + 1, updated_by = VALUES(updated_by)`,
          [sheet, tabel, field, year, newFormula, req.user.id]
        );
      }

      await pool.query(
        `INSERT INTO timber_formula_history (sheet, tabel, field, tahun, old_formula, new_formula, changed_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [sheet, tabel, field, year, oldFormula || null, newFormula || null, req.user.id]
      );

      await logAudit({
        userId: req.user.id,
        action: "edit",
        module: "timber",
        description: newFormula
          ? `Mengubah rumus LK Timber ${sheet} ${tabel}.${field} ${year}`
          : `Mengembalikan rumus LK Timber ${sheet} ${tabel}.${field} ${year} ke bawaan`,
        recordId: `${sheet}:${tabel}.${field}:${year}`,
        oldData: { timberFormula: { sheet, tabel, field, year, formula: oldFormula || null } },
        newData: { timberFormula: { sheet, tabel, field, year, formula: newFormula || null } },
        req,
      });
      notifyTimberChange("formula");

      const [[saved]] = await pool.query(
        `SELECT formula, versi, updated_at FROM timber_formula_cells
          WHERE sheet = ? AND tabel = ? AND field = ? AND tahun = ?`,
        [sheet, tabel, field, year]
      );
      res.json({
        sheet,
        tabel,
        field,
        year,
        formula: saved ? saved.formula : "",
        version: saved ? Number(saved.versi) : 0,
        updatedAt: saved ? saved.updated_at : null,
      });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.post("/tasks", requireRole("admin"), async (req, res) => {
    try {
      const assigneeId = Number(req.body && req.body.assigneeId);
      const datasetId = String((req.body && req.body.datasetId) || "").trim();
      const title = String((req.body && req.body.title) || "").trim();
      const description = String((req.body && req.body.description) || "").trim();
      if (!Number.isInteger(assigneeId) || assigneeId <= 0) {
        return res.status(400).json({ error: "Pilih pengguna User Entry yang akan menerima tugas." });
      }
      if (!datasetId || datasetId.length > 64) {
        return res.status(400).json({ error: "Pilih dataset Neraca yang akan dikerjakan." });
      }
      if (title.length < 3 || title.length > 180) {
        return res.status(400).json({ error: "Judul tugas harus berisi 3 sampai 180 karakter." });
      }
      if (!description || description.length > 5000) {
        return res.status(400).json({ error: "Deskripsi wajib diisi dan maksimal 5.000 karakter." });
      }
      const deadlineAt = parseDeadline(req.body && req.body.deadlineAt);
      const [[assignee]] = await pool.query(
        "SELECT id, nama, role FROM users WHERE id = ?",
        [assigneeId]
      );
      if (!assignee || assignee.role !== "user_entry") {
        return res.status(400).json({ error: "Penerima tugas harus memiliki role User Entry." });
      }
      const dataset = getDataset(datasetId);
      const [result] = await pool.query(
        `INSERT INTO neraca_tasks
          (assignee_id, assignee_name, created_by, dataset_id, dataset_name,
           title, description, deadline_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [assignee.id, assignee.nama, req.user.id, dataset.id, dataset.name, title, description, deadlineAt]
      );
      await logActivity(req, "create", `Membuat tugas Neraca "${title}" untuk ${assignee.nama}`, result.insertId);
      const task = await getTask(result.insertId);
      const datasetIds = new Set(loadOrInit().datasets.map((item) => String(item.id)));
      res.status(201).json(taskResponse(task, datasetIds));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.post("/tasks/:id/start", requireRole("user_entry"), async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "ID tugas tidak valid." });
      const task = await getTask(id);
      if (!task || Number(task.assignee_id) !== Number(req.user.id)) {
        return res.status(404).json({ error: "Tugas tidak ditemukan." });
      }
      if (!["not_started", "in_progress", "revision_requested"].includes(task.status)) {
        return res.status(409).json({ error: "Tugas ini tidak dapat dimulai atau dilanjutkan." });
      }
      getDataset(task.dataset_id);
      await pool.query(
        `UPDATE neraca_tasks
         SET status = 'in_progress', started_at = COALESCE(started_at, NOW())
         WHERE id = ? AND assignee_id = ?`,
        [id, req.user.id]
      );
      if (task.status !== "in_progress") {
        await logActivity(req, "update", `Memulai tugas Neraca "${task.title}"`, id);
      }
      const updated = await getTask(id);
      const datasetIds = new Set(loadOrInit().datasets.map((item) => String(item.id)));
      res.json(taskResponse(updated, datasetIds));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.post("/tasks/:id/submit", requireRole("user_entry"), async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "ID tugas tidak valid." });
      const [result] = await pool.query(
        `UPDATE neraca_tasks
         SET status = 'submitted', submitted_at = NOW()
         WHERE id = ? AND assignee_id = ? AND status = 'in_progress'`,
        [id, req.user.id]
      );
      if (!result.affectedRows) {
        const task = await getTask(id);
        if (!task || Number(task.assignee_id) !== Number(req.user.id)) {
          return res.status(404).json({ error: "Tugas tidak ditemukan." });
        }
        return res.status(409).json({ error: "Tugas harus berstatus Sedang dikerjakan sebelum dikirim." });
      }
      await logActivity(req, "update", "Mengirim tugas Neraca untuk verifikasi admin", id);
      const updated = await getTask(id);
      const datasetIds = new Set(loadOrInit().datasets.map((item) => String(item.id)));
      res.json(taskResponse(updated, datasetIds));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.post("/tasks/:id/review", requireRole("admin"), async (req, res) => {
    try {
      const id = Number(req.params.id);
      const status = String((req.body && req.body.status) || "");
      const reviewNote = String((req.body && req.body.reviewNote) || "").trim();
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "ID tugas tidak valid." });
      if (!["completed", "revision_requested"].includes(status)) {
        return res.status(400).json({ error: "Pilih hasil verifikasi yang valid." });
      }
      if (status === "revision_requested" && !reviewNote) {
        return res.status(400).json({ error: "Catatan revisi wajib diisi." });
      }
      if (reviewNote.length > 5000) {
        return res.status(400).json({ error: "Catatan verifikasi maksimal 5.000 karakter." });
      }
      const [result] = await pool.query(
        `UPDATE neraca_tasks
         SET status = ?, review_note = ?, reviewed_by = ?, reviewed_at = NOW(),
             completed_at = IF(? = 'completed', NOW(), NULL)
         WHERE id = ? AND status = 'submitted'`,
        [status, reviewNote || null, req.user.id, status, id]
      );
      if (!result.affectedRows) {
        const task = await getTask(id);
        if (!task) return res.status(404).json({ error: "Tugas tidak ditemukan." });
        return res.status(409).json({ error: "Tugas ini belum dikirim atau sudah diverifikasi." });
      }
      const updated = await getTask(id);
      await logActivity(
        req,
        "update",
        status === "completed" ? `Menyetujui tugas Neraca "${updated.title}"` : `Meminta revisi tugas Neraca "${updated.title}"`,
        id
      );
      const datasetIds = new Set(loadOrInit().datasets.map((item) => String(item.id)));
      res.json(taskResponse(updated, datasetIds));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.post("/cell", requireRole("user_entry", "admin"), async (req, res) => {
    const { updates, datasetId, taskId, sheet, section, row, year, value } = req.body || {};
    if (Array.isArray(updates) && updates.length > 0) {
      try {
        const updatesByDataset = new Map();
        for (const update of updates) {
          const targetId = update.datasetId || datasetId || activeDataset().id;
          await ensureTaskWriteAccess(req, update.taskId || taskId, targetId);
          if (!updatesByDataset.has(targetId)) updatesByDataset.set(targetId, []);
          updatesByDataset.get(targetId).push(update);
        }

        const oldCells = [];
        const newCells = [];
        updatesByDataset.forEach((datasetUpdates, targetId) => {
          const ds = getDataset(targetId);
          const data = ds.data;
          datasetUpdates.forEach((u) => {
            const sh = data.sheets[u.sheet];
            if (!sh) return;
            const numVal = parseFloat(u.value);
            const cleanVal = isNaN(numVal) ? 0 : numVal;
            const cell = {
              datasetId: targetId,
              sheet: u.sheet,
              section: u.section,
              row: u.row,
              year: String(u.year),
            };
            oldCells.push({ ...cell, value: getNeracaCellValue(cell) });
            newCells.push({ ...cell, value: cleanVal });
            if (u.section === "data_penunjang") {
              const rec = (sh.records || []).find((r) => r.id === u.row);
              if (rec) rec.values[u.year] = cleanVal;
            } else {
              if (!sh[u.section]) sh[u.section] = {};
              if (!sh[u.section][u.row]) sh[u.section][u.row] = {};
              sh[u.section][u.row][u.year] = cleanVal;
            }
          });
          recalculateAll(data);
          ds.updatedAt = new Date().toISOString();
        });
        await save();
        notifyChange("cell");
        await logAudit({
          userId: req.user.id,
          action: "edit",
          module: "neraca",
          description: `Mengubah ${updates.length} nilai pada Input & Pengolahan Neraca Hutan`,
          oldData: { cells: oldCells },
          newData: { cells: newCells },
          req,
        });
        return res.json({
          message: "Seluruh data berhasil diperbarui dan formulasi dihitung ulang!",
          ...neracaResponse(updates[0].datasetId || datasetId || null),
        });
      } catch (err) {
        return res.status(err.status || 500).json({ error: err.message });
      }
    }
    if (!sheet || !section || !row || !year) {
      return res.status(400).json({ error: "Parameter sheet, section, row, dan year wajib diisi!" });
    }
    try {
      const cell = {
        datasetId: datasetId || activeDataset().id,
        sheet,
        section,
        row,
        year: String(year),
      };
      await ensureTaskWriteAccess(req, taskId, cell.datasetId);
      const oldValue = getNeracaCellValue(cell);
      await updateCell({ datasetId, sheet, section, row, year, value });
      notifyChange("cell");
      await logAudit({
        userId: req.user.id,
        action: "edit",
        module: "neraca",
        description: `Mengubah nilai pada Input & Pengolahan Neraca Hutan (${sheet})`,
        oldData: { cells: [{ ...cell, value: oldValue }] },
        newData: { cells: [{ ...cell, value: getNeracaCellValue(cell) }] },
        req,
      });
      res.json({ message: "Sel berhasil diperbarui dan formulasi dihitung ulang!", ...neracaResponse(cell.datasetId) });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  const seedTimberHasilYear = async (req, target) => {
    const [sourceRows] = await pool.query(
      `SELECT sheet, tahun, nilai
       FROM hasil_pengolahan_timber
       WHERE tahun < ?
       ORDER BY tahun DESC`,
      [Number(target)]
    );
    const sourceBySheet = new Map();
    sourceRows.forEach((row) => {
      if (!sourceBySheet.has(row.sheet)) sourceBySheet.set(row.sheet, row.nilai);
    });
    const [existingRows] = await pool.query(
      "SELECT sheet, nilai FROM hasil_pengolahan_timber WHERE tahun = ?",
      [Number(target)]
    );
    const existingBySheet = new Map(existingRows.map((row) => [String(row.sheet), row.nilai]));

    const oldCells = [];
    const newCells = [];
    for (const sheet of TIMBER_SHEETS) {
      const oldValues = parseTimberSnapshotValues(existingBySheet.get(sheet));
      const seededValues = parseTimberValues(sourceBySheet.get(sheet));
      const [result] = await pool.query(
        `INSERT IGNORE INTO hasil_pengolahan_timber (sheet, tahun, nilai, updated_by)
         VALUES (?, ?, ?, ?)`,
        [sheet, Number(target), JSON.stringify(seededValues), req.user.id]
      );
      const finalValues = result.affectedRows > 0 ? seededValues : oldValues;
      TIMBER_INPUT_FIELDS.forEach((field) => {
        const oldValue = oldValues[field] ?? 0;
        const newValue = finalValues[field] ?? 0;
        if (String(oldValue) !== String(newValue)) {
          oldCells.push({ sheet, year: Number(target), field, value: oldValue });
          newCells.push({ sheet, year: Number(target), field, value: newValue });
        }
      });
    }
    return { oldCells, newCells };
  };

  router.post("/tahun", requireRole("admin"), async (req, res) => {
    try {
      let timberSnapshot = { oldCells: [], newCells: [] };
      const { data, target } = await addYear(
        req.body ? req.body.year : undefined,
        async (newYear) => {
          timberSnapshot = await seedTimberHasilYear(req, newYear);
        }
      );
      notifyChange("year");
      await logActivity(req, "update", `Menambahkan tahun ${target} pada Input & Pengolahan Neraca Hutan dan LK Timber`);
      if (timberSnapshot.newCells.length) {
        await logAudit({
          userId: req.user.id,
          action: "create",
          module: "timber",
          description: `Menambah tahun ${target} pada LK Timber (${timberSnapshot.newCells.length} nilai tersinkron)`,
          recordId: String(target),
          oldData: { timberCells: timberSnapshot.oldCells },
          newData: { timberCells: timberSnapshot.newCells },
          req,
        });
      }
      res.json({
        message: `Tahun ${target} berhasil ditambahkan ke seluruh sheet dan tersinkron dengan hasil pengolahan!`,
        ...neracaResponse(),
        years: data.years.map(Number).filter(Number.isInteger).sort((a, b) => a - b),
      });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  const clearTimberHasilYear = async (year) => {
    const [rows] = await pool.query(
      "SELECT sheet, nilai FROM hasil_pengolahan_timber WHERE tahun = ?",
      [Number(year)]
    );
    const oldCells = [];
    rows.forEach((row) => {
      const sheet = String(row.sheet || "");
      if (!TIMBER_SHEETS.includes(sheet)) return;
      const values = parseTimberSnapshotValues(row.nilai);
      TIMBER_INPUT_FIELDS.forEach((field) => {
        oldCells.push({ sheet, year: Number(year), field, value: values[field] ?? 0 });
      });
    });
    await pool.query("DELETE FROM hasil_pengolahan_timber WHERE tahun = ?", [Number(year)]);
    return { oldCells, newCells: oldCells.map((cell) => ({ ...cell, value: 0 })) };
  };

  const handleRemoveYearRoute = async (req, res) => {
    try {
      const rawYear = req.params.year !== undefined ? req.params.year : req.body && req.body.year;
      let timberSnapshot = { oldCells: [], newCells: [] };
      const { data, target } = await removeYear(rawYear, async (yearToDelete) => {
        timberSnapshot = await clearTimberHasilYear(yearToDelete);
      });
      notifyChange("year");
      await logActivity(req, "delete", `Menghapus tahun ${target} dari Input & Pengolahan Neraca Hutan dan LK Timber`);
      if (timberSnapshot.oldCells.length) {
        await logAudit({
          userId: req.user.id,
          action: "delete",
          module: "timber",
          description: `Menghapus tahun ${target} dari LK Timber (${timberSnapshot.oldCells.length} nilai)`,
          recordId: String(target),
          oldData: { timberCells: timberSnapshot.oldCells },
          newData: { timberCells: timberSnapshot.newCells },
          req,
        });
      }
      res.json({
        message: `Tahun ${target} berhasil dihapus dari seluruh sheet dan hasil pengolahan!`,
        ...neracaResponse(),
        years: data.years.map(Number).filter(Number.isInteger).sort((a, b) => a - b),
      });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  };

  router.delete("/tahun/:year", requireRole("admin"), handleRemoveYearRoute);
  router.post("/tahun/hapus", requireRole("admin"), handleRemoveYearRoute);

  router.post("/reset", requireRole("admin"), async (req, res) => {
    await resetData();
    notifyChange("reset");
    await logActivity(req, "clean", "Mengembalikan angka dataset aktif Neraca Hutan ke baseline BPS");
    res.json({
      message: "Angka dataset aktif dikembalikan ke baseline acuan BPS!",
      ...neracaResponse(),
    });
  });

  // ---- Manajemen dataset ----
  router.get("/datasets", (_req, res) => {
    const s = loadOrInit();
    res.json({ activeDatasetId: s.activeDatasetId, datasets: datasetList() });
  });

  router.post("/datasets/select", requireRole("user_entry", "admin"), async (req, res) => {
    try {
      await selectDataset((req.body || {}).id);
      notifyChange("dataset-selected");
      await logActivity(req, "update", "Mengganti dataset aktif Input & Pengolahan Neraca Hutan");
      res.json({ message: "Dataset aktif diganti.", ...neracaResponse() });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.post("/datasets/rename", requireRole("admin"), async (req, res) => {
    try {
      await renameDataset((req.body || {}).id, (req.body || {}).name);
      notifyChange("dataset-renamed");
      await logActivity(req, "update", "Mengubah nama dataset Input & Pengolahan Neraca Hutan");
      res.json({ message: "Nama dataset diperbarui.", ...neracaResponse() });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.delete("/datasets/:id", requireRole("admin"), async (req, res) => {
    try {
      const [[activeTask]] = await pool.query(
        `SELECT id FROM neraca_tasks
         WHERE dataset_id = ? AND status <> 'completed'
         LIMIT 1`,
        [req.params.id]
      );
      if (activeTask) {
        return res.status(409).json({
          error: "Dataset tidak dapat dihapus karena masih memiliki tugas yang belum selesai atau menunggu verifikasi.",
        });
      }
      await deleteDataset(req.params.id);
      notifyChange("dataset-deleted");
      await logActivity(req, "delete", "Menghapus dataset Input & Pengolahan Neraca Hutan");
      res.json({ message: "Dataset dihapus.", ...neracaResponse() });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  router.get("/export/csv", (req, res) => {
    const data = activeData();
    const targetSheet = req.query.sheet || "Indonesia";
    const csv = buildCsv(data, targetSheet);
    if (csv === null) return res.status(404).send("Sheet tidak ditemukan");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="Neraca_${String(targetSheet).replace(/\s+/g, "_")}.csv"`
    );
    res.send(csv);
  });

  router.get("/template", async (_req, res, next) => {
    try {
      const data = activeData();
      const wb = buildTemplateWorkbook(data);
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader("Content-Disposition", 'attachment; filename="Template_Neraca_Hutan.xlsx"');
      await wb.xlsx.write(res);
      res.end();
    } catch (err) {
      next(err);
    }
  });

  router.post("/import", requireRole("admin"), async (req, res) => {
    try {
      const { base64, filename, includeHidden } = req.body || {};
      if (!base64) return res.status(400).json({ error: "File Excel tidak ditemukan!" });
      const buffer = Buffer.from(String(base64).replace(/^data:.*;base64,/, ""), "base64");
      const { stats } = await createDatasetFromImport(buffer, filename || "Import Excel", {
        includeHidden: includeHidden !== false,
        sourceBase64: base64,
      });
      notifyChange("dataset-imported");
      await logActivity(req, "import", `Mengimpor dataset "${filename || "file.xlsx"}" ke Input & Pengolahan Neraca Hutan`);
      res.json({
        message:
          `Dataset baru dibuat dari "${filename || "file.xlsx"}" (${stats.cells} sel, ${stats.sheets} sheet` +
          `${stats.includeHidden ? ", termasuk data tersembunyi" : ", data tersembunyi dilewati"}). Data lama tidak diubah.`,
        ...neracaResponse(),
      });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  // Re-parse dataset aktif dari file Excel asli dengan mode includeHidden baru.
  router.post("/reimport-hidden", requireRole("admin"), async (req, res) => {
    try {
      const includeHidden = (req.body || {}).includeHidden !== false;
      const { stats } = await reimportActiveDataset(includeHidden);
      notifyChange("dataset-reimported");
      await logActivity(req, "update", "Memperbarui dataset Neraca Hutan dari file Excel sumber");
      res.json({
        message:
          `Dataset diperbarui: ${stats.cells} sel` +
          `${includeHidden ? ", data tersembunyi DISERTAKAN" : ", data tersembunyi DILEWATI"}.`,
        ...neracaResponse(),
      });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  return router;
}


function parseTimberSnapshotValues(raw) {
  let values = raw;
  if (typeof values === "string") {
    try {
      values = JSON.parse(values);
    } catch {
      values = {};
    }
  }
  const result = {};
  TIMBER_INPUT_FIELDS.forEach((field) => {
    const numeric = Number(values && values[field]);
    result[field] = Number.isFinite(numeric) ? numeric : 0;
  });
  return result;
}

function timberCellKey(cell) {
  return String(cell.sheet || "") + "::" + Number(cell.year) + "::" + String(cell.field || "");
}

async function readTimberCellValues(cells, conn = pool) {
  if (!Array.isArray(cells) || !cells.length) {
    const err = new Error("Snapshot perubahan LK Timber tidak valid.");
    err.status = 400;
    throw err;
  }
  const groups = new Map();
  cells.forEach((cell) => {
    const sheet = String(cell.sheet || "");
    const year = Number(cell.year);
    const field = String(cell.field || "");
    if (!TIMBER_SHEETS.includes(sheet) || !Number.isInteger(year) || !TIMBER_INPUT_FIELDS.includes(field)) {
      const err = new Error("Sel LK Timber yang akan dipulihkan tidak valid.");
      err.status = 400;
      throw err;
    }
    const key = sheet + "::" + year;
    if (!groups.has(key)) groups.set(key, { sheet, year, fields: new Set() });
    groups.get(key).fields.add(field);
  });
  const current = [];
  for (const group of groups.values()) {
    const [[row]] = await conn.query(
      "SELECT nilai FROM hasil_pengolahan_timber WHERE sheet = ? AND tahun = ? LIMIT 1",
      [group.sheet, group.year]
    );
    const values = parseTimberSnapshotValues(row ? row.nilai : undefined);
    group.fields.forEach((field) => {
      current.push({ sheet: group.sheet, year: group.year, field, value: values[field] ?? 0 });
    });
  }
  return current;
}

async function applyTimberCellValues(cells, actorId = null, conn = pool) {
  const current = await readTimberCellValues(cells, conn);
  const groups = new Map();
  cells.forEach((cell) => {
    const sheet = String(cell.sheet || "");
    const year = Number(cell.year);
    const field = String(cell.field || "");
    const value = Number(cell.value);
    if (!Number.isFinite(value)) {
      const err = new Error("Nilai pada snapshot LK Timber tidak valid.");
      err.status = 400;
      throw err;
    }
    if ((field === "bondRate" || field === "gos") && value < 0) {
      const err = new Error("Discount rate dan GOS per unit tidak boleh negatif.");
      err.status = 400;
      throw err;
    }
    const key = sheet + "::" + year;
    if (!groups.has(key)) groups.set(key, { sheet, year, values: new Map() });
    groups.get(key).values.set(field, value);
  });
  for (const group of groups.values()) {
    const [[existing]] = await conn.query(
      "SELECT nilai FROM hasil_pengolahan_timber WHERE sheet = ? AND tahun = ? LIMIT 1",
      [group.sheet, group.year]
    );
    const values = parseTimberSnapshotValues(existing ? existing.nilai : undefined);
    group.values.forEach((value, field) => { values[field] = value; });
    await conn.query(
      `INSERT INTO hasil_pengolahan_timber (sheet, tahun, nilai, updated_by)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE nilai = VALUES(nilai), updated_by = VALUES(updated_by)`,
      [group.sheet, group.year, JSON.stringify(values), actorId]
    );
  }
  return current;
}
module.exports = {
  createNeracaRouter,
  initNeracaState,
  recalculateAll,
  getInitialSpreadsheetData,
  buildTemplateWorkbook,
  createDatasetFromImport,
  readNeracaCellValues,
  applyNeracaCellValues,
  readTimberCellValues,
  applyTimberCellValues,
  timberCellKey,
  classifyOriginalRow,
  classifyColumnLabel,
  readTimberTemplateDefaults,
  matchPenunjangRecord,
  detectWideUnitRent,
};
