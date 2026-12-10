import React from "react";
import { api } from "../api.js";
import { canEditData, isAdmin } from "../auth.js";
import { ensureCollabSocket } from "../collabSocket.js";
import FormulaEditorDialog from "../components/FormulaEditorDialog.jsx";
import Logo from "../components/Logo.jsx";
import Modal from "../components/Modal.jsx";
import TimberLogo from "../components/TimberLogo.jsx";
import { useToast } from "../components/Toast.jsx";
import {
  EMPTY_TIMBER_VALUES,
  TIMBER_VALUE_FIELDS,
  buildTimberWorkbook,
  defaultTimberFormula,
  previewTimberFormula,
  timberCellRef,
  timberRowsFromGrid,
} from "../neracaTimberFormulas.js";
import {
  IconAlert,
  IconCheck,
  IconCoins,
  IconPlus,
  IconRotate,
  IconTable,
  IconTrash,
} from "../components/Icons.jsx";
import "./InputPengolahanNeraca.css";
import "./HasilPengolahanNeraca.css";

const SHEETS = [
  { name: "Jati Jawa", kind: "regional", region: "Pulau Jawa", rateLabel: "Discount Rate" },
  { name: "Rimba Jawa", kind: "regional", region: "Pulau Jawa", rateLabel: "Government Bond-Inflasi" },
  { name: "Rimba Luar Jawa", kind: "regional", region: "Luar Jawa", rateLabel: "Government Bond-Inflasi" },
  { name: "Rekap JJ", kind: "recapRegional", source: "Jati Jawa", region: "Pulau Jawa" },
  { name: "Rekap RJ", kind: "recapRegional", source: "Rimba Jawa", region: "Pulau Jawa" },
  { name: "Rekap RLJ", kind: "recapRegional", source: "Rimba Luar Jawa", region: "Luar Jawa" },
  { name: "Rekap", kind: "recapNational", region: "Indonesia" },
];

const REGIONAL_SHEETS = SHEETS.filter((sheet) => sheet.kind === "regional").map((sheet) => sheet.name);
const MIN_REGIONAL_YEAR = 2008;
const MIN_NATIONAL_YEAR = 1990;
const DEFAULT_DISPLAY_YEARS = [2020, 2021, 2022, 2023, 2024];
const OPENING_STOCK_ENTRY_YEAR = 2020;

function yearRange(start, end) {
  return Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => start + index);
}

// Daftar field & nilai awal berasal dari modul rumus agar halaman dan mesin
// rumus memakai sumber yang sama.
const FIELDS = TIMBER_VALUE_FIELDS;

const EMPTY_VALUES = EMPTY_TIMBER_VALUES;

