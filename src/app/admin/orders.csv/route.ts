import { ActionError, runAction } from "@/lib/actions/core";
import { hasPermission } from "@/lib/actions/permissions";
import { assertTabStore, requirePanelActor } from "@/lib/auth/session";
import { PANEL_STORE_HEADER, TAB_STORE_FIELD } from "@/lib/auth/tab-store";
import { exportOrders, ordersCsv } from "@/lib/orders/panel";

export const dynamic = "force-dynamic";

/** GET /admin/orders.csv: planilha dos pedidos com os filtros da lista (orders.export). Sem CPF. */
export async function GET(req: Request): Promise<Response> {
  const panel = await requirePanelActor({ checksTabItself: true });
  const p = new URL(req.url).searchParams;
  const text = (status: number, body: string) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
  if (!hasPermission(panel.actor.role, "orders.export")) return text(403, "Seu papel na loja não permite exportar pedidos.");
  // A planilha sai da loja em que a tela foi renderizada: o link traz `TAB_STORE_FIELD` e o `fetch` da aba, o cabeçalho.
  // Faltando ou de outra loja (a sessão trocou de loja em outra aba), nada é gerado.
  try {
    await assertTabStore(panel, p.get(TAB_STORE_FIELD) ?? req.headers.get(PANEL_STORE_HEADER));
  } catch (e) {
    if (e instanceof ActionError) return text(409, e.message);
    throw e;
  }
  // Mesmos filtros da lista, inclusive vários status ou métodos (?status=paid&status=pending ou "paid,pending"). Os valores
  // vão crus para a ação: um status ou método inválido é invalid_input (400), nunca uma planilha com tudo.
  const all = (k: string) => [...new Set(p.getAll(k).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean))];
  const statuses = all("status");
  const methods = all("method");
  const input = {
    ...(statuses.length ? { statuses } : {}),
    ...(methods.length ? { methods } : {}),
    ...(p.get("q") ? { q: p.get("q") } : {}),
  };
  try {
    const rows = await runAction(exportOrders, { ...panel, origin: "panel" }, input);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    // BOM: o Excel abre o UTF-8 com acentos certos.
    return new Response(`﻿${ordersCsv(rows)}`, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="pedidos-${day}.csv"`,
        "cache-control": "private, no-store",
      },
    });
  } catch (e) {
    if (e instanceof ActionError) {
      return new Response(e.code === "forbidden" ? "Seu papel na loja não permite exportar pedidos." : e.message, {
        status: e.code === "forbidden" ? 403 : 400,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    throw e;
  }
}
