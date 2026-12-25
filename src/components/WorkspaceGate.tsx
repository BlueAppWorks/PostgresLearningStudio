"use client";
import { useState } from "react";
import { useLang } from "@/i18n/LangProvider";
import { useStudio } from "./StudioContext";

// Shows the "create your workspace" card until the learner has one.
export function WorkspaceGate({ children }: { children: React.ReactNode }) {
  const { t } = useLang();
  const { status, createWorkspace } = useStudio();
  const [sample, setSample] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!status) return <div className="center muted">…</div>;
  if (!status.ok)
    return (
      <div className="center">
        <div className="card narrow">
          <h2>{t("ws.dbError")}</h2>
          <pre className="err">{status.error}</pre>
        </div>
      </div>
    );
  if (status.workspace) return <>{children}</>;

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      await createWorkspace(sample);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="center">
      <div className="card narrow">
        <h2>{t("ws.none.title")}</h2>
        <p className="muted">{t("ws.none.body")}</p>
        <label className="check">
          <input type="checkbox" checked={sample} onChange={(e) => setSample(e.target.checked)} /> {t("ws.none.sample")}
        </label>
        <button className="primary" disabled={busy} onClick={create}>
          {busy ? t("ws.creating") : t("ws.create")}
        </button>
        {error && <pre className="err">{error}</pre>}
      </div>
    </div>
  );
}