const numberFormatters = {
  2: new Intl.NumberFormat("id-ID", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  3: new Intl.NumberFormat("id-ID", { minimumFractionDigits: 3, maximumFractionDigits: 3 }),
  4: new Intl.NumberFormat("id-ID", { minimumFractionDigits: 4, maximumFractionDigits: 4 }),
};

function num(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function round(value) {
  return Math.round(num(value) * 1e6) / 1e6;
}

function formatNumber(value, decimals = 2) {
  return Number.isFinite(num(value))
    ? (numberFormatters[decimals] || numberFormatters[2]).format(num(value))
    : "—";
}

function formatFullNumber(value) {
  const numeric = num(value);
  return String(Number(numeric.toPrecision(15)));
}

function physicalFromValues(values, previous) {
  const persediaanAkhir = round(
    values.persediaanAwal +
      values.pertumbuhan +
      values.penanaman -
      values.konversiKerusakan -
      values.penebangan
  );
  return {
    persediaanAwal: num(values.persediaanAwal),
    pertumbuhan: num(values.pertumbuhan),
    penanaman: num(values.penanaman),
    konversiKerusakan: num(values.konversiKerusakan),
    penebangan: num(values.penebangan),
    persediaanAkhir,
    perkiraanCadangan: values.penebangan > 0 ? persediaanAkhir / values.penebangan : 0,
    lajuPersediaanAkhir:
      previous && previous.fisik.persediaanAkhir
        ? (persediaanAkhir / previous.fisik.persediaanAkhir) * 100 - 100
        : 0,
  };
}


function calculateNational(valuesByYear, regionalRows, years) {
  const regionalByYear = new Map();
  REGIONAL_SHEETS.forEach((sheet) => {
    (regionalRows[sheet] || []).forEach((row) => {
      if (!regionalByYear.has(row.year)) regionalByYear.set(row.year, {});
      regionalByYear.get(row.year)[sheet] = row;
    });
  });
  const rows = [];
  years.forEach((year, index) => {
    const previous = index > 0 ? rows[index - 1] : null;
    if (year >= MIN_REGIONAL_YEAR) {
      const yearRows = regionalByYear.get(year) || {};
      const rowFor = (sheet) => yearRows[sheet] || { fisik: {}, moneter: {} };
      const sum = (pick) => REGIONAL_SHEETS.reduce((total, sheet) => total + num(pick(rowFor(sheet))), 0);
      const fisik = {
        persediaanAwal: sum((row) => row.fisik.persediaanAwal),
        pertumbuhan: sum((row) => row.fisik.pertumbuhan),
        penanaman: sum((row) => row.fisik.penanaman),
        konversiKerusakan: sum((row) => row.fisik.konversiKerusakan),
        penebangan: sum((row) => row.fisik.penebangan),
        persediaanAkhir: sum((row) => row.fisik.persediaanAkhir),
        perkiraanCadangan: sum((row) => row.fisik.persediaanAkhir) / Math.max(sum((row) => row.fisik.penebangan), 1e-9),
        lajuPersediaanAkhir:
          previous && previous.fisik.persediaanAkhir
            ? (sum((row) => row.fisik.persediaanAkhir) / previous.fisik.persediaanAkhir) * 100 - 100
            : 0,
      };
      const moneter = {
        persediaanAwal: sum((row) => row.moneter.persediaanAwal),
        pertumbuhan: sum((row) => row.moneter.pertumbuhan),
        penanaman: sum((row) => row.moneter.penanaman),
        konversiKerusakan: sum((row) => row.moneter.konversiKerusakan),
        penebangan: sum((row) => row.moneter.penebangan),
        revaluasi: sum((row) => row.moneter.revaluasi),
        stokAkhir: sum((row) => row.moneter.stokAkhir),
        unitRent: 0,
      };
      rows.push({ year, valuesByYear: null, fisik, moneter, historical: false });
      return;
    }
    const values = valuesByYear.get(year);
    const fisik = physicalFromValues(values || EMPTY_VALUES, previous);
    const source = values || EMPTY_VALUES;
    const moneter = {
      persediaanAwal: num(source.moneterAwal),
      pertumbuhan: num(source.moneterPertumbuhan),
      penanaman: num(source.moneterPenanaman),
      konversiKerusakan: num(source.moneterKerusakan),
      penebangan: num(source.moneterPenebangan),
      revaluasi: num(source.moneterRevaluasi),
      stokAkhir: 0,
      unitRent: 0,
    };
    moneter.stokAkhir = round(
      moneter.persediaanAwal +
        moneter.pertumbuhan +
        moneter.penanaman -
        moneter.konversiKerusakan -
        moneter.penebangan +
        moneter.revaluasi
    );
    rows.push({ year, valuesByYear: values, fisik, moneter, historical: true });
  });
  return rows;
}

const PHYSICAL_INPUT_COLUMNS = [
  { key: "persediaanAwal", label: "Persediaan Awal" },
  { key: "pertumbuhan", label: "Pertumbuhan" },
  { key: "penanaman", label: "Penanaman" },
  { key: "konversiKerusakan", label: "Konversi & Kerusakan" },
  { key: "penebangan", label: "Penebangan" },
];

const PHYSICAL_FORMULA_COLUMNS = [
  { key: "persediaanAkhir", label: "Persediaan Akhir", formula: "=Persediaan Awal + Pertumbuhan + Penanaman - Konversi & Kerusakan - Penebangan" },
  { key: "perkiraanCadangan", label: "Perkiraan Cadangan", formula: "=IF(Penebangan>0; Persediaan Akhir / Penebangan; 0)" },
  { key: "lajuPersediaanAkhir", label: "Laju Persediaan Akhir", formula: "=IF(Persediaan Akhir(t-1)>0; (Persediaan Akhir / Persediaan Akhir(t-1))*100 - 100; 0)" },
];

const NPV_INPUT_COLUMNS = [
  { key: "bondRate", label: "Discount Rate", decimals: 3 },
  { key: "gos", label: "GOS per unit (Rp/m3)" },
];

const NPV_FORMULA_COLUMNS = [
  { key: "resourceRent", label: "Resource Rent (miliar Rp)" },
  { key: "umurCadangan", label: "Umur Cadangan" },
  { key: "faktorDiskon", label: "Discount Factor", decimals: 4 },
  { key: "npv", label: "NPV (miliar Rp)" },
  { key: "npvPerStok", label: "NPV per Stok Akhir (Rp/m3)" },
];

const MONETARY_FORMULA_COLUMNS = [
  { key: "persediaanAwal", label: "Persediaan Awal" },
  { key: "pertumbuhan", label: "Pertumbuhan" },
  { key: "penanaman", label: "Penanaman" },
  { key: "konversiKerusakan", label: "Konversi & Kerusakan" },
  { key: "penebangan", label: "Penebangan" },
  { key: "revaluasi", label: "Revaluasi" },
  { key: "stokAkhir", label: "Stok Akhir" },
  { key: "unitRent", label: "Unit Rent (ribu Rp/m3)" },
];

const RECAP_PHYSICAL_ROWS = [
  { label: "1. Persediaan awal", get: (row) => row.fisik.persediaanAwal },
  { label: "2. Penambahan", get: (row) => row.fisik.pertumbuhan + row.fisik.penanaman },
  { label: "Pertumbuhan", get: (row) => row.fisik.pertumbuhan },
  { label: "Penanaman", get: (row) => row.fisik.penanaman },
  { label: "3.Pengurangan", get: (row) => row.fisik.konversiKerusakan + row.fisik.penebangan },
  { label: "Kerusakan", get: (row) => row.fisik.konversiKerusakan },
  { label: "Penebangan", get: (row) => row.fisik.penebangan },
  { label: "4. Persediaan akhir", get: (row) => row.fisik.persediaanAkhir },
];

const RECAP_MONETARY_ROWS = [
  { label: "1. Persediaan awal", get: (row) => row.moneter.persediaanAwal },
  { label: "2. Penambahan", get: (row) => row.moneter.pertumbuhan + row.moneter.penanaman },
  { label: "Pertumbuhan", get: (row) => row.moneter.pertumbuhan },
  { label: "Penanaman", get: (row) => row.moneter.penanaman },
  { label: "3.Pengurangan", get: (row) => row.moneter.konversiKerusakan + row.moneter.penebangan },
  { label: "Kerusakan", get: (row) => row.moneter.konversiKerusakan },
  { label: "Penebangan", get: (row) => row.moneter.penebangan },
  { label: "4. Revaluasi", get: (row) => row.moneter.revaluasi },
  { label: "5. Persediaan akhir", get: (row) => row.moneter.stokAkhir },
];

function InputCell({
  value,
  editable,
  onChange,
  title,
  decimals = 2,
  cellId,
  cellLabel,
  selectedCellId,
  onSelectCell,
  showFullNumbers = false,
}) {
  const [focused, setFocused] = React.useState(false);
  const [draft, setDraft] = React.useState("");
  const isSelected = Boolean(cellId && selectedCellId === cellId);
  const safeValue = Number.isFinite(Number(value)) ? Number(value) : 0;
  const fullValue = formatFullNumber(safeValue);
  const selectCell = (selectedValue = safeValue) => {
    if (cellId) onSelectCell?.({ id: cellId, label: cellLabel, value: selectedValue, isFormula: false });
  };
  if (!editable) {
    return (
      <td
        className={`cell-input${isSelected ? " cell-selected" : ""}`}
        title={title}
        onClick={() => selectCell()}
      >
        {showFullNumbers ? fullValue : formatNumber(safeValue, decimals)}
      </td>
    );
  }
  const displayValue = focused
    ? draft
    : showFullNumbers
      ? fullValue
      : safeValue === 0
        ? ""
        : safeValue.toFixed(decimals);
  const fullValueLength = Math.max(String(displayValue).length, 4);
  const commitDraft = (raw) => {
    if (raw === "" || raw === "-" || raw === "." || raw === "-.") {
      onChange(0);
      selectCell(0);
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return;
    onChange(parsed);
    selectCell(parsed);
  };
  return (
    <td
      className={`cell-input${isSelected ? " cell-selected" : ""}`}
      title={title || "Input manual"}
      onClick={() => selectCell()}
    >
      <input
        type="number"
        step="any"
        size={showFullNumbers ? fullValueLength : undefined}
        style={showFullNumbers ? { width: `calc(${fullValueLength}ch + 2rem)` } : undefined}
        value={displayValue}
        onFocus={(event) => {
          setFocused(true);
          setDraft(
            safeValue === 0 ? "" : showFullNumbers ? fullValue : safeValue.toFixed(decimals)
          );
          event.target.select();
          selectCell();
        }}
        onBlur={() => setFocused(false)}
        onChange={(event) => {
          const raw = event.target.value;
          setDraft(raw);
          commitDraft(raw);
        }}
      />
    </td>
  );
}

function FormulaCell({
  value,
  title,
  decimals = 2,
  cellId,
  cellLabel,
  selectedCellId,
  onSelectCell,
  showFullNumbers = false,
  formula = "",
  onEditFormula,
}) {
  const isSelected = Boolean(cellId && selectedCellId === cellId);
  const selectCell = () => {
    if (cellId) onSelectCell?.({ id: cellId, label: cellLabel, value, isFormula: true, formula });
  };
  return (
    <td
      className={`cell-formula${isSelected ? " cell-selected" : ""}${
        onEditFormula ? " cell-formula-editable" : ""
      }`}
      title={
        onEditFormula
          ? `Klik dua kali untuk mengubah rumus (admin). ${formula ? `Rumus: ${formula}` : ""}`.trim()
          : formula
            ? `Rumus: ${formula}`
            : title || "Dihitung otomatis (fx)"
      }
      onClick={selectCell}
      onDoubleClick={onEditFormula ? () => onEditFormula() : undefined}
      onFocus={selectCell}
      onKeyDown={
        onEditFormula
          ? (event) => {
              if (event.key === "Enter" && event.altKey) {
                event.preventDefault();
                onEditFormula();
              }
            }
          : undefined
      }
      tabIndex={0}
    >
      {showFullNumbers ? formatFullNumber(value) : formatNumber(value, decimals)}{" "}
      <span className="fx-tag">fx</span>
    </td>
  );
}

function Panel({ icon, title, description, children }) {
  return (
    <section className="hpn-panel">
      <div className="hpn-panel-heading">
        <div className="hpn-panel-icon">{icon}</div>
        <div>
          <h2>{title}</h2>
          <p>{description}</p>
        </div>
      </div>
      <div className="hpn-table-wrap">{children}</div>
    </section>
  );
}

export default function HasilPengolahanNeraca({ user }) {
  const toast = useToast();
  const canEdit = canEditData(user);
  const canManage = isAdmin(user);
  const [allRecords, setAllRecords] = React.useState([]);
  const recordsRef = React.useRef(allRecords);
  const [sharedYears, setSharedYears] = React.useState([]);
  const [addYearOpen, setAddYearOpen] = React.useState(false);
  const [newYear, setNewYear] = React.useState("");
  const [addingYear, setAddingYear] = React.useState(false);
  const [deleteYearOpen, setDeleteYearOpen] = React.useState(false);
  const [yearToDelete, setYearToDelete] = React.useState("");
  const [deletingYear, setDeletingYear] = React.useState(false);
  const [resettingToTemplate, setResettingToTemplate] = React.useState(false);
  const latestSharedYear = sharedYears.length ? Math.max(...sharedYears) : null;
  const nextSharedYear = latestSharedYear === null ? null : latestSharedYear + 1;
  const [activeSheet, setActiveSheet] = React.useState(SHEETS[0].name);
  const [selectedCell, setSelectedCell] = React.useState(null);
  const [formulaOverrides, setFormulaOverrides] = React.useState([]);
  const [formulaDialog, setFormulaDialog] = React.useState(null);
  const [formulaHistory, setFormulaHistory] = React.useState([]);
  const [formulaHistoryLoading, setFormulaHistoryLoading] = React.useState(false);
  const [showFullNumbers, setShowFullNumbers] = React.useState(false);
  const [testMode, setTestMode] = React.useState(false);
  const [testRecords, setTestRecords] = React.useState([]);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");
  const [saveError, setSaveError] = React.useState("");
  const [lastSavedAt, setLastSavedAt] = React.useState(null);
  const [refreshKey, setRefreshKey] = React.useState(0);
  const [dirty, setDirty] = React.useState(() => new Set());
  const [theme, setTheme] = React.useState(() => localStorage.getItem("sisnerling_neraca_theme") || "light");
  const pendingSaves = React.useRef(new Map());
  const autosaveTimer = React.useRef(null);
  const savingRef = React.useRef(false);

  React.useEffect(() => {
    document.body.classList.toggle("stat-dark-active", theme === "dark");
    return () => document.body.classList.remove("stat-dark-active");
  }, [theme]);

  const toggleTheme = () => {
    setTheme((current) => {
      const next = current === "dark" ? "light" : "dark";
      localStorage.setItem("sisnerling_neraca_theme", next);
      return next;
    });
  };

  const setRecords = React.useCallback((updater) => {
    const next = typeof updater === "function" ? updater(recordsRef.current) : updater;
    recordsRef.current = next;
    setAllRecords(next);
    return next;
  }, []);

  const flushPending = React.useCallback(async () => {
    if (autosaveTimer.current) {
      clearTimeout(autosaveTimer.current);
      autosaveTimer.current = null;
    }
    if (savingRef.current) return;
    const entries = [...pendingSaves.current.values()];
    if (!entries.length) return;

    savingRef.current = true;
    setSaving(true);
    setSaveError("");
    let failed = 0;
    let savedCount = 0;
    let latestUpdatedAt = null;

    for (const entry of entries) {
      if (!pendingSaves.current.has(entry.key)) continue;
      try {
        const saved = await api.saveTimberHasil(entry.sheet, entry.year, entry.values);
        const currentPending = pendingSaves.current.get(entry.key);
        const hasNewer = currentPending && currentPending !== entry;
        if (!hasNewer) {
          setRecords((prev) =>
            prev.map((item) =>
              item.sheet === entry.sheet && Number(item.year) === entry.year
                ? { ...item, values: saved.values, updatedAt: saved.updatedAt }
                : item
            )
          );
          setDirty((prev) => {
            const next = new Set(prev);
            next.delete(entry.key);
            return next;
          });
          pendingSaves.current.delete(entry.key);
          savedCount += 1;
        }
        latestUpdatedAt = saved.updatedAt || latestUpdatedAt;
      } catch {
        failed += 1;
      }
    }

    if (latestUpdatedAt) setLastSavedAt(latestUpdatedAt);
    setSaving(false);
    savingRef.current = false;
    if (failed) {
      const message = `${failed} perubahan belum tersimpan. Periksa MySQL lalu klik "Simpan Perubahan".`;
      setSaveError(message);
      toast(message, "error");
    } else if (savedCount) {
      toast(`${savedCount} perubahan tersimpan di database.`, "success");
    }
  }, [setRecords, toast]);

  const scheduleAutosave = React.useCallback(() => {
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    autosaveTimer.current = setTimeout(() => {
      autosaveTimer.current = null;
      flushPending();
    }, 400);
  }, [flushPending]);

  React.useEffect(() => {
    return () => {
      if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
      if (pendingSaves.current.size) flushPending();
    };
  }, [flushPending]);

  React.useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    Promise.all([
      api.getTimberHasil(),
      api.neracaSpreadsheet().catch(() => ({ years: [] })),
      api.getTimberFormulas().catch(() => ({ overrides: [] })),
    ])
      .then(([response, stateResponse, formulaResponse]) => {
        if (!active) return;
        if (!Array.isArray(response.rows)) {
          throw new Error("Format data hasil Timber dari server tidak valid.");
        }
        const mergedRows = response.rows.map((item) => {
          const key = `${item.sheet}::${item.year}`;
          const pending = pendingSaves.current.get(key);
          return pending ? { ...item, values: { ...item.values, ...pending.values } } : item;
        });
        setRecords(mergedRows);
        setFormulaOverrides(
          Array.isArray(formulaResponse && formulaResponse.overrides) ? formulaResponse.overrides : []
        );
        setSharedYears(
          (Array.isArray(stateResponse.years) ? stateResponse.years : [])
            .map(Number)
            .filter((year) => Number.isInteger(year))
            .sort((a, b) => a - b)
        );
        // data dimuat; tahun ditampilkan mengikuti sharedYears/displayYears
      })
      .catch((err) => {
        if (!active) return;
        setError(err.message || "Gagal memuat data hasil Timber dari database.");
        setRecords([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [refreshKey, setRecords]);

  React.useEffect(() => {
    const socket = ensureCollabSocket();
    if (!socket) return undefined;
    const onNeracaUpdated = (payload) => {
      if (payload && payload.module && payload.module !== "timber") return;
      const action = payload && payload.action;
      if (action === "restore" || action === "year" || action === "reset") {
        if (autosaveTimer.current) {
          clearTimeout(autosaveTimer.current);
          autosaveTimer.current = null;
        }
        pendingSaves.current.clear();
        setDirty(new Set());
        setSaveError("");
        setRefreshKey((key) => key + 1);
        return;
      }
      flushPending().finally(() => setRefreshKey((key) => key + 1));
    };
    socket.on("neraca-updated", onNeracaUpdated);
    return () => {
      socket.off("neraca-updated", onNeracaUpdated);
    };
  }, [flushPending]);

  const displayYears = React.useMemo(() => {
    if (!sharedYears.length) return DEFAULT_DISPLAY_YEARS;
    const years = sharedYears.filter((year) => year >= OPENING_STOCK_ENTRY_YEAR);
    return years.length ? years : sharedYears;
  }, [sharedYears]);
  const maxDisplayYear =
    displayYears[displayYears.length - 1] || DEFAULT_DISPLAY_YEARS[DEFAULT_DISPLAY_YEARS.length - 1];
  const regionalYears = React.useMemo(() => yearRange(MIN_REGIONAL_YEAR, maxDisplayYear), [maxDisplayYear]);
  const nationalYears = React.useMemo(() => yearRange(MIN_NATIONAL_YEAR, maxDisplayYear), [maxDisplayYear]);

  const sourceRecords = testMode ? testRecords : allRecords;
  const valuesBySheet = React.useMemo(() => {
    const result = new Map();
    sourceRecords.forEach((record) => {
      const sheet = String(record.sheet || "");
      const year = Number(record.year);
      if (!result.has(sheet)) result.set(sheet, new Map());
      result.get(sheet).set(year, { ...EMPTY_VALUES, ...(record.values || {}) });
    });
    return result;
  }, [sourceRecords]);

  const overridesBySheet = React.useMemo(() => {
    const map = new Map();
    formulaOverrides.forEach((override) => {
      if (!override || !override.sheet) return;
      if (!map.has(override.sheet)) map.set(override.sheet, new Map());
      map
        .get(override.sheet)
        .set(`${override.table}.${override.field}.${override.year}`, override);
    });
    return map;
  }, [formulaOverrides]);

  const regionalRows = React.useMemo(() => {
    const byName = buildTimberWorkbook({
      sheets: REGIONAL_SHEETS,
      valuesBySheet,
      years: regionalYears,
      overridesBySheet,
    });
    const result = {};
    REGIONAL_SHEETS.forEach((sheet) => {
      result[sheet] = timberRowsFromGrid({ byName, sheet, years: regionalYears, valuesBySheet });
    });
    return result;
  }, [valuesBySheet, regionalYears, overridesBySheet]);

  const nationalRows = React.useMemo(
    () => calculateNational(valuesBySheet.get("Rekap") || new Map(), regionalRows, nationalYears),
    [valuesBySheet, regionalRows, nationalYears]
  );

  const activeMeta = SHEETS.find((sheet) => sheet.name === activeSheet) || SHEETS[0];
  const activeRows =
    activeMeta.kind === "regional"
      ? regionalRows[activeSheet]
      : activeMeta.kind === "recapRegional"
        ? regionalRows[activeMeta.source]
        : nationalRows;
  const activeVisibleRows = activeRows.filter((row) => displayYears.includes(row.year));
  const latest = activeVisibleRows[activeVisibleRows.length - 1];
  const dirtyCount = dirty.size;
  const selectCell = (cell) => setSelectedCell(cell);

  const openAddYear = () => {
    if (!canManage || testMode) return;
    const lastYear = sharedYears.length
      ? Math.max(...sharedYears)
      : DEFAULT_DISPLAY_YEARS[DEFAULT_DISPLAY_YEARS.length - 1];
    setNewYear(String(lastYear + 1));
    setAddYearOpen(true);
  };

  const handleResetToTemplate = async () => {
    if (!canManage || testMode || resettingToTemplate || dirtyCount > 0) return;
    if (
      !window.confirm(
        "Reset semua input sheet regional LK Timber ke data acuan Excel (LK kayu atau timber .xlsx) di folder server/storage/templates? Nilai yang sudah diedit akan dikembalikan seperti semula."
      )
    ) {
      return;
    }
    setResettingToTemplate(true);
    try {
      const response = await api.resetTimberHasilToTemplate();
      setRefreshKey((key) => key + 1);
      toast(response.message || "Data LK Timber berhasil direset ke data acuan Excel.", "success");
    } catch (err) {
      toast(err.message || "Gagal mereset data LK Timber ke data acuan Excel.", "error");
    } finally {
      setResettingToTemplate(false);
    }
  };

  const handleAddYear = async (event) => {
    event.preventDefault();
    if (!canManage || addingYear) return;
    const year = Number(newYear);
    if (!Number.isInteger(year) || year < 1990 || year > 2100) {
      toast("Tahun harus berupa bilangan bulat antara 1990 dan 2100.", "error");
      return;
    }
    if (latestSharedYear !== null && year !== latestSharedYear + 1) {
      toast(
        `Tahun harus berurutan. Tahun terakhir adalah ${latestSharedYear}, jadi tahun berikutnya harus ${latestSharedYear + 1}.`,
        "error"
      );
      return;
    }
    await flushPending();
    if (pendingSaves.current.size) {
      toast("Simpan perubahan yang tertunda terlebih dahulu sebelum menambah tahun.", "error");
      return;
    }
    setAddingYear(true);
    try {
      const response = await api.neracaAddYear(year);
      const years = Array.isArray(response.years)
        ? response.years.map(Number).filter(Number.isInteger).sort((a, b) => a - b)
        : [...sharedYears, year].sort((a, b) => a - b);
      const previousYear = [...years].reverse().find((value) => value < year);
      const existingSheets = new Set(
        recordsRef.current.filter((record) => Number(record.year) === year).map((record) => record.sheet)
      );
      const previousBySheet = new Map(
        recordsRef.current
          .filter((record) => Number(record.year) === previousYear)
          .map((record) => [record.sheet, { ...EMPTY_VALUES, ...(record.values || {}) }])
      );

      let seedError = false;
      try {
        await Promise.all(
          SHEETS.map(({ name }) =>
            existingSheets.has(name)
              ? Promise.resolve()
              : api.saveTimberHasil(name, year, previousBySheet.get(name) || { ...EMPTY_VALUES })
          )
        );
      } catch {
        seedError = true;
      }

      setSharedYears(years);
      setAddYearOpen(false);
      setSelectedCell(null);
      setRefreshKey((key) => key + 1);
      if (seedError) {
        toast(`Tahun ${year} ditambahkan, tetapi sebagian nilai awal gagal disalin.`, "error");
      } else {
        toast(`Tahun ${year} berhasil ditambahkan ke semua sheet dan tersinkron dengan halaman Input.`, "success");
      }
    } catch (err) {
      toast(err.message || "Gagal menambahkan tahun baru.", "error");
    } finally {
      setAddingYear(false);
    }
  };

  const openDeleteYear = () => {
    if (!canManage || testMode || sharedYears.length <= 1) return;
    setYearToDelete(String(Math.max(...sharedYears)));
    setDeleteYearOpen(true);
  };

  const handleDeleteYear = async (event) => {
    event.preventDefault();
    if (!canManage || deletingYear) return;
    const year = Number(yearToDelete);
    if (!Number.isInteger(year) || !sharedYears.includes(year)) {
      toast("Pilih tahun yang valid terlebih dahulu.", "error");
      return;
    }
    if (!window.confirm(`Hapus tahun ${year} dari seluruh sheet? Nilai tahun tersebut akan dihapus permanen.`)) return;
    await flushPending();
    if (pendingSaves.current.size) {
      toast("Simpan perubahan yang tertunda terlebih dahulu sebelum menghapus tahun.", "error");
      return;
    }
    setDeletingYear(true);
    try {
      const response = await api.neracaDeleteYear(year);
      const years = Array.isArray(response.years)
        ? response.years.map(Number).filter(Number.isInteger).sort((a, b) => a - b)
        : sharedYears.filter((value) => value !== year);
      setSharedYears(years);
      setRecords((previous) => previous.filter((record) => Number(record.year) !== year));
      setSelectedCell(null);
      setDeleteYearOpen(false);
      setRefreshKey((key) => key + 1);
      toast(`Tahun ${year} berhasil dihapus dari seluruh sheet dan hasil pengolahan.`, "success");
    } catch (err) {
      toast(
        err.status === 404
          ? "Endpoint hapus tahun belum tersedia. Restart server terlebih dahulu."
          : err.message || "Gagal menghapus tahun.",
        "error"
      );
    } finally {
      setDeletingYear(false);
    }
  };

  const handleCellChange = (sheet, year, field, rawValue) => {
    const value = Number(rawValue);
    if (!Number.isFinite(value)) return;

    const yearValue = Number(year);
    if (testMode) {
      setTestRecords((previous) => {
        const index = previous.findIndex(
          (record) => record.sheet === sheet && Number(record.year) === yearValue
        );
        const current =
          index >= 0
            ? previous[index]
            : { sheet, year: yearValue, values: { ...EMPTY_VALUES }, updatedAt: null };
        const next = {
          ...current,
          values: { ...current.values, [field]: value },
        };
        return index >= 0
          ? [...previous.slice(0, index), next, ...previous.slice(index + 1)]
          : [...previous, next];
      });
      return;
    }

    const key = `${sheet}:${yearValue}`;
    const prev = recordsRef.current;
    const index = prev.findIndex(
      (record) => record.sheet === sheet && Number(record.year) === yearValue
    );
    const current =
      index >= 0
        ? prev[index]
        : { sheet, year: yearValue, values: { ...EMPTY_VALUES }, updatedAt: null };
    const next = {
      ...current,
      values: { ...current.values, [field]: value },
    };
    const nextRecords =
      index >= 0
        ? [...prev.slice(0, index), next, ...prev.slice(index + 1)]
        : [...prev, next];

    setRecords(nextRecords);
    pendingSaves.current.set(key, { key, sheet, year: yearValue, values: next.values });
    setDirty((previous) => new Set(previous).add(key));
    setSaveError("");
    scheduleAutosave();
  };

  const defaultFormulaFor = React.useCallback(
    (table, field, year) => {
      const index = regionalYears.indexOf(Number(year));
      if (index < 0) return "";
      const rowNo = index + 2;
      return defaultTimberFormula(table, field, rowNo, rowNo - 1, index === 0);
    },
    [regionalYears]
  );

  const formulaTextFor = (sheet, table, field, year) => {
    const override =
      overridesBySheet.get(sheet) &&
      overridesBySheet.get(sheet).get(`${table}.${field}.${year}`);
    if (override && override.formula) return `=${override.formula}`;
    const base = defaultFormulaFor(table, field, year);
    return base ? `=${base}` : "";
  };

  const openFormulaEditor = (table, field, year) => {
    if (!canManage || testMode) return;
    const sheet = activeSheet;
    const yearValue = Number(year);
    if (regionalYears.indexOf(yearValue) < 0) return;
    const override =
      overridesBySheet.get(sheet) &&
      overridesBySheet.get(sheet).get(`${table}.${field}.${yearValue}`);
    const defaultFormula = defaultFormulaFor(table, field, yearValue);
    const tableLabel =
      table === "fisik" ? "Tabel 1 (Fisik)" : table === "npv" ? "Tabel 2 (NPV)" : "Tabel 3 (Moneter)";
    const cellRef = timberCellRef(sheet, table, field, yearValue, regionalYears);
    setFormulaDialog({
      sheet,
      table,
      field,
      year: yearValue,
      defaultFormula,
      currentFormula: override ? override.formula : defaultFormula,
      version: override ? Number(override.version) : 0,
      location: `${sheet} · ${tableLabel} · ${yearValue}${cellRef ? ` · ${cellRef}` : ""}`,
    });
    setFormulaHistory([]);
    setFormulaHistoryLoading(true);
    api
      .timberFormulaHistory({ sheet, tabel: table, field, year: yearValue })
      .then((rows) => setFormulaHistory(Array.isArray(rows) ? rows : []))
      .catch(() => setFormulaHistory([]))
      .finally(() => setFormulaHistoryLoading(false));
  };

  const applySavedFormula = (saved) => {
    setFormulaOverrides((previous) => {
      const rest = previous.filter(
        (item) =>
          !(
            item.sheet === saved.sheet &&
            item.table === saved.tabel &&
            item.field === saved.field &&
            Number(item.year) === Number(saved.year)
          )
      );
      if (!String(saved.formula || "").trim()) return rest;
      return [
        ...rest,
        {
          sheet: saved.sheet,
          table: saved.tabel,
          field: saved.field,
          year: Number(saved.year),
          formula: saved.formula,
          version: Number(saved.version) || 1,
          updatedAt: saved.updatedAt || null,
        },
      ];
    });
  };

  const saveFormula = async (formula) => {
    if (!formulaDialog) return;
    const saved = await api.saveTimberFormula({
      sheet: formulaDialog.sheet,
      tabel: formulaDialog.table,
      field: formulaDialog.field,
      tahun: formulaDialog.year,
      formula,
      base_version: formulaDialog.version,
    });
    applySavedFormula(saved);
    setFormulaDialog(null);
    toast("Rumus sel berhasil disimpan.", "success");
  };

  const resetFormula = async () => {
    if (!formulaDialog) return;
    const saved = await api.saveTimberFormula({
      sheet: formulaDialog.sheet,
      tabel: formulaDialog.table,
      field: formulaDialog.field,
      tahun: formulaDialog.year,
      formula: "",
      base_version: formulaDialog.version,
    });
    applySavedFormula(saved);
    setFormulaDialog(null);
    toast("Rumus sel dikembalikan ke bawaan.", "success");
  };

  const previewFormula = (formula) => {
    if (!formulaDialog) return { error: "Sel rumus tidak dikenali." };
    return previewTimberFormula({
      candidate: {
        sheet: formulaDialog.sheet,
        table: formulaDialog.table,
        field: formulaDialog.field,
        year: formulaDialog.year,
        formula,
      },
      sheets: REGIONAL_SHEETS,
      valuesBySheet,
      years: regionalYears,
      overridesBySheet,
    });
  };

  const renderRegional = () => (
    <>
      <Panel
        icon={<IconTable size={17} />}
        title={`Tabel 1. Neraca Fisik ${activeSheet} (000m3)`}
        description="Persediaan Awal 2020 diisi manual; tahun berikutnya mengikuti Persediaan Akhir tahun lalu. Persediaan akhir, perkiraan cadangan, dan laju dihitung otomatis."
      >
        <table className={`spreadsheet-grid timber-grid${showFullNumbers ? " show-full-numbers" : ""}`}>
          <thead>
            <tr>
              <th>Tahun</th>
              {PHYSICAL_INPUT_COLUMNS.map((column) => (
                <th key={column.key}>{column.label}</th>
              ))}
              {PHYSICAL_FORMULA_COLUMNS.map((column) => (
                <th key={column.key}>{column.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {activeVisibleRows.map((row) => (
              <tr key={`fisik-${row.year}`}>
                <th scope="row">{row.year}</th>
                {PHYSICAL_INPUT_COLUMNS.map((column) => (
                  column.key === "persediaanAwal" && row.year > OPENING_STOCK_ENTRY_YEAR ? (
                    <FormulaCell
                      key={column.key}
                      value={row.fisik.persediaanAwal}
                      formula={formulaTextFor(activeSheet, "fisik", "persediaanAwal", row.year)}
                      title={`Mengikuti Persediaan Akhir ${row.year - 1}`}
                      cellId={`fisik:${row.year}:${column.key}`}
                      cellLabel={`${activeSheet} | Tabel 1 | ${row.year} | ${column.label}`}
                      selectedCellId={selectedCell?.id}
                      onSelectCell={selectCell}
                      showFullNumbers={showFullNumbers}
                      onEditFormula={
                        canManage && !testMode
                          ? () => openFormulaEditor("fisik", "persediaanAwal", row.year)
                          : undefined
                      }
                    />
                  ) : (
                    <InputCell
                      key={column.key}
                      value={row.values[column.key]}
                      editable={canEdit}
                      cellId={`fisik:${row.year}:${column.key}`}
                      cellLabel={`${activeSheet} | Tabel 1 | ${row.year} | ${column.label}`}
                      selectedCellId={selectedCell?.id}
                      onSelectCell={selectCell}
                      showFullNumbers={showFullNumbers}
                      onChange={(value) => handleCellChange(activeSheet, row.year, column.key, value)}
                    />
                  )
                ))}
                {PHYSICAL_FORMULA_COLUMNS.map((column) => (
                  <FormulaCell
                    key={column.key}
                    value={row.fisik[column.key]}
                    formula={formulaTextFor(activeSheet, "fisik", column.key, row.year)}
                    cellId={`fisik:${row.year}:${column.key}`}
                    cellLabel={`${activeSheet} | Tabel 1 | ${row.year} | ${column.label}`}
                    selectedCellId={selectedCell?.id}
                    onSelectCell={selectCell}
                    showFullNumbers={showFullNumbers}
                    onEditFormula={
                      canManage && !testMode
                        ? () => openFormulaEditor("fisik", column.key, row.year)
                        : undefined
                    }
                  />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>

      <Panel
        icon={<IconCoins size={17} />}
        title={`Tabel 2. Penghitungan NPV ${activeSheet}`}
        description="Discount rate dan GOS per unit diisi manual; resource rent, discount factor, dan NPV memakai rumus."
      >
        <table className={`spreadsheet-grid timber-grid${showFullNumbers ? " show-full-numbers" : ""}`}>
          <thead>
            <tr>
              <th>Tahun</th>
              <th>{activeMeta.rateLabel}</th>
              {NPV_INPUT_COLUMNS.slice(1).map((column) => (
                <th key={column.key}>{column.label}</th>
              ))}
              {NPV_FORMULA_COLUMNS.map((column) => (
                <th key={column.key}>{column.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {activeVisibleRows.map((row) => (
              <tr key={`npv-${row.year}`}>
                <th scope="row">{row.year}</th>
                {NPV_INPUT_COLUMNS.map((column) => (
                  <InputCell
                    key={column.key}
                    value={row.values[column.key]}
                    editable={canEdit}
                    decimals={column.decimals}
                    cellId={`npv:${row.year}:${column.key}`}
                    cellLabel={`${activeSheet} | Tabel 2 | ${row.year} | ${column.key === "bondRate" ? activeMeta.rateLabel : column.label}`}
                    selectedCellId={selectedCell?.id}
                    onSelectCell={selectCell}
                    showFullNumbers={showFullNumbers}
                    onChange={(value) => handleCellChange(activeSheet, row.year, column.key, value)}
                  />
                ))}
                {NPV_FORMULA_COLUMNS.map((column) => (
                  <FormulaCell
                    key={column.key}
                    value={row.npv[column.key]}
                    decimals={column.key === "faktorDiskon" && activeSheet !== "Jati Jawa" ? 2 : column.decimals}
                    formula={formulaTextFor(activeSheet, "npv", column.key, row.year)}
                    cellId={`npv:${row.year}:${column.key}`}
                    cellLabel={`${activeSheet} | Tabel 2 | ${row.year} | ${column.label}`}
                    selectedCellId={selectedCell?.id}
                    onSelectCell={selectCell}
                    showFullNumbers={showFullNumbers}
                    onEditFormula={
                      canManage && !testMode
                        ? () => openFormulaEditor("npv", column.key, row.year)
                        : undefined
                    }
                  />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>

      <Panel
        icon={<IconCoins size={17} />}
        title={`Tabel 3. Neraca Moneter ${activeSheet} (miliar Rp)`}
        description="Nilai moneter diturunkan dari neraca fisik dan NPV per stok akhir sesuai relasi workbook."
      >
        <table className={`spreadsheet-grid timber-grid${showFullNumbers ? " show-full-numbers" : ""}`}>
          <thead>
            <tr>
              <th>Tahun</th>
              {MONETARY_FORMULA_COLUMNS.map((column) => (
                <th key={column.key}>{column.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {activeVisibleRows.map((row) => (
              <tr key={`moneter-${row.year}`}>
                <th scope="row">{row.year}</th>
                {MONETARY_FORMULA_COLUMNS.map((column) => (
                  <FormulaCell
                    key={column.key}
                    value={row.moneter[column.key]}
                    formula={formulaTextFor(activeSheet, "moneter", column.key, row.year)}
                    cellId={`moneter:${row.year}:${column.key}`}
                    cellLabel={`${activeSheet} | Tabel 3 | ${row.year} | ${column.label}`}
                    selectedCellId={selectedCell?.id}
                    onSelectCell={selectCell}
                    showFullNumbers={showFullNumbers}
                    onEditFormula={
                      canManage && !testMode
                        ? () => openFormulaEditor("moneter", column.key, row.year)
                        : undefined
                    }
                  />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
    </>
  );

  const renderRecapTable = (rows, years, historical) => {
    const physicalEditable = (row, year, get) => {
      const definition = RECAP_PHYSICAL_ROWS.find((item) => item.get === get);
      const field = definition ? definition.label : "";
      const key =
        field.includes("Persediaan awal")
          ? "persediaanAwal"
          : field.includes("Pertumbuhan")
            ? "pertumbuhan"
            : field.includes("Penanaman")
              ? "penanaman"
              : field.includes("Kerusakan")
                ? "konversiKerusakan"
                : field.includes("Penebangan")
                  ? "penebangan"
                  : null;
      const record = valuesBySheet.get("Rekap")?.get(year);
      return key && record ? record[key] : 0;
    };
    return (
      <>
        <Panel
          icon={<IconTable size={17} />}
          title={`I. Neraca Fisik ${activeSheet} (000 M3)`}
          description="Rekap per tahun. Baris turunan memakai rumus; sel putih pada tahun historis bisa diisi manual."
        >
          <table className={`spreadsheet-grid recap-grid${showFullNumbers ? " show-full-numbers" : ""}`}>
            <thead>
              <tr>
                <th>Perincian</th>
                {years.map((year) => (
                  <th key={year}>{year}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {RECAP_PHYSICAL_ROWS.map((definition) => (
                <tr key={`fisik-${definition.label}`}>
                  <th scope="row">{definition.label}</th>
                  {rows.map((row, index) => {
                    const editable = historical && row.historical &&
                      ["1. Persediaan awal", "Pertumbuhan", "Penanaman", "Kerusakan", "Penebangan"].includes(definition.label);
                    return editable ? (
                      <InputCell
                        key={row.year}
                        value={physicalEditable(row, row.year, definition.get)}
                        editable={canEdit}
                        cellId={`rekap-fisik:${row.year}:${definition.label}`}
                        cellLabel={`${activeSheet} | Tabel I | ${row.year} | ${definition.label}`}
                        selectedCellId={selectedCell?.id}
                        onSelectCell={selectCell}
                        showFullNumbers={showFullNumbers}
                        onChange={(value) => handleCellChange("Rekap", row.year, {
                          "1. Persediaan awal": "persediaanAwal",
                          Pertumbuhan: "pertumbuhan",
                          Penanaman: "penanaman",
                          Kerusakan: "konversiKerusakan",
                          Penebangan: "penebangan",
                        }[definition.label], value)}
                      />
                    ) : (
                      <FormulaCell
                        key={row.year}
                        value={definition.get(row)}
                        cellId={`rekap-fisik:${row.year}:${definition.label}`}
                        cellLabel={`${activeSheet} | Tabel I | ${row.year} | ${definition.label}`}
                        selectedCellId={selectedCell?.id}
                        onSelectCell={selectCell}
                        showFullNumbers={showFullNumbers}
                      />
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>

        <Panel
          icon={<IconCoins size={17} />}
          title={`III. Neraca Moneter ${activeSheet} (miliar Rp)`}
          description="Rekap moneter per tahun. Tahun 2008 ke atas diturunkan dari sheet regional."
        >
          <table className={`spreadsheet-grid recap-grid${showFullNumbers ? " show-full-numbers" : ""}`}>
            <thead>
              <tr>
                <th>Perincian</th>
                {years.map((year) => (
                  <th key={year}>{year}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {RECAP_MONETARY_ROWS.map((definition) => (
                <tr key={`moneter-${definition.label}`}>
                  <th scope="row">{definition.label}</th>
                  {rows.map((row) => {
                    const editable = historical && row.historical;
                    const key = {
                      "1. Persediaan awal": "moneterAwal",
                      Pertumbuhan: "moneterPertumbuhan",
                      Penanaman: "moneterPenanaman",
                      Kerusakan: "moneterKerusakan",
                      Penebangan: "moneterPenebangan",
                      "4. Revaluasi": "moneterRevaluasi",
                    }[definition.label];
                    const record = valuesBySheet.get("Rekap")?.get(row.year);
                    return editable && key ? (
                      <InputCell
                        key={row.year}
                        value={record ? record[key] : 0}
                        editable={canEdit}
                        cellId={`rekap-moneter:${row.year}:${definition.label}`}
                        cellLabel={`${activeSheet} | Tabel III | ${row.year} | ${definition.label}`}
                        selectedCellId={selectedCell?.id}
                        onSelectCell={selectCell}
                        showFullNumbers={showFullNumbers}
                        onChange={(value) => handleCellChange("Rekap", row.year, key, value)}
                      />
                    ) : (
                      <FormulaCell
                        key={row.year}
                        value={definition.get(row)}
                        cellId={`rekap-moneter:${row.year}:${definition.label}`}
                        cellLabel={`${activeSheet} | Tabel III | ${row.year} | ${definition.label}`}
                        selectedCellId={selectedCell?.id}
                        onSelectCell={selectCell}
                        showFullNumbers={showFullNumbers}
                      />
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      </>
    );
  };

  const renderRecapRegional = () =>
    renderRecapTable(
      activeRows
        .filter((row) => displayYears.includes(row.year))
        .map((row) => ({ ...row, historical: false })),
      displayYears,
      false
    );

  const renderRecapNational = () =>
    renderRecapTable(
      nationalRows.filter((row) => displayYears.includes(row.year)),
      displayYears,
      true
    );

  return (
    <div className="ipn-root hpn-root" data-theme={theme}>
      <header className="app-header">
        <div className="header-container">
          <div className="brand-wrapper">
            <div className="brand-icon">
              <Logo size={40} />
            </div>
            <div className="brand-info">
              <h1>
                SISNERLING{" "}
                <span className="brand-tag">
                  <TimberLogo size={18} />
                  LK Timber
                </span>
              </h1>
              <p>1. LK Kayu atau Timber (1).xlsx — layout, input manual, dan rumus otomatis</p>
            </div>
          </div>
          <div className="hpn-header-actions">
            <button
              type="button"
              className="btn btn-secondary btn-icon"
              onClick={toggleTheme}
              title={theme === "dark" ? "Ganti ke mode terang" : "Ganti ke mode gelap"}
            >
              <IconCoins size={15} />
            </button>
            <span
              className={`hpn-save-status${testMode ? " testing" : saveError ? " error" : saving ? " saving" : dirtyCount ? " pending" : ""}`}
              title={testMode
                ? "Perubahan mode uji hanya berlaku sementara di browser ini dan tidak disimpan ke database."
                : lastSavedAt
                  ? `Tersimpan terakhir: ${lastSavedAt}`
                  : "Perubahan disimpan otomatis ke MySQL"}
            >
              {testMode
                ? "Mode uji — tidak disimpan"
                : saveError
                  ? "Gagal menyimpan ke database"
                  : saving
                    ? "Menyimpan ke database..."
                    : dirtyCount
                      ? "Menunggu simpan otomatis"
                      : "Tersimpan di database"}
            </span>
            {canManage && !testMode && (
              <button
                type="button"
                className="btn btn-danger"
                onClick={handleResetToTemplate}
                disabled={loading || saving || resettingToTemplate || dirtyCount > 0}
                title="Menimpa input sheet regional dengan data workbook LK Timber bawaan."
              >
                <IconRotate size={14} /> {resettingToTemplate ? "Mereset..." : "Reset dari Excel"}
              </button>
            )}
            {canManage && !testMode && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={openAddYear}
                disabled={loading || saving || addingYear}
                title="Tambah tahun baru ke seluruh sheet dan sinkron dengan halaman Input"
              >
                <IconPlus size={14} /> {addingYear ? "Menambah..." : "Tambah Tahun"}
              </button>
            )}
            {canManage && !testMode && (
              <button
                type="button"
                className="btn btn-danger"
                onClick={openDeleteYear}
                disabled={loading || saving || addingYear || deletingYear || sharedYears.length <= 1}
                title="Hapus tahun dari seluruh sheet dan sinkron dengan halaman Input"
              >
                <IconTrash size={14} /> {deletingYear ? "Menghapus..." : "Hapus Tahun"}
              </button>
            )}
            {canEdit && (
              <button
                type="button"
                className={`btn ${testMode ? "btn-primary" : "btn-secondary"}`}
                title="Mode uji memakai data sementara dan tidak mengubah database."
                onClick={() => {
                  if (testMode) {
                    setTestMode(false);
                    setTestRecords([]);
                    setSelectedCell(null);
                    setRefreshKey((key) => key + 1);
                  } else {
                    setTestRecords([]);
                    setSelectedCell(null);
                    setTestMode(true);
                  }
                }}
                disabled={loading || saving || (!testMode && dirtyCount > 0)}
              >
                {testMode ? "Keluar Mode Uji" : "Mode Uji Kosong"}
              </button>
            )}
            {!testMode && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  if (dirtyCount) {
                    flushPending().finally(() => setRefreshKey((key) => key + 1));
                  } else {
                    setRefreshKey((key) => key + 1);
                  }
                }}
                disabled={loading || saving}
              >
                <IconRotate size={14} />
                {loading ? "Memuat..." : "Muat Ulang"}
              </button>
            )}
            {canEdit && !testMode && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={flushPending}
                disabled={saving || !dirtyCount}
              >
                <IconCheck size={14} />
                {saving ? "Menyimpan..." : `Simpan Perubahan${dirtyCount ? ` (${dirtyCount})` : ""}`}
              </button>
            )}
          </div>
        </div>
      </header>

      {testMode && (
        <div className="hpn-test-mode-banner" role="status">
          <IconAlert size={16} />
          <span>
            <b>Mode uji aktif.</b> Data dimulai kosong, rumus tetap berjalan, dan perubahan hanya sementara di browser ini.
            Keluar dari mode uji atau muat ulang halaman untuk membuang data uji dan kembali ke data database.
          </span>
        </div>
      )}

      {!canEdit && (
        <div className="hpn-info-banner">
          <IconAlert size={16} />
          <span>Akun ini hanya dapat melihat data hasil pengolahan Timber.</span>
        </div>
      )}

      {error && (
        <div className="hpn-error" role="alert">
          <b>Data belum berhasil dimuat.</b>
          <span>{error}</span>
        </div>
      )}

      {saveError && (
        <div className="hpn-error" role="alert">
          <b>Data belum tersimpan.</b>
          <span>{saveError}</span>
        </div>
      )}

      <div className="hpn-sheet-tabs" role="tablist" aria-label="Sheet Timber">
        {SHEETS.map((sheet) => (
          <button
            key={sheet.name}
            type="button"
            role="tab"
            aria-selected={sheet.name === activeSheet}
            className={`hpn-sheet-tab${sheet.name === activeSheet ? " active" : ""}`}
            onClick={() => {
              setActiveSheet(sheet.name);
              setSelectedCell(null);
            }}
          >
            {sheet.name}
          </button>
        ))}
      </div>

      <div className="ipn-dataset-bar hpn-toolbar">
        <span className="hpn-toolbar-note">
          Sumber: <b>1. LK Kayu atau Timber (1).xlsx</b> — sheet {activeMeta.name} ({activeMeta.region}) — fokus {displayYears[0]}—{maxDisplayYear}
        </span>
        <span className="hpn-legend">
          <i className="legend-input" /> input manual
          <i className="legend-formula" /> rumus otomatis (fx)
        </span>
        <button
          type="button"
          className={`btn ${showFullNumbers ? "btn-primary" : "btn-secondary"}`}
          aria-pressed={showFullNumbers}
          title="Tampilkan angka lengkap atau kembali ke format ringkas pada semua tabel."
          onClick={() => setShowFullNumbers((current) => !current)}
        >
          {showFullNumbers ? "Tampilkan Angka Ringkas" : "Tampilkan Semua Angka"}
        </button>
      </div>

      <div className="hpn-formula-bar" aria-label="Formula bar Timber">
        <span className="hpn-formula-cell-name">
          {selectedCell ? selectedCell.label : "Sel aktif"}
        </span>
        <span className={`hpn-formula-icon${selectedCell?.isFormula ? " formula" : ""}`} aria-hidden="true">
          fx
        </span>
        <div className="hpn-formula-value" aria-live="polite">
          {selectedCell ? (
            <div className="hpn-formula-detail">
              {selectedCell.formula ? (
                <span className="hpn-formula-expr"><small>Rumus</small><code>{selectedCell.formula}</code></span>
              ) : (
                <span className="hpn-formula-expr"><small>Tipe</small><code>{selectedCell.isFormula ? "Dihitung otomatis (fx)" : "Input manual"}</code></span>
              )}
              <span className="hpn-formula-result"><small>Nilai</small><code>{String(selectedCell.value)}</code></span>
            </div>
          ) : (
            <span>Pilih sel pada tabel untuk melihat angka lengkap dan rumus</span>
          )}
        </div>
      </div>

      <section className="hpn-summary" aria-label="Ringkasan hasil Timber">
        <article className="hpn-summary-card">
          <span>Tahun ditampilkan</span>
          <strong>{loading ? "—" : activeVisibleRows.length}</strong>
        </article>
        <article className="hpn-summary-card">
          <span>Persediaan Akhir Fisik terakhir (000 m3)</span>
          <strong>{loading || !latest ? "—" : formatNumber(latest.fisik.persediaanAkhir)}</strong>
        </article>
        <article className="hpn-summary-card">
          <span>Stok Akhir Moneter terakhir (miliar Rp)</span>
          <strong>{loading || !latest ? "—" : formatNumber(latest.moneter.stokAkhir)}</strong>
        </article>
      </section>

      {loading ? (
        <div className="hpn-panel hpn-empty">Memuatdata Timber...</div>
      ) : activeMeta.kind === "regional" ? (
        renderRegional()
      ) : activeMeta.kind === "recapRegional" ? (
        renderRecapRegional()
      ) : (
        renderRecapNational()
      )}

      {formulaDialog && (
        <FormulaEditorDialog
          location={formulaDialog.location}
          currentFormula={formulaDialog.currentFormula}
          defaultFormula={formulaDialog.defaultFormula}
          history={formulaHistory}
          historyLoading={formulaHistoryLoading}
          onPreview={previewFormula}
          onSave={saveFormula}
          onReset={resetFormula}
          onClose={() => setFormulaDialog(null)}
          note="Klik dua kali sel formula untuk membuka dialog ini. Rumus kosongkan untuk kembali ke bawaan. Perubahan dihitung di browser dan tersimpan di database."
        />
      )}

      {addYearOpen && (
        <Modal
          title="Tambah Tahun Baru"
          onClose={() => setAddYearOpen(false)}
          footer={
            <>
              <button type="button" className="btn btn-secondary" onClick={() => setAddYearOpen(false)}>
                Batal
              </button>
              <button type="submit" form="hpn-add-year" className="btn btn-primary" disabled={addingYear}>
                <IconPlus size={13} /> {addingYear ? "Menambah..." : "Tambahkan"}
              </button>
            </>
          }
        >
          <form id="hpn-add-year" className="ipn-form" onSubmit={handleAddYear}>
            <label htmlFor="hpn-new-year">Tahun Baru (harus berurutan)</label>
            <input
              id="hpn-new-year"
              type="number"
              className="ipn-input"
              min={nextSharedYear === null ? 1990 : nextSharedYear}
              max={nextSharedYear === null ? 2100 : nextSharedYear}
              value={newYear}
              onChange={(event) => setNewYear(event.target.value)}
              required
            />
            <small>
              Tahun baru dibuat di seluruh sheet LK Timber, diisi dari tahun sebelumnya, dan otomatis tersinkron dengan
              halaman Input &amp; Pengolahan Neraca.
              {nextSharedYear !== null && ` Tahun berikutnya harus ${nextSharedYear}.`}
            </small>
          </form>
        </Modal>
      )}

      {deleteYearOpen && (
        <Modal
          title="Hapus Tahun"
          onClose={() => setDeleteYearOpen(false)}
          footer={
            <>
              <button type="button" className="btn btn-secondary" onClick={() => setDeleteYearOpen(false)}>
                Batal
              </button>
              <button type="submit" form="hpn-delete-year" className="btn btn-danger" disabled={deletingYear}>
                <IconTrash size={13} /> {deletingYear ? "Menghapus..." : "Hapus"}
              </button>
            </>
          }
        >
          <form id="hpn-delete-year" className="ipn-form" onSubmit={handleDeleteYear}>
            <label htmlFor="hpn-year-to-delete">Tahun yang dihapus</label>
            <select
              id="hpn-year-to-delete"
              className="ipn-input"
              value={yearToDelete}
              onChange={(event) => setYearToDelete(event.target.value)}
              required
            >
              {sharedYears.map((year) => (
                <option key={year} value={year}>
                  {year}
                </option>
              ))}
            </select>
            <small>
              Tahun dan seluruh nilainya akan dihapus dari semua sheet LK Timber, hasil pengolahan, dan halaman Input &amp;
              Pengolahan Neraca. Tindakan ini tidak dapat dibatalkan.
            </small>
          </form>
        </Modal>
      )}
    </div>
  );
}
