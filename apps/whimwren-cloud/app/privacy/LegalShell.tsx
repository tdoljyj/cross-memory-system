"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import "../contexts/contexts.css";

// Shared frame of the public legal pages (/privacy, /terms). No session, no
// network: the pages are static text, readable without signing in. Language
// follows the home page: the saved choice, otherwise the browser language.
// The server pages hand this component data (sections), never functions, so
// the rendered markup stays identical to a plain server render.
export type Locale = "zh-CN" | "en";
export type Bilingual<T> = Record<Locale, T>;
export type Section = { h: Bilingual<string>; p: Bilingual<string[]> };
const LANGUAGE_STORAGE_KEY = "whimwren-language";
// Read only when the new key is absent; removed after the new key is written.
const LEGACY_LANGUAGE_STORAGE_KEY = "clued-language";

// One paragraph of legal text; any e-mail address in it becomes a mailto link.
export function Para({ text }: { text: string }) {
  return (
    <p>
      {text.split(/([\w.+-]+@[\w-]+\.[\w.-]*\w)/).map((part, index) => index % 2
        ? <a key={index} href={`mailto:${part}`}>{part}</a>
        : part)}
    </p>
  );
}

export default function LegalShell({ title, updated, home, sections }: {
  title: Bilingual<string>;
  updated: Bilingual<string>;
  home: Bilingual<string>;
  sections: Section[];
}) {
  const [locale, setLocale] = useState<Locale>("en");
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const saved = window.localStorage.getItem(LANGUAGE_STORAGE_KEY)
        ?? window.localStorage.getItem(LEGACY_LANGUAGE_STORAGE_KEY);
      const next: Locale = saved === "zh-CN" || saved === "en" ? saved
        : navigator.languages.some(language => language.toLowerCase().startsWith("zh")) ? "zh-CN" : "en";
      setLocale(next);
      document.documentElement.lang = next;
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  function change(next: Locale) {
    setLocale(next);
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, next);
    window.localStorage.removeItem(LEGACY_LANGUAGE_STORAGE_KEY);
    document.documentElement.lang = next;
  }
  return (
    <main className="context-page">
      <header>
        <Link href="/">{home[locale]}</Link>
        <div className="language-switch" role="group" aria-label={locale === "zh-CN" ? "语言" : "Language"}>
          <button type="button" className={locale === "zh-CN" ? "active" : ""} aria-pressed={locale === "zh-CN"} onClick={() => change("zh-CN")}>中文</button>
          <button type="button" className={locale === "en" ? "active" : ""} aria-pressed={locale === "en"} onClick={() => change("en")}>EN</button>
        </div>
      </header>
      <h1>{title[locale]}</h1>
      <p className="context-muted">{updated[locale]}</p>
      {sections.map(section => (
        <section key={section.h.en}>
          <h2>{section.h[locale]}</h2>
          {section.p[locale].map(text => <Para key={text} text={text} />)}
        </section>
      ))}
    </main>
  );
}
