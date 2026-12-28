// Export and permanent deletion. Settings shows it, and so does the page for
// accounts that have no access to the app.
import { useEffect, useState } from "react";
import { post } from "./api";
import { buildExport, type ExportProgress, type ExportResult } from "./export";

export default function AccountData(props: { canDelete: boolean }) {
  return (
    <>
      <ExportSection />
      {props.canDelete && <DeleteSection />}
    </>
  );
}

function save(url: string, filename: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
}

const megabytes = (bytes: number) =>
  bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : `${(bytes / 1e6).toFixed(1)} MB`;

function ExportSection() {
  const [recordings, setRecordings] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [result, setResult] = useState<(ExportResult & { url: string }) | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (result) return () => URL.revokeObjectURL(result.url);
  }, [result]);

  async function run() {
    setBusy(true);
    setErr(null);
    setResult(null);
    setProgress(null);
    try {
      const r = await buildExport({ recordings, onProgress: setProgress });
      const url = URL.createObjectURL(r.blob);
      setResult({ ...r, url });
      save(url, r.filename);
    } catch (e) {
      setErr(`The export failed: ${String((e as Error).message ?? e)}. Please try again.`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="account-data">
      <h2>Export your data</h2>
      <p className="hint-left">
        Get a ZIP file with your todos, projects, journal, chats and support messages.
      </p>
      <label className="setting-row toggle-row">
        <input
          type="checkbox"
          checked={recordings}
          disabled={busy}
          onChange={(e) => setRecordings(e.target.checked)}
        />
        <span>Include my voice recordings (a larger file)</span>
      </label>
      <button className="push-btn" disabled={busy} onClick={() => void run()}>
        {busy ? "Preparing…" : "Export as ZIP"}
      </button>
      <div aria-live="polite">
        {busy && progress && progress.total > 0 && (
          <p className="hint-left">
            {progress.done} of {progress.total} recordings. Keep this page open.
          </p>
        )}
        {result && (
          <p className="hint-left">
            Your export is ready.{" "}
            <a href={result.url} download={result.filename}>
              Save {result.filename}
            </a>{" "}
            ({megabytes(result.blob.size)})
            {result.missing > 0 &&
              `. Recordings no longer in storage: ${result.missing}. The ZIP lists them.`}
          </p>
        )}
        {err && <p className="error">{err}</p>}
      </div>
    </section>
  );
}

const CONFIRM_WORD = "DELETE";

function DeleteSection() {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function destroy() {
    setBusy(true);
    setErr(null);
    try {
      await post("/account/delete-now", { confirm: CONFIRM_WORD });
      window.location.href = "/?deleted";
    } catch (e) {
      setErr(String((e as Error).message ?? e));
      setBusy(false);
    }
  }

  return (
    <section className="danger-zone account-data">
      <h2>Delete everything</h2>
      <p className="hint-left">
        Permanently delete your account and all your data, including your voice recordings. This
        happens at once, and nobody can undo it. Export your data first if you want a copy.
      </p>
      {!open ? (
        <button className="danger-btn" onClick={() => setOpen(true)}>
          Delete everything…
        </button>
      ) : (
        <form
          className="delete-confirm"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed === CONFIRM_WORD && !busy) void destroy();
          }}
        >
          <label htmlFor="delete-confirm">
            Type <strong>{CONFIRM_WORD}</strong> to confirm.
          </label>
          <input
            id="delete-confirm"
            autoFocus
            autoComplete="off"
            autoCapitalize="characters"
            value={typed}
            disabled={busy}
            onChange={(e) => setTyped(e.target.value)}
          />
          <div className="delete-actions">
            <button type="submit" className="danger-btn" disabled={typed !== CONFIRM_WORD || busy}>
              {busy ? "Deleting…" : "Permanently delete everything"}
            </button>
            <button
              type="button"
              className="push-btn"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                setTyped("");
                setErr(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {err && <p className="error">{err}</p>}
    </section>
  );
}
