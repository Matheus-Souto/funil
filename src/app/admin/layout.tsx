import type { ReactNode } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { adminHostRedirect } from "@/lib/hosts";
// Tokens do Arc (componentes de src/components/arc) e o tema claro/escuro do painel. Só nas telas de /admin.
import "@/components/arc/foundation.css";
import "./theme.css";

export const dynamic = "force-dynamic";

// MODE=multi: o painel e o login só existem no host do painel (BASE_URL). Qualquer tela de /admin num host de loja vai
// para o mesmo caminho e query lá, com redirecionamento absoluto (o caminho vem do proxy). Fica de fora a página do
// convite, que resolve a loja do host e leva ao painel com `?loja=`. Server actions e rotas de /admin conferem o host
// por conta própria (`requirePanelActor`, `setSessionCookie`, `loginAction`).
export default async function AdminLayout({ children }: { children: ReactNode }) {
  const target = adminHostRedirect(await headers());
  if (target) redirect(target);
  return children;
}
