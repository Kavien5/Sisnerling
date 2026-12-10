import React from "react";
import Modal from "./Modal.jsx";
import "./FormulaEditorDialog.css";

// Dialog "Ubah Rumus" untuk sel formula spreadsheet.
// Dipakai halaman LK Timber (dan dapat dipakai halaman lain yang memakai mesin
// rumus spreadsheet). Pratinjau dihitung pemanggil agar selalu memakai state
// data terbaru halaman tersebut.
export default function FormulaEditorDialog({
  location,
  currentFormula = "",
  defaultFormula = "",
  history = [],
  historyLoading = false,
  onPreview,
  onSave,
  onReset,
  onClose,
  note,
}) {
  const [draft, setDraft] = React.useState(String(currentFormula || ""));
  const [busy, setBusy] = React.useState("");
  const [preview, setPreview] = React.useState(null);
  const [error, setError] = React.useState("");

  const trimmed = draft.trim().replace(/^=/, "").trim();
  const unchanged = trimmed === String(currentFormula || "").trim();
  const hasDefault = Boolean(defaultFormula);
  const isCustom = String(currentFormula || "").trim() !== String(defaultFormula || "").trim();

  const formatNumber = (value) =>
    typeof value === "number" && Number.isFinite(value)
      ? new Intl.NumberFormat("id-ID", { maximumFractionDigits: 6 }).format(value)
      : String(value ?? "—");

  const runPreview = async () => {
    if (!trimmed || !onPreview) return;
    setBusy("preview");
    setPreview(null);
    setError("");
    try {
      const result = await onPreview(trimmed);
      if (result && result.error) {
        setError(result.error);
      } else {
        setPreview(result ? result.value : null);
      }
    } catch (cause) {
      setError(cause.message || "Pratinjau gagal dijalankan.");
    } finally {
      setBusy("");
    }
  };

  const runSave = async () => {
    if (!trimmed || unchanged || !onSave) return;
    setBusy("save");
    setError("");
    try {
      await onSave(trimmed);
    } catch (cause) {
      setError(cause.message || "Rumus gagal disimpan.");
    } finally {
      setBusy("");
    }
  };

  const runReset = async () => {
    if (!onReset) return;
    setBusy("reset");
    setError("");
    try {
      await onReset();
    } catch (cause) {
      setError(cause.message || "Rumus bawaan gagal dikembalikan.");
    } finally {
      setBusy("");
    }
  };

  const disabled = busy === "save" || busy === "reset";

  return (
    <Modal
      title="Ubah Rumus"
      onClose={onClose}
      width={640}
      footer={
        <>
          <button type="button" className="fx-btn" onClick={onClose} disabled={disabled}>
            Batal
          </button>
          <button
            type="button"
            className="fx-btn fx-btn-primary"
            onClick={runSave}
            disabled={disabled || !trimmed || unchanged}
          >
            {busy === "save" ? "Menyimpan…" : "Simpan"}
          </button>
        </>
      }
    >
      <div className="fx-loc">{location}</div>

      <label className="fx-label">Rumus saat ini</label>
      <div className="fx-current">{currentFormula ? `=${currentFormula}` : "—"}</div>

      <label className="fx-label" htmlFor="fx-formula-draft">
        Rumus baru
      </label>
      <textarea
        id="fx-formula-draft"
        className="fx-input"
        rows={3}
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
          setPreview(null);
          setError("");
        }}
        spellCheck={false}
      />

      <div className="fx-actions">
        <button
          type="button"
          className="fx-btn"
          onClick={runPreview}
          disabled={busy === "preview" || disabled || !trimmed}
        >
          {busy === "preview" ? "Memeriksa…" : "Pratinjau"}
        </button>
        {preview !== null && <span className="fx-preview">Hasil: {formatNumber(preview)}</span>}
        {hasDefault && isCustom && onReset && (
          <button type="button" className="fx-btn fx-btn-reset" onClick={runReset} disabled={disabled}>
            {busy === "reset" ? "Mengembalikan…" : "Kembalikan rumus bawaan"}
          </button>
        )}
      </div>

      {note && <p className="fx-note">{note}</p>}
      {error && (
        <div className="fx-error" role="alert">
          {error}
        </div>
      )}

      <div className="fx-history">
        <label className="fx-label">Riwayat rumus sebelumnya</label>
        {historyLoading && <p className="fx-history-empty">Memuat riwayat…</p>}
        {!historyLoading && !history.length && (
          <p className="fx-history-empty">Belum ada perubahan rumus pada sel ini.</p>
        )}
        {!historyLoading &&
          history.map((entry) => (
            <div className="fx-history-item" key={entry.id}>
              <span title={entry.oldFormula || ""}>{entry.oldFormula ? `=${entry.oldFormula}` : "—"}</span>
              <small>
                {entry.changedByName ? `${entry.changedByName} · ` : ""}
                {entry.changedAt ? new Date(entry.changedAt).toLocaleString("id-ID") : ""}
              </small>
              <button
                type="button"
                className="fx-btn fx-btn-small"
                disabled={disabled}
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
