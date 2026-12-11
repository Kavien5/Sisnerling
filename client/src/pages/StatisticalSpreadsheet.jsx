import React from "react";
import { api } from "../api.js";
import { ShareDialog } from "../components/CollabPanels.jsx";
import Modal from "../components/Modal.jsx";
import { colIndex, colName, evaluateGrid } from "../spreadsheet.js";
import { useTheme } from "../theme.jsx";
import "./StatisticalSpreadsheet.css";

const cellKey = (row, col) => `${row}:${col}`;

function structuredColumnWidth(column) {
  if (!column) return "160px";
  if (column.key === "kind") return "110px";
  if (column.key === "unit" || column.label === "Satuan") return "120px";
  if (column.label === "No.") return "64px";
  if (column.label === "Komponen / Indikator") return "280px";
  return "160px";
}

function formatValue(value) {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 1800 && value <= 2199) return String(value);
    return new Intl.NumberFormat("id-ID", { maximumFractionDigits: 15 }).format(value);
  }
  if (value && typeof value === "object" && value.$date) {
    return new Date(value.$date).toLocaleDateString("id-ID");
  }
  return String(value);
}

const compactNumberFormat = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 2 });

// Tampilan ringkas (2 desimal) adalah default; tombol "Tampilkan Semua Angka"
// memakai formatValue yang menampilkan presisi penuh seperti di halaman Timber.
function formatCompactValue(value) {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 1800 && value <= 2199) return String(value);
    return compactNumberFormat.format(value);
  }
  return formatValue(value);
}

// Rumus yang menunjuk berkas lain ([1]Sheet!A1) tidak bisa dievaluasi di browser.
function isExternalRef(formula) {
  return /\[\d+\]/.test(String(formula || ""));
}

// Mode Uji Kosong menyusun ulang state workbook dari seluruh lembar modul agar
// rumus antar-lembar tetap berjalan memakai mesin rumus yang sama dengan server.
// Nilai sel input dikosongkan, nilai sel formula dihitung ulang di browser.
function buildTestWorkbook(snapshots) {
  const byName = {};
  for (const entry of snapshots) {
    const columns = Array.from({ length: entry.sheet.columns }, (_, index) => ({ key: colName(index) }));
    const rows = Array.from({ length: entry.sheet.rows }, () => ({}));
    for (const cell of entry.cells) {
      const row = rows[cell.row - 1];
      if (!row) continue;
      const key = colName(cell.col - 1);
      if (cell.kind === "input") row[key] = null;
      else if (cell.kind === "formula" && cell.formula && !isExternalRef(cell.formula)) row[key] = `=${cell.formula}`;
      else row[key] = cell.value;
    }
    byName[entry.sheet.name.toUpperCase()] = {
      id: Number(entry.sheet.id),
      nama: entry.sheet.name,
      rows,
      columns,
    };
  }
  return byName;
}

function evaluateTestSheet(byName, sheetName) {
  const state = byName ? byName[String(sheetName || "").toUpperCase()] : null;
  if (!state) return new Map();
  return evaluateGrid(state.rows, state.columns, byName, state.nama);
}

// Salin hasil evaluasi mode uji ke struktur sel lembar aktif (bentuk sama dengan
// respons API: { row, col, ref, kind, value, formula }).
function testCellsFromWorkbook(byName, sheetName, baseCells) {
  const state = byName ? byName[String(sheetName || "").toUpperCase()] : null;
  if (!state) return baseCells;
  const computed = evaluateTestSheet(byName, sheetName);
  return baseCells.map((cell) => {
    if (cell.kind === "formula") {
      const key = `${cell.row - 1}:${colName(cell.col - 1)}`;
      return { ...cell, value: computed.has(key) ? computed.get(key) : cell.value };
    }
    const raw = state.rows[cell.row - 1]?.[colName(cell.col - 1)];
    return { ...cell, value: raw === undefined ? null : raw };
  });
}

// Baris pembantu pada template Excel berisi deret angka negatif berurutan
// (mis. -1, -2, -3, ...) pada kolom label. Baris ini bukan data statistik,
// jadi tidak ditampilkan di tabel.
function isSequenceArtifact(labelValues) {
  const filled = (labelValues || [])
    .map((value) => formatValue(value).trim())
    .filter((value) => value !== "");
  if (!filled.length) return false;
  if (!/^-\d+$/.test(filled[0])) return false;
  return filled.every((value) => /^-?\d+(?:\.\d+)?$/.test(value));
}

function yearNumber(cell) {
  const value = cell?.value;
  if (typeof value === "number" && Number.isInteger(value) && value >= 1800 && value <= 2199) return value;
  const match = /^((?:18|19|20|21)\d{2})\*{0,2}$/.exec(String(value ?? "").trim());
  return match ? Number(match[1]) : null;
}

function findYearBlocks(cells) {
  const rows = new Map();
  for (const cell of cells) {
    const row = rows.get(cell.row) || new Map();
    row.set(cell.col, cell);
    rows.set(cell.row, row);
  }

  const blocks = new Map();
  for (const [rowNo, row] of rows) {
    const rowCells = [...row.values()];
    const hasHeaderLabel = rowCells.some((cell) => {
      const v = formatValue(cell?.value).trim();
      if (!v) return false;
      return /^(perincian|description|unit|tahun|year|periode|periode tahun)$/i.test(v);
    });
    if (!hasHeaderLabel && rowNo > 25) continue;
    const entries = [...row.entries()].sort(([left], [right]) => left - right);
    let run = [];
    const addRun = () => {
      if (run.length >= 3) {
        const first = run[0];
        const last = run[run.length - 1];
        const key = `${first.col}:${last.col}:${first.year}:${last.year}`;
        const block = blocks.get(key) || {
          startCol: first.col,
          endCol: last.col,
          firstYear: first.year,
          lastYear: last.year,
          headerRows: [],
        };
        block.headerRows.push(rowNo);
        blocks.set(key, block);
      }
      run = [];
    };

    for (const [col, cell] of entries) {
      const year = yearNumber(cell);
      const previous = run[run.length - 1];
      if (year !== null && (!previous || (col === previous.col + 1 && year === previous.year + 1))) {
        run.push({ col, year });
      } else {
        addRun();
        if (year !== null) run.push({ col, year });
      }
    }
    addRun();
  }

  return [...blocks.values()].sort((left, right) => left.startCol - right.startCol);
}

function filterSheetsByGroup(sheets, group) {
  return sheets.filter((sheet) => {
    if (sheet.hidden) return group === "other" || group === "all";
    if (group === "primary") return sheet.primary;
    if (group === "parameters") return sheet.parameter;
    if (group === "other") return !sheet.primary && !sheet.parameter;
    return true;
  });
}

