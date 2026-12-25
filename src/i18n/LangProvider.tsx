"use client";
import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { format, MESSAGES, type Lang, type MessageKey } from "./messages";

type Ctx = {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: (key: MessageKey | string, vars?: Record<string, string | number>) => string;
  // Picks the current language from a { en, ja } pair (lesson text).
  pick: (text: { en: string; ja?: string } | string) => string;
};

const LangContext = createContext<Ctx | null>(null);

export function LangProvider({ initial, children }: { initial: Lang; children: React.ReactNode }) {
  const [lang, setLangState] = useState<Lang>(initial);
  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    document.cookie = `lang=${l}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`;
    document.documentElement.lang = l;
  }, []);
  const value = useMemo<Ctx>(() => {
    const dict = MESSAGES[lang] as Record<string, string>;
    const fallback = MESSAGES.en as Record<string, string>;
    return {
      lang,
      setLang,
      t: (key, vars) => format(dict[key] ?? fallback[key] ?? key, vars),
      pick: (text) => (typeof text === "string" ? text : (lang === "ja" && text.ja) || text.en),
    };
  }, [lang, setLang]);
  return <LangContext.Provider value={value}>{children}</LangContext.Provider>;
}

export function useLang() {
  const c = useContext(LangContext);
  if (!c) throw new Error("useLang outside LangProvider");
  return c;
}
