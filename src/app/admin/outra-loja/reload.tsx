"use client";

import { useEffect } from "react";

/** Recarrega a página inteira no início do painel (o layout volta a ser renderizado com a loja da sessão). */
export function Reload() {
  useEffect(() => {
    window.location.replace("/admin");
  }, []);
  return null;
}