function buildStructuredTables(sheet, cells, opts = {}) {
  let blocks = findYearBlocks(cells);
  const minYear = opts.minYear;
  const maxYear = opts.maxYear;
  const cellsByKey = new Map(cells.map((cell) => [cellKey(cell.row, cell.col), cell]));
  const rowNumbers = cells.map((cell) => cell.row);
  if (!rowNumbers.length) return [];
  const firstRow = Math.min(...rowNumbers);
  const lastRow = Math.max(...rowNumbers);
  if (minYear || maxYear) {
    blocks = blocks
      .map((block) => {
        if (minYear && block.lastYear < minYear) return null;
        if (maxYear && block.firstYear > maxYear) return null;
        const firstYear = minYear ? Math.max(block.firstYear, minYear) : block.firstYear;
        const lastYear = maxYear ? Math.min(block.lastYear, maxYear) : block.lastYear;
        if (firstYear > lastYear) return null;
        return { ...block, firstYear, lastYear };
      })
      .filter(Boolean);
  }
  if (!blocks.length) {
    const populatedRows = new Map();
    for (const cell of cells) {
      const row = populatedRows.get(cell.row) || [];
      row.push(cell);
      populatedRows.set(cell.row, row);
    }
    const sortedRowNos = [...populatedRows.keys()].sort((a, b) => a - b);

    const rowStringScore = (rowNo) => {
      const row = populatedRows.get(rowNo) || [];
      return row.filter((cell) => typeof cell.value === "string" && String(cell.value).trim()).length;
    };

    const isYearLike = (value) => /^((?:18|19|20|21)\d{2})\*{0,3}$/.test(String(value ?? "").trim());
    const isHeaderCandidate = (rowNo) => {
      const row = populatedRows.get(rowNo) || [];
      const strings = row.map((cell) => (typeof cell?.value === "string" ? cell.value.trim() : "")).filter(Boolean);
      const labelStrings = strings.filter((value) => !isYearLike(value) && value.toUpperCase() !== "NA");
      if (labelStrings.length < 2) return false;
      const joined = strings.join(" ").toLowerCase();
      if (/tabel|note:|sumber:|catatan/i.test(joined)) return false;
      if (strings.length > 1 && new Set(strings).size === 1) return false;
      return true;
    };

    const hasNumeric = (rowNo) => {
      const row = populatedRows.get(rowNo) || [];
      return row.some((cell) => typeof cell.value === "number" || (cell.value && typeof cell.value === "object" && cell.value.$date));
    };

    // Split rows into chunks separated by empty rows, then sub-split by title rows and header groups
    const rawChunks = [];
    let currentChunk = [];
    for (const rowNo of sortedRowNos) {
      if (currentChunk.length && rowNo > currentChunk[currentChunk.length - 1] + 1) {
        rawChunks.push(currentChunk);
        currentChunk = [];
      }
      currentChunk.push(rowNo);
    }
    if (currentChunk.length) rawChunks.push(currentChunk);

    // Split a chunk into segments separated by title rows (rows matching /tabel/i)
    const splitByTitle = (chunk) => {
      const segments = [];
      let seg = [];
      for (const rowNo of chunk) {
        const row = populatedRows.get(rowNo) || [];
        const joined = row.map((c) => String(c?.value ?? "")).join(" ").toLowerCase();
        if (/tabel/i.test(joined)) {
          if (seg.length) segments.push(seg);
          seg = [];
        } else {
          seg.push(rowNo);
        }
      }
      if (seg.length) segments.push(seg);
      return segments;
    };

    // Split a title-free segment into table segments at header groups
    const splitByHeaderGroups = (seg) => {
      const segments = [];
      let headers = [];
      let data = [];
      for (const rowNo of seg) {
        if (isHeaderCandidate(rowNo)) {
          if (data.length > 0) {
            segments.push({ headers, data });
            headers = [];
            data = [];
          }
          headers.push(rowNo);
        } else if (hasNumeric(rowNo)) {
          data.push(rowNo);
        }
        // text-only non-title rows are skipped
      }
      if (headers.length || data.length) segments.push({ headers, data });
      return segments;
    };

    const allSegments = [];
    for (const chunk of rawChunks) {
      for (const seg of splitByTitle(chunk)) {
        for (const s of splitByHeaderGroups(seg)) {
          allSegments.push(s);
        }
      }
    }

    const tables = [];
    for (const seg of allSegments) {
      const headerRow = seg.headers.length ? Math.max(...seg.headers) : null;
      const dataRows = seg.data.filter((rn) => hasNumeric(rn));
      if (dataRows.length < 2) continue;

      const rowSet = new Set(dataRows);
      if (headerRow !== null) rowSet.add(headerRow);
      const colCount = Math.max(
        ...[...rowSet].map((rn) => {
          const r = populatedRows.get(rn) || [];
          return r.length ? Math.max(...r.map((c) => c.col)) : 0;
        }),
        1
      );

      const columns = Array.from({ length: colCount }, (_, index) => {
        const sourceName = headerRow === null
          ? ""
          : formatValue(cellsByKey.get(cellKey(headerRow, index + 1))?.value).trim();
        const label = /^description$/i.test(sourceName) || /^perincian$/i.test(sourceName)
          ? "Komponen / Indikator"
          : /^unit$/i.test(sourceName)
            ? "Satuan"
            : sourceName || (index === 0 ? "Komponen / Indikator" : `Parameter ${index + 1}`);
        return { sourceCol: index + 1, label };
      });
      if (!columns.some((column) => column.label.toLowerCase() === "satuan")) {
        columns.push({ key: "unit", label: "Satuan" });
      }
      columns.push({ key: "kind", label: "Tipe Sel" });

      const rows = [];
      for (const rowNo of dataRows) {
        const rowCells = populatedRows.get(rowNo) || [];
        const values = Array.from({ length: colCount }, (_, index) =>
          cellsByKey.get(cellKey(rowNo, index + 1))?.value
        );
        if (!values.some((value) => formatValue(value).trim())) continue;
        if (isSequenceArtifact(values)) continue;
        const kinds = new Set(rowCells.map((cell) => cell.kind));
        const typeLabel = kinds.has("formula")
          ? "Formula"
          : kinds.has("input")
            ? "Input"
            : "Data tetap";
        rows.push({
          rowNo,
          section: false,
          labelText: values.map((value) => formatValue(value).trim()).filter(Boolean).join(" "),
          labelValues: values,
          unit: "",
          typeLabel,
          yearCells: [],
        });
      }
      if (rows.length) {
        tables.push({
          key: `table-${headerRow ?? dataRows[0]}`,
          firstYear: null,
          lastYear: null,
          startCol: null,
          columns,
          rows,
        });
      }
    }

    if (tables.length) return tables;

    // Ultimate fallback: single table using original logic
    const columnCount = Math.max(...cells.map((cell) => cell.col));
    const headingRow = sortedRowNos[0] || 1;
    const columns = Array.from({ length: columnCount }, (_, index) => {
      const sourceName = formatValue(cellsByKey.get(cellKey(headingRow, index + 1))?.value).trim();
      const label = /^description$/i.test(sourceName) || /^perincian$/i.test(sourceName)
        ? "Komponen / Indikator"
        : /^unit$/i.test(sourceName)
          ? "Satuan"
          : sourceName || (index === 0 ? "Komponen / Indikator" : `Parameter ${index + 1}`);
      return { sourceCol: index + 1, label };
    });
    if (!columns.some((column) => column.label.toLowerCase() === "satuan")) {
      columns.push({ key: "unit", label: "Satuan" });
    }
    columns.push({ key: "kind", label: "Tipe Sel" });
    const rows = [];
    for (let rowNo = headingRow; rowNo <= lastRow; rowNo++) {
      const rowCells = populatedRows.get(rowNo) || [];
      const values = Array.from({ length: columnCount }, (_, index) =>
        cellsByKey.get(cellKey(rowNo, index + 1))?.value
      );
      if (!values.some((value) => formatValue(value).trim())) continue;
      const kinds = new Set(rowCells.map((cell) => cell.kind));
      const typeLabel = kinds.has("formula")
        ? "Formula"
        : kinds.has("input")
          ? "Input"
          : "Data tetap";
      rows.push({
        rowNo,
        section: false,
        labelValues: values,
        unit: "",
        typeLabel,
        yearCells: [],
      });
    }
    return [{
      key: "parameter",
      firstYear: null,
      lastYear: null,
      startCol: null,
      columns,
      rows,
    }];
  }

  const identifierColumnCount = Math.min(...blocks.map((block) => block.startCol)) - 1;

  return blocks
    .map((block) => {
    const headerRows = new Set(block.headerRows);
    const headingRow = block.headerRows
      .map((rowNo) => ({
        rowNo,
        score: Array.from({ length: identifierColumnCount }, (_, index) => {
          const value = formatValue(cellsByKey.get(cellKey(rowNo, index + 1))?.value).trim();
          if (!value) return 0;
          return /^(no\.?|description|unit|perincian|indikator|komponen)$/i.test(value) ? 2 : 1;
        }).reduce((total, score) => total + score, 0),
      }))
      .sort((left, right) => right.score - left.score || left.rowNo - right.rowNo)[0]?.rowNo;

    const columns = Array.from({ length: identifierColumnCount }, (_, index) => {
      const sourceName = formatValue(cellsByKey.get(cellKey(headingRow, index + 1))?.value).trim();
      const normalizedName = /^description$/i.test(sourceName) || /^perincian$/i.test(sourceName)
        ? "Komponen / Indikator"
        : /^unit$/i.test(sourceName)
          ? "Satuan"
          : sourceName || (index === 0 ? "Komponen / Indikator" : `Keterangan ${index + 1}`);
      return { sourceCol: index + 1, label: normalizedName };
    });
    if (!columns.some((column) => column.label.toLowerCase() === "satuan")) {
      columns.push({ key: "unit", label: "Satuan" });
    }
    columns.push({ key: "kind", label: "Tipe Sel" });

    const originalFirstYear = block.firstYear;
    const yearOffset = minYear && originalFirstYear < minYear ? (minYear - originalFirstYear) : 0;
    const effStartCol = block.startCol + yearOffset;
    const rawCount = Math.max(0, block.endCol - effStartCol + 1);
    const effCount = maxYear
      ? Math.max(0, Math.min(rawCount, maxYear - (originalFirstYear + yearOffset) + 1))
      : rawCount;

    let currentUnit = "";
    const rows = [];
    for (let rowNo = Math.max(firstRow, Math.min(...block.headerRows)); rowNo <= lastRow; rowNo++) {
      if (headerRows.has(rowNo)) continue;
      const labelValues = Array.from({ length: identifierColumnCount }, (_, index) =>
        cellsByKey.get(cellKey(rowNo, index + 1))?.value
      );
      if (isSequenceArtifact(labelValues)) continue;
      const yearCells = Array.from(
        { length: effCount },
        (_, index) => cellsByKey.get(cellKey(rowNo, effStartCol + index))
      );
      const hasYearCells = yearCells.some((cell) => cell && (cell.kind === "input" || cell.kind === "formula"));
      const hasLabels = labelValues.some((value) => formatValue(value).trim() !== "");
      const hasYearValues = yearCells.some((cell) => cell?.value !== null && cell?.value !== undefined && cell?.value !== "");
      if (!hasLabels && !hasYearValues) continue;

      const labelText = labelValues.map((value) => formatValue(value).trim()).filter(Boolean).join(" ");
      const sectionRow = !hasYearCells && hasLabels;
      const unitMatch = sectionRow ? /\(([^()]+)\)/.exec(labelText) : null;
      if (unitMatch) currentUnit = unitMatch[1].trim();

      const kinds = new Set(yearCells.filter(Boolean).map((cell) => cell.kind));
      const typeLabel = kinds.has("formula")
        ? "Formula"
        : kinds.has("input")
          ? "Input"
          : "Data tetap";

      rows.push({
        rowNo,
        section: sectionRow,
        labelText,
        labelValues,
        unit: currentUnit,
        typeLabel,
        yearCells,
      });
    }

    const effFirstYear = originalFirstYear + yearOffset;
    return {
      key: `${effStartCol}-${block.endCol}`,
      firstYear: effFirstYear,
      lastYear: effFirstYear + Math.max(0, effCount - 1),
      startCol: effStartCol,
      columns,
      rows,
    };
    })
    .filter((table) => table.rows.length > 0);
}

