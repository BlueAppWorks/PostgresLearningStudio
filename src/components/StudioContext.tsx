"use client";
import { createContext, useCallback, useContext, useEffect, useState } from "react";

export type Status = {
  ok: boolean;
  database: { name: string; version: string } | null;
  error?: string;
  viewer: { name: string | null; source: "header" | "cookie" } | null;
  workspace: { schema: string; createdAt: string } | null;
};

type Ctx = {
  status: Status | null;
  refresh: () => Promise<void>;
  createWorkspace: (sample: boolean) => Promise<void>;
  deleteWorkspace: () => Promise<void>;
  // Incremented when the workspace is created or deleted, so pages reset their state.
  generation: number;
};

const StudioContext = createContext<Ctx | null>(null);

export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: init?.json !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  return data as T;
}

export function StudioProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [generation, setGeneration] = useState(0);
  const refresh = useCallback(async () => {
    setStatus(await api<Status>("/api/status"));
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const createWorkspace = useCallback(
    async (sample: boolean) => {
      const r = await api<{ ok: boolean; error?: string }>("/api/workspace", { method: "POST", json: { sample } });
      if (!r.ok) throw new Error(r.error);
      await refresh();
      setGeneration((g) => g + 1);
    },
    [refresh],
  );
  const deleteWorkspace = useCallback(async () => {
    const r = await api<{ ok: boolean; error?: string }>("/api/workspace", { method: "DELETE" });
    if (!r.ok && r.error) throw new Error(r.error);
    await refresh();
    setGeneration((g) => g + 1);
  }, [refresh]);
  return <StudioContext.Provider value={{ status, refresh, createWorkspace, deleteWorkspace, generation }}>{children}</StudioContext.Provider>;
}

export function useStudio() {
  const c = useContext(StudioContext);
  if (!c) throw new Error("useStudio outside StudioProvider");
  return c;
}
