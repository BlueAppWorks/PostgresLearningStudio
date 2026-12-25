import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { LangProvider } from "@/i18n/LangProvider";
import type { Lang } from "@/i18n/messages";
import { Header } from "@/components/Header";
import { StudioProvider } from "@/components/StudioContext";
import "./globals.css";
import "./learn.css";
import "./insights.css";

export const metadata: Metadata = {
  title: "Postgres Learning Studio",
  description: "Learn how PostgreSQL works by watching it.",
};

async function initialLang(): Promise<Lang> {
  const c = (await cookies()).get("lang")?.value;
  if (c === "ja" || c === "en") return c;
  const accept = (await headers()).get("accept-language") ?? "";
  return /^ja\b/i.test(accept) ? "ja" : "en";
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const lang = await initialLang();
  return (
    <html lang={lang}>
      <body>
        <LangProvider initial={lang}>
          <StudioProvider>
            <Header />
            <main className="main">{children}</main>
          </StudioProvider>
        </LangProvider>
      </body>
    </html>
  );
}