function downloadCsv(sheet, cells) {
  const values = new Map(cells.map((cell) => [cellKey(cell.row, cell.col), cell.value]));
  const quote = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
  const rows = Array.from({ length: sheet.rows }, (_, rowIndex) =>
    Array.from({ length: sheet.columns }, (_, colIndex) =>
      quote(values.get(cellKey(rowIndex + 1, colIndex + 1)) ?? "")
    ).join(",")
  );
  const blob = new Blob(["\uFEFF", rows.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${sheet.name.replace(/[<>:"/\\|?*]/g, "_")}.csv`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function FormulaEditorDialog({ sheetId, sheetName, cell, onClose, onSaved }) {
  const [draft, setDraft] = React.useState(String(cell.formula || ""));
  const [busy, setBusy] = React.useState("");
  const [preview, setPreview] = React.useState(null);
  const [error, setError] = React.useState("");
  const [history, setHistory] = React.useState([]);

  const trimmed = draft.trim().replace(/^=/, "").trim();
  const unchanged = trimmed === String(cell.formula || "").trim();

  React.useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const rows = await api.statisticalFormulaHistory(sheetId, cell.row, cell.col);
        if (alive) setHistory(rows);
      } catch {
        if (alive) setHistory([]);
      }
    })();
    return () => { alive = false; };
  }, [sheetId, cell.row, cell.col]);

  const runPreview = async () => {
    if (!trimmed) return;
    setBusy("preview");
    setPreview(null);
    setError("");
    try {
      const result = await api.statisticalUpdateFormula({
        sheet_id: sheetId,
        row: cell.row,
        col: cell.col,
        formula: trimmed,
        base_version: cell.version,
        preview: true,
      });
      setPreview(result.value ?? null);
    } catch (cause) {
      setError(cause.message || "Pratinjau gagal dijalankan.");
    } finally {
      setBusy("");
    }
  };

  const runSave = async () => {
    if (!trimmed || unchanged) return;
    setBusy("save");
    setError("");
    try {
      const result = await api.statisticalUpdateFormula({
        sheet_id: sheetId,
        row: cell.row,
        col: cell.col,
        formula: trimmed,
        base_version: cell.version,
      });
      onSaved(result);
    } catch (cause) {
      setError(cause.message || "Rumus gagal disimpan.");
    } finally {
      setBusy("");
    }
  };

  return (
    <Modal
      title="Ubah Rumus"
      onClose={onClose}
      width={640}
      footer={(
        <>
          <button className="stat-formula-btn" onClick={onClose} disabled={busy === "save"}>Batal</button>
          <button
            className="stat-formula-btn stat-formula-btn-primary"
            onClick={runSave}
            disabled={busy === "save" || !trimmed || unchanged}
          >
            {busy === "save" ? "Menyimpan…" : "Simpan"}
          </button>
        </>
      )}
    >
      <div className="stat-formula-loc">{sheetName}!{cell.ref}</div>
      <label className="stat-formula-label">Rumus saat ini</label>
      <div className="stat-formula-current">{cell.formula || "—"}</div>
      <label className="stat-formula-label" htmlFor="stat-formula-draft">Rumus baru</label>
      <textarea
        id="stat-formula-draft"
        className="stat-formula-input"
        rows={3}
        value={draft}
        onChange={(event) => { setDraft(event.target.value); setPreview(null); }}
        spellCheck={false}
      />
      <div className="stat-formula-actions">
        <button
          className="stat-formula-btn"
          onClick={runPreview}
          disabled={busy === "preview" || busy === "save" || !trimmed}
        >
          {busy === "preview" ? "Memeriksa…" : "Pratinjau"}
        </button>
        {preview !== null && <span className="stat-formula-preview">Hasil: {formatValue(preview)}</span>}
      </div>
      {error && <div className="stat-formula-error" role="alert">{error}</div>}
      <div className="stat-formula-history">
        <label className="stat-formula-label">Riwayat rumus sebelumnya</label>
        {!history.length && <p className="stat-formula-history-empty">Belum ada perubahan rumus pada sel ini.</p>}
        {history.map((entry) => (
          <div className="stat-formula-history-item" key={entry.id}>
            <span title={entry.oldFormula || ""}>{entry.oldFormula || "—"}</span>
            <small>
              {entry.changedByName ? `${entry.changedByName} · ` : ""}
              {entry.changedAt ? new Date(entry.changedAt).toLocaleString("id-ID") : ""}
            </small>
            <button
              className="stat-formula-btn stat-formula-btn-small"
              disabled={busy === "save"}
              onClick={() => {
                setDraft(String(entry.oldFormula || ""));
                setPreview(null);
                setError("");
              }}
            >
              Pulihkan
            </button>
          </div>
        ))}
      </div>
    </Modal>
  );
}

