"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useLang } from "@/i18n/LangProvider";
import { useStudio } from "./StudioContext";

const NAV = [
  { href: "/editor", key: "nav.editor", ready: true },
  { href: "/learn", key: "nav.learn", ready: true },
  { href: "/bench", key: "nav.bench", ready: true },
  { href: "/lab", key: "nav.lab", ready: true },
];

export function Header() {
  const { t, lang, setLang } = useLang();
  const { status, deleteWorkspace } = useStudio();
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  const onDelete = async () => {
    setOpen(false);
    if (!window.confirm(t("ws.deleteConfirm"))) return;
    await deleteWorkspace();
    window.alert(t("ws.deleted"));
  };

  return (
    <header className="top">
      <Link href="/editor" className="logo">
        <i />
        {t("app.title")}
      </Link>
      <nav className="nav">
        {NAV.map((n) =>
          n.ready ? (
            <Link key={n.href} href={n.href} className={path.startsWith(n.href) ? "on" : ""}>
              {t(n.key)}
            </Link>
          ) : (
            <span key={n.href} className="off" title={t("common.soon")}>
              {t(n.key)}
            </span>
          ),
        )}
      </nav>
      <div className="sp" />
      <span className="chip sandbox" title={t("badge.sandboxHint")}>
        {t("badge.sandbox")}
      </span>
      {status?.database && <span className="chip mono">{status.database.version.split(" ")[0]} · {status.database.name}</span>}
      <button className="chip btn-chip" onClick={() => setLang(lang === "ja" ? "en" : "ja")}>
        {t("lang.toggle")}
      </button>
      {status?.workspace && (
        <div className="menu" ref={menuRef}>
          <button className="chip btn-chip" onClick={() => setOpen((o) => !o)}>
            {t("ws.menu")} <span className="mono">{status.workspace.schema}</span> ▾
          </button>
          {open && (
            <div className="menu-pop">
              <button className="danger" onClick={onDelete}>
                {t("ws.delete")}
              </button>
            </div>
          )}
        </div>
      )}
    </header>
  );
}