export default function StatisticalSpreadsheet({ user, fixedModuleKey = "" }) {
  const [modules, setModules] = React.useState([]);
  const [moduleKey, setModuleKey] = React.useState("");
  const [group, setGroup] = React.useState("primary");
  const [sheetMeta, setSheetMeta] = React.useState(null);
  const [cells, setCells] = React.useState([]);
  const [drafts, setDrafts] = React.useState({});
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(new Set());
  const [saveState, setSaveState] = React.useState({ type: "idle", text: "Status penyimpanan belum tersedia" });
  const [error, setError] = React.useState("");
  const { theme, toggleTheme } = useTheme();
  const darkMode = theme === "dark";
  const [showShares, setShowShares] = React.useState(false);
  const [shares, setShares] = React.useState([]);
  const cancelBlurSave = React.useRef(false);
  const [showAllSheets, setShowAllSheets] = React.useState(false);
  const [formulaEditor, setFormulaEditor] = React.useState(null);
  // Fitur tampilan/uji yang disamakan dengan halaman Hasil Pengolahan LK Timber.
  const [showFullNumbers, setShowFullNumbers] = React.useState(false);
  const [selectedCell, setSelectedCell] = React.useState(null);
  const [testMode, setTestMode] = React.useState(false);
  const [testCells, setTestCells] = React.useState([]);
  const [testWorkbook, setTestWorkbook] = React.useState(null);
  const [testLoading, setTestLoading] = React.useState(false);
  const selectedModule = modules.find((module) => module.key === moduleKey);
  const selectedSheet = selectedModule?.sheets.find((sheet) => sheet.id === sheetMeta?.id);
  const canManage = user?.role === "admin";
  const access = selectedModule?.access;

  // Terapkan latar gelap ke area layout (bukan hanya kartu tabel) agar tema
  // gelap tidak menyisakan ruang putih di sekitar halaman.
  React.useEffect(() => {
    document.body.classList.toggle("stat-dark-active", darkMode);
    return () => document.body.classList.remove("stat-dark-active");
  }, [darkMode]);

  const loadModules = React.useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await api.statisticalModules();
      setModules(result);
      setModuleKey((current) => {
        if (fixedModuleKey) return result.some((module) => module.key === fixedModuleKey) ? fixedModuleKey : "";
        return result.some((module) => module.key === current) ? current : result[0]?.key || "";
      });
    } catch (cause) {
      setError(cause.message || "Modul statistik gagal dimuat.");
    } finally {
      setLoading(false);
    }
  }, [fixedModuleKey]);

  React.useEffect(() => {
    loadModules();
  }, [loadModules]);

  React.useEffect(() => {
    const sheets = selectedModule?.sheets || [];
    const visible = filterSheetsByGroup(sheets, group);
    const available = showAllSheets ? visible : visible.slice(0, 6);
    if (!available.some((sheet) => sheet.id === sheetMeta?.id) && available[0]) {
      setSheetMeta((current) => current?.id === available[0].id ? current : { id: available[0].id });
    }
  }, [selectedModule, group, showAllSheets, sheetMeta?.id]);

  const loadSheet = React.useCallback(async (targetSheetId) => {
    if (!moduleKey || !targetSheetId) return;
    setLoading(true);
    setSaveState({ type: "saving", text: "Memuat data dari database…" });
    setError("");
    setDrafts({});
    try {
      const result = await api.statisticalSheet(moduleKey, targetSheetId);
      setSheetMeta(result.sheet);
      setCells(result.cells);
      setSaveState({ type: "saved", text: "Data terbaru berhasil dimuat dari database" });
    } catch (cause) {
      setError(cause.message || "Data tabel gagal dimuat.");
      setCells([]);
      setSaveState({ type: "failed", text: "Data gagal dimuat" });
    } finally {
      setLoading(false);
    }
  }, [moduleKey]);

  React.useEffect(() => {
    if (sheetMeta?.id && selectedModule?.sheets.some((sheet) => sheet.id === sheetMeta.id)) {
      loadSheet(sheetMeta.id);
    }
  }, [moduleKey, sheetMeta?.id, loadSheet, selectedModule]);

  // ---- Mode Uji Kosong -------------------------------------------------
  // Seluruh lembar modul diambil sekali, lalu nilai input dikosongkan dan
  // formula dihitung ulang di browser. Tidak ada permintaan tulis ke server.
  const enterTestMode = React.useCallback(async () => {
    if (!selectedModule) return;
    setTestLoading(true);
    setError("");
    setDrafts({});
    setSelectedCell(null);
    try {
      const sheetList = selectedModule.sheets || [];
      const snapshots = await Promise.all(
        sheetList.map(async (sheet) => {
          const result = await api.statisticalSheet(moduleKey, sheet.id);
          return { sheet: result.sheet, cells: result.cells };
        })
      );
      const workbook = buildTestWorkbook(snapshots);
      setTestWorkbook(workbook);
      const active = snapshots.find((entry) => entry.sheet.id === sheetMeta?.id) || snapshots[0];
      if (active) {
        setTestCells(testCellsFromWorkbook(workbook, active.sheet.name, active.cells));
      } else {
        setTestCells([]);
      }
      setTestMode(true);
      setSaveState({ type: "saved", text: "Mode Uji Kosong aktif — perubahan tidak disimpan ke database" });
    } catch (cause) {
      setError(cause.message || "Mode uji gagal disiapkan.");
      setTestWorkbook(null);
      setTestCells([]);
      setTestMode(false);
    } finally {
      setTestLoading(false);
    }
  }, [selectedModule, moduleKey, sheetMeta?.id]);

  const exitTestMode = React.useCallback(() => {
    setTestMode(false);
    setTestWorkbook(null);
    setTestCells([]);
    setSelectedCell(null);
    setDrafts({});
    if (sheetMeta?.id) loadSheet(sheetMeta.id);
  }, [sheetMeta?.id, loadSheet]);

  // Saat berganti lembar di mode uji, sel aktif dihitung ulang dari workbook uji.
  React.useEffect(() => {
    if (!testMode || !testWorkbook || !sheetMeta?.name) return;
    const state = testWorkbook[String(sheetMeta.name).toUpperCase()];
    if (!state) {
      setTestCells([]);
      return;
    }
    const computed = evaluateTestSheet(testWorkbook, sheetMeta.name);
    const base = [];
    for (const [rowIndex, row] of state.rows.entries()) {
      for (const [key, raw] of Object.entries(row || {})) {
        if (raw === null || raw === undefined) continue;
        const col = colIndex(key) + 1;
        if (!col || Number.isNaN(col)) continue;
        base.push({
          row: rowIndex + 1,
          col,
          ref: `${key}${rowIndex + 1}`,
          kind: typeof raw === "string" && raw.trim().startsWith("=") ? "formula" : "input",
          value: computed.has(`${rowIndex}:${key}`) ? computed.get(`${rowIndex}:${key}`) : raw,
          formula: typeof raw === "string" && raw.trim().startsWith("=") ? raw.trim().slice(1) : null,
          version: null,
          numberFormat: null,
        });
      }
    }
    setTestCells(base);
    setSelectedCell(null);
  }, [testMode, testWorkbook, sheetMeta?.name]);

  const setCellDraft = (key, value) => setDrafts((current) => ({ ...current, [key]: value }));

  const saveCell = async (cell) => {
    const key = cellKey(cell.row, cell.col);
    if (cell.kind !== "input" || !(key in drafts) || saving.has(key)) return;
    const value = drafts[key];
    if (String(value ?? "").trim() === "" && (cell.value === null || cell.value === undefined)) {
      setDrafts((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
      return;
    }
    setSaving((current) => new Set([...current, key]));
    setSaveState({ type: "saving", text: "Menyimpan perubahan…" });
    setError("");
    try {
      const result = await api.statisticalUpdateCell({
        sheet_id: sheetMeta.id,
        row: cell.row,
        col: cell.col,
        value,
        base_version: cell.version,
      });
      const updates = new Map((result.recalculated || [])
        .filter((item) => item.sheet_id === sheetMeta.id)
        .map((item) => [
        cellKey(item.row, item.col),
        item.value,
      ]));
      setCells((current) => current.map((item) => {
        const itemKey = cellKey(item.row, item.col);
        if (itemKey === key) return { ...item, value: result.cell.value, version: result.cell.version };
        return updates.has(itemKey) ? { ...item, value: updates.get(itemKey) } : item;
      }));
      setDrafts((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
      setSaveState({ type: "saved", text: "Semua perubahan tersimpan" });
    } catch (cause) {
      setSaveState({ type: "failed", text: "Penyimpanan gagal" });
      setError(cause.message || "Nilai tidak berhasil disimpan.");
      if (cause.status === 409) await loadSheet(sheetMeta.id);
    } finally {
      setSaving((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  const chooseGroup = (nextGroup) => {
    setGroup(nextGroup);
    setShowAllSheets(nextGroup === "all");
    setSheetMeta(null);
  };

  const addYear = async () => {
    if (atMaxYear) {
      setError(`Tahun sudah mencapai batas template (${maxTahun}). Tidak dapat menambah tahun lagi.`);
      return;
    }
    if (!sheetMeta || !window.confirm(`Tambahkan tahun berikutnya pada lembar "${sheetMeta.name}"?`)) return;
    setSaveState({ type: "saving", text: "Menyiapkan kolom tahun baru…" });
    setError("");
    try {
      await api.statisticalAddYear(moduleKey, sheetMeta.id);
      await loadModules();
      if (sheetMeta?.id) await loadSheet(sheetMeta.id);
      setSaveState({ type: "saved", text: "Tahun baru berhasil ditambahkan" });
    } catch (cause) {
      setError(cause.message || "Tahun baru gagal ditambahkan.");
      setSaveState({ type: "failed", text: "Penambahan tahun gagal" });
    }
  };

  const resetModule = async () => {
    if (!window.confirm(`Reset semua angka input di "${selectedModule.name}" ke nilai awal template? Tindakan ini tidak dapat dibatalkan.`)) return;
    setSaveState({ type: "saving", text: "Mengembalikan angka awal…" });
    setError("");
    try {
      await api.statisticalReset(moduleKey);
      if (sheetMeta?.id) await loadSheet(sheetMeta.id);
      setSaveState({ type: "saved", text: "Angka berhasil dikembalikan ke nilai awal" });
    } catch (cause) {
      setError(cause.message || "Reset gagal.");
      setSaveState({ type: "failed", text: "Reset gagal" });
    }
  };

  const openShares = async () => {
    if (!selectedModule) return;
    try {
      setShares(await api.collabShares(selectedModule.workbookKey));
      setShowShares(true);
    } catch (cause) {
      setError(cause.message || "Daftar akses modul gagal dimuat.");
    }
  };

  const refreshShares = async () => {
    if (!selectedModule) return;
    setShares(await api.collabShares(selectedModule.workbookKey));
  };

  const exportCsv = async () => {
    if (!sheetMeta) return;
    try {
      const latest = await api.statisticalSheet(moduleKey, sheetMeta.id);
      downloadCsv(latest.sheet, latest.cells);
    } catch (cause) {
      setError(cause.message || "Ekspor gagal.");
    }
  };

  const visibleSheets = filterSheetsByGroup(selectedModule?.sheets || [], group);
  const shownSheets = showAllSheets ? visibleSheets : visibleSheets.slice(0, 6);
  // Mode Uji Kosong memakai sel hasil hitung browser; mode normal memakai sel dari server.
  const activeCells = testMode ? testCells : cells;
  const structuredTables = sheetMeta ? buildStructuredTables(sheetMeta, activeCells, {
    minYear: fixedModuleKey === "neraca-mineral-energi" ? 2020 : moduleKey === 'neraca-hutan' ? 2015 : undefined,
    maxYear: fixedModuleKey === "neraca-mineral-energi" || moduleKey === 'neraca-hutan' ? 2024 : undefined,
  }) : [];
  const rawLatestYear = React.useMemo(() => {
    if (!activeCells.length) return null;
    const blocks = findYearBlocks(activeCells);
    if (!blocks.length) return null;
    return Math.max(...blocks.map((b) => b.lastYear));
  }, [activeCells]);
  const maxTahun = selectedModule?.maxTahun ?? null;
  const atMaxYear = !!(maxTahun && rawLatestYear !== null && rawLatestYear >= maxTahun);
  const cellsByKey = React.useMemo(() => new Map(activeCells.map((cell) => [cellKey(cell.row, cell.col), cell])), [activeCells]);
  // Sel yang sedang dipilih untuk formula bar (ref + rumus + nilai).
  const selectedCellData = React.useMemo(() => {
    if (!selectedCell) return null;
    return cellsByKey.get(cellKey(selectedCell.row, selectedCell.col)) || selectedCell;
  }, [selectedCell, cellsByKey]);
  const showNumber = (value) => (showFullNumbers ? formatValue(value) : formatCompactValue(value));

  // Ringkasan cepat: tahun yang tampil, jumlah lembar, dan sel terpilih.
  const summary = React.useMemo(() => {
    const years = structuredTables
      .filter((table) => table.firstYear !== null)
      .flatMap((table) => [table.firstYear, table.lastYear]);
    const yearText = years.length ? `${Math.min(...years)}–${Math.max(...years)}` : "—";
    const inputCount = activeCells.filter((cell) => cell.kind === "input").length;
    const formulaCount = activeCells.filter((cell) => cell.kind === "formula").length;
    return { yearText, inputCount, formulaCount };
  }, [structuredTables, activeCells]);

  const handleFormulaSaved = async () => {
    setFormulaEditor(null);
    if (testMode) {
      setError("Perubahan rumus tidak tersedia saat Mode Uji Kosong aktif.");
      return;
    }
    setSaveState({ type: "saving", text: "Memperbarui nilai setelah perubahan rumus…" });
    setError("");
    if (sheetMeta?.id) await loadSheet(sheetMeta.id);
    setSaveState({ type: "saved", text: "Rumus tersimpan dan nilai dihitung ulang" });
  };

  const renderFormulaContent = (formulaCell) => (
    <>
      <span className="stat-formula-value">{showNumber(formulaCell.value)}</span>
      <span className="stat-formula-badge" title="Dihitung otomatis">ƒ</span>
    </>
  );

  const renderLabelCell = (rowNo, sourceCol) => {
    const labelCell = cellsByKey.get(cellKey(rowNo, sourceCol));
    if (labelCell?.kind === "formula" && canManage) {
      return (
        <button
          type="button"
          className="stat-formula-edit stat-formula-edit-label"
          title={`Ubah rumus ${sheetMeta?.name}!${labelCell.ref}`}
          onClick={() => setFormulaEditor(labelCell)}
        >
          {renderFormulaContent(labelCell)}
        </button>
      );
    }
    return formatValue(labelCell?.value);
  };

  return (
    <section className={`stat-page${darkMode ? " stat-dark" : ""}${fixedModuleKey ? " stat-full" : ""}`}>
      <header className="stat-header">
        <div>
          <div className="stat-eyebrow">PENGOLAHAN DATA STATISTIK</div>
          <h1>{fixedModuleKey ? selectedModule?.name || "Neraca Aset Mineral & Energi" : "Spreadsheet Statistik"}</h1>
          <p>
            {fixedModuleKey
              ? "Workbook Neraca Aset Mineral & Energi · data input tersimpan bersama dan formula dihitung otomatis."
              : "Data input disimpan bersama dan indikator formula dihitung otomatis oleh sistem."}
          </p>
        </div>
        <div className="stat-actions">
          <button className="stat-secondary" onClick={toggleTheme} aria-label="Ubah mode gelap">
            {darkMode ? "☀️" : "🌙"} Tema
          </button>
          <button
            className="stat-secondary"
            onClick={() => setShowFullNumbers((value) => !value)}
            aria-pressed={showFullNumbers}
            title="Tampilkan nilai dengan presisi penuh, bukan pembulatan 2 desimal"
          >
            {showFullNumbers ? "Sembunyikan Angka Panjang" : "Tampilkan Semua Angka"}
          </button>
          <button className="stat-secondary" onClick={exportCsv} disabled={!sheetMeta || testMode}>
            Unduh CSV
          </button>
          {access?.write && (
            <button
              className={`stat-secondary${testMode ? " stat-test-active" : ""}`}
              onClick={() => (testMode ? exitTestMode() : enterTestMode())}
              disabled={testLoading || !selectedModule}
              title="Mode uji memakai data sementara di browser dan tidak mengubah database."
            >
              {testLoading ? "Menyiapkan…" : testMode ? "Keluar Mode Uji" : "Mode Uji Kosong"}
            </button>
          )}
          <button
            className="stat-secondary"
            onClick={() => {
              if (testMode) {
                setSelectedCell(null);
                setTestWorkbook((current) => (current ? { ...current } : current));
                return;
              }
              if (sheetMeta?.id) loadSheet(sheetMeta.id);
            }}
            disabled={loading || testLoading}
          >
            Muat Ulang
          </button>
          {canManage && !testMode && <button className="stat-secondary" onClick={openShares} disabled={!selectedModule}>Bagikan Modul</button>}
          {canManage && !testMode && <>
            <button
              className="stat-secondary"
              onClick={addYear}
              disabled={!sheetMeta || atMaxYear}
              title={atMaxYear ? `Sudah di batas template (${maxTahun})` : undefined}
            >
              Tambah Tahun
            </button>
            <button className="stat-danger" onClick={resetModule} disabled={!selectedModule}>Reset Angka</button>
          </>}
        </div>
      </header>

      <div className={`stat-save-status stat-${saveState.type}`} role="status">
        <span className="stat-status-dot" />
        {saveState.text || "Perubahan tersimpan pada database"}
        {access && <span className="stat-access-label">{access.write ? "Dapat mengedit" : "Baca saja"}</span>}
      </div>

      {testMode && (
        <div className="stat-test-banner" role="status">
          <strong>Mode Uji Kosong aktif.</strong>
          <span>
            Seluruh angka input dikosongkan dan formula dihitung ulang di browser. Tidak ada perubahan yang dikirim ke
            database — keluar dari mode ini untuk kembali ke data asli.
          </span>
        </div>
      )}

      {selectedModule && (
        <div className="stat-summary">
          <div className="stat-summary-card">
            <span>Rentang tahun tampil</span>
            <strong>{summary.yearText}</strong>
          </div>
          <div className="stat-summary-card">
            <span>Sel input</span>
            <strong>{summary.inputCount.toLocaleString("id-ID")}</strong>
          </div>
          <div className="stat-summary-card">
            <span>Sel formula</span>
            <strong>{summary.formulaCount.toLocaleString("id-ID")}</strong>
          </div>
        </div>
      )}

      {sheetMeta && (
        <div className="stat-formula-bar">
          <div className="stat-formula-cell-name">
            {selectedCellData ? `${sheetMeta.name}!${selectedCellData.ref || `${colName(selectedCellData.col - 1)}${selectedCellData.row}`}` : "—"}
          </div>
          <div className={`stat-formula-icon${selectedCellData?.kind === "formula" ? " formula" : ""}`} title={selectedCellData?.kind === "formula" ? "Sel formula" : "Sel input"}>
            {selectedCellData?.kind === "formula" ? "ƒx" : "fx"}
          </div>
          <div className="stat-formula-value">
            {!selectedCellData && <small>Pilih sel pada tabel untuk melihat rumus dan nilainya</small>}
            {selectedCellData && (
              <div className="stat-formula-detail">
                <span className="stat-formula-expr">
                  <small>{selectedCellData.kind === "formula" ? "Rumus" : "Nilai input"}</small>
                  <code>
                    {selectedCellData.kind === "formula"
                      ? selectedCellData.formula
                        ? `=${selectedCellData.formula}`
                        : "—"
                      : formatValue(selectedCellData.value) || "(kosong)"}
                  </code>
                </span>
                <span className="stat-formula-result">
                  <small>Hasil</small>
                  <code>{showNumber(selectedCellData.value) || "(kosong)"}</code>
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {error && <div className="stat-error" role="alert">{error}</div>}
      {loading && <div className="stat-loading">Memuat tabel statistik…</div>}
      {!loading && !selectedModule && !error && (
        <div className="stat-empty">
          {fixedModuleKey ? "Workbook Mineral & Energi tidak tersedia untuk akun ini." : "Belum ada modul yang dibagikan ke akun ini."}
        </div>
      )}

      {!!selectedModule && <>
        <div className="stat-toolbar">
          {fixedModuleKey ? (
            <strong>{selectedModule?.name || "Neraca Aset Mineral & Energi"}</strong>
          ) : (
            <>
              <label htmlFor="stat-module">Modul data</label>
              <select id="stat-module" value={moduleKey} onChange={(event) => {
                setModuleKey(event.target.value);
                setSheetMeta(null);
                setGroup("primary");
              }}>
                {modules.map((module) => <option key={module.key} value={module.key}>{module.name}</option>)}
              </select>
            </>
          )}
          <span>Perubahan angka input langsung disimpan setelah dikonfirmasi.</span>
        </div>

        <nav className="stat-category-tabs" aria-label="Kategori tabel statistik">
          {[
            ["primary", "Lembar Utama"],
            ["parameters", "Data Penunjang & Parameter"],
            ["other", "Lembar Lainnya"],
            ["all", "Semua Lembar"],
          ].map(([key, label]) => (
            <button key={key} className={group === key ? "active" : ""} onClick={() => chooseGroup(key)}>{label}</button>
          ))}
        </nav>

        <nav className="stat-sheet-tabs" aria-label="Lembar dalam modul">
          {shownSheets.map((sheet) => (
            <button
              key={sheet.id}
              className={sheet.id === sheetMeta?.id ? "active" : ""}
              onClick={() => setSheetMeta({ id: sheet.id })}
            >
              {sheet.name}
              {sheet.hidden && <span className="stat-hidden-badge" title="Sheet tersembunyi, hanya muncul di Lembar Lainnya">tersembunyi</span>}
            </button>
          ))}
          {!showAllSheets && visibleSheets.length > 6 &&
            <button className="stat-more" onClick={() => setShowAllSheets(true)}>Lihat semua ({visibleSheets.length})</button>}
        </nav>

        {sheetMeta && selectedSheet && (
          <div className="stat-table-heading">
            <div>
              <h2>{sheetMeta.name}</h2>
              <span>Tabel indikator terstruktur · biru menandai hasil formula · input disimpan otomatis</span>
            </div>
            <button className="stat-secondary" onClick={() => loadSheet(sheetMeta.id)}>Muat ulang</button>
          </div>
        )}

        {structuredTables.map((table) => {
          const yearCount = table.firstYear === null ? 0 : table.lastYear - table.firstYear + 1;
          const totalColumns = table.columns.length + yearCount;
          return (
            <section className="stat-table-card" key={table.key}>
              <div className="stat-table-card-heading">
                <div>
                  <strong>{yearCount ? "Data tahunan" : "Data penunjang"}</strong>
                  {yearCount > 0 && <span>{table.firstYear}–{table.lastYear}</span>}
                </div>
                <div className="stat-cell-legend">
                  <span><i className="stat-legend-input" /> Input</span>
                  <span><i className="stat-legend-formula" /> Formula otomatis</span>
                </div>
              </div>
              <div className="stat-table-scroll">
                <table
                  className="stat-table stat-structured-table"
                  style={{
                    "--stat-first-col-width": structuredColumnWidth(table.columns[0]),
                    "--stat-second-col-width": structuredColumnWidth(table.columns[1]),
                  }}
                >
                  <colgroup>
                    {table.columns.map((column, index) => (
                      <col
                        key={column.key || column.sourceCol}
                        className={column.key ? `stat-column-${column.key}` : `stat-column-source-${index}`}
                        style={{ width: structuredColumnWidth(column) }}
                      />
                    ))}
                    {Array.from({ length: yearCount }, (_, index) => (
                      <col key={`year-${index}`} className="stat-column-year" style={{ width: "124px" }} />
                    ))}
                  </colgroup>
                  <thead>
                    <tr>
                      {table.columns.map((column, index) => (
                        <th
                          key={column.key || column.sourceCol}
                          className={index < 2 && column.sourceCol ? `stat-sticky-col stat-sticky-${index}` : ""}
                        >
                          {column.label}
                        </th>
                      ))}
                      {Array.from({ length: yearCount }, (_, index) => (
                        <th key={table.firstYear + index}>{table.firstYear + index}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {table.rows.map((row) => {
                      if (row.section) {
                        return (
                          <tr className="stat-section-row" key={`section-${row.rowNo}`}>
                            <th colSpan={totalColumns}>{row.labelText}</th>
                          </tr>
                        );
                      }
                      return (
                        <tr key={row.rowNo}>
                          {table.columns.map((column, index) => {
                            if (column.key === "unit") {
                              return <td key={column.key} className="stat-unit-value">{row.unit || "—"}</td>;
                            }
                            if (column.key === "kind") {
                              const typeKey = row.typeLabel.toLowerCase().replace(/\s+/g, "-");
                              return <td key={column.key}><span className={`stat-kind stat-kind-${typeKey}`}>{row.typeLabel}</span></td>;
                            }
                            return (
                              <td
                                key={column.key || column.sourceCol}
                                className={index < 2 ? `stat-sticky-col stat-sticky-${index}` : ""}
                              >
                                {renderLabelCell(row.rowNo, column.sourceCol)}
                              </td>
                            );
                          })}
                          {row.yearCells.map((cell, index) => {
                            const colNo = table.startCol + index;
                            const key = cellKey(row.rowNo, colNo);
                            const isSelected = selectedCell?.row === row.rowNo && selectedCell?.col === colNo;
                            const value = cell?.kind === "input" && key in drafts
                              ? drafts[key]
                              : showNumber(cell?.value);
                            // Mode Uji Kosong tidak pernah menulis ke database.
                            const editable = cell?.kind === "input" && !!access?.write && !testMode;
                            const baseClass = row.typeLabel === "Formula" || cell?.kind === "formula"
                              ? "stat-formula-cell"
                              : cell?.kind === "input"
                                ? "stat-input-cell"
                                : "";
                            return (
                              <td
                                key={table.firstYear + index}
                                className={`${baseClass}${isSelected ? " stat-cell-selected" : ""}`}
                                onClick={() => {
                                  if (!cell) return;
                                  setSelectedCell({
                                    row: cell.row,
                                    col: cell.col,
                                    ref: cell.ref,
                                    kind: cell.kind,
                                    formula: cell.formula,
                                    value: cell.value,
                                  });
                                }}
                                onFocus={() => {
                                  if (!cell) return;
                                  setSelectedCell({
                                    row: cell.row,
                                    col: cell.col,
                                    ref: cell.ref,
                                    kind: cell.kind,
                                    formula: cell.formula,
                                    value: cell.value,
                                  });
                                }}
                              >
                                {editable ? (
                                  <input
                                    aria-label={`${sheetMeta.name} ${row.labelText} ${table.firstYear + index}`}
                                    inputMode="decimal"
                                    value={value}
                                    onChange={(event) => setCellDraft(key, event.target.value)}
                                    onBlur={() => {
                                      if (cancelBlurSave.current) {
                                        cancelBlurSave.current = false;
                                        return;
                                      }
                                      saveCell(cell);
                                    }}
                                    onKeyDown={(event) => {
                                      if (event.key === "Enter") event.currentTarget.blur();
                                      if (event.key === "Escape") {
                                        cancelBlurSave.current = true;
                                        setDrafts((current) => {
                                          const next = { ...current };
                                          delete next[key];
                                          return next;
                                        });
                                        event.currentTarget.blur();
                                      }
                                    }}
                                    disabled={saving.has(key)}
                                  />
                                ) : cell?.kind === "formula" && canManage && !testMode ? (
                                  <button
                                    type="button"
                                    className="stat-formula-edit"
                                    title={`Ubah rumus ${sheetMeta.name}!${cell.ref}`}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      setFormulaEditor(cell);
                                    }}
                                  >
                                    {renderFormulaContent(cell)}
                                  </button>
                                ) : (
                                  <span className={cell?.kind === "formula" ? "stat-formula-value" : ""}>
                                    {value}
                                    {cell?.kind === "formula" && <span className="stat-formula-badge" title="Dihitung otomatis">ƒ</span>}
                                  </span>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          );
        })}
        {sheetMeta && !structuredTables.length && (
          <div className="stat-empty">Lembar ini tidak memiliki deret tahun yang bisa ditampilkan sebagai tabel statistik.</div>
        )}
      </>}
      {showShares && selectedModule && (
        <ShareDialog
          shares={shares}
          canManage={canManage}
          onGrant={async (email, peran) => {
            try {
              await api.collabGrant(selectedModule.workbookKey, { email, peran });
              await refreshShares();
            } catch (cause) {
              setError(cause.message || "Akses tidak berhasil diberikan.");
            }
          }}
          onSet={async (userId, peran) => {
            try {
              await api.collabSetShare(selectedModule.workbookKey, userId, { peran });
              await refreshShares();
            } catch (cause) {
              setError(cause.message || "Akses tidak berhasil diubah.");
            }
          }}
          onRevoke={async (userId) => {
            try {
              await api.collabRevokeShare(selectedModule.workbookKey, userId);
              await refreshShares();
            } catch (cause) {
              setError(cause.message || "Akses tidak berhasil dicabut.");
            }
          }}
          onClose={() => setShowShares(false)}
        />
      )}
      {formulaEditor && sheetMeta && (
        <FormulaEditorDialog
          sheetId={sheetMeta.id}
          sheetName={sheetMeta.name}
          cell={formulaEditor}
          onClose={() => setFormulaEditor(null)}
          onSaved={handleFormulaSaved}
        />
      )}
    </section>
  );
}
