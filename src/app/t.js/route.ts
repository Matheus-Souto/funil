import { runAction } from "@/lib/actions/core";
import { resolveStore } from "@/lib/stores";
import { scriptHosts, type ScriptHosts } from "@/lib/tracking/script-hosts";
import { tScript } from "@/lib/tracking/tjs";

export const dynamic = "force-dynamic";

// Cabeçalhos do script embutido em páginas de vendas de OUTROS domínios (CORS aberto, CORP cross-origin).
const BASE_HEADERS = {
  "Content-Type": "text/javascript; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
  "Cross-Origin-Resource-Policy": "cross-origin",
  "X-Content-Type-Options": "nosniff",
  // O conteúdo depende do Host (a loja vem dele): `Vary` correto para qualquer cache no caminho.
  Vary: "Host",
};
const LONG_CACHE = "public, max-age=86400, stale-while-revalidate=604800";
/** Loja com domínio do painel: os hosts válidos mudam com a prova de posse, então o cache é curto (até 5 min). */
const SHORT_CACHE = "public, max-age=300";

/**
 * `GET /t.js`: o script da página de vendas. Para loja SEM domínio ativado pelo painel (inclusive as de domínio da CLI e o
 * MODE=single), é o script de sempre, com cache longo. Para loja com domínio do painel, injeta a cada resposta os hosts
 * públicos VÁLIDOS dela (o domínio só com a prova confirmada, mais o host da plataforma): um snippet já colado, mesmo com o
 * `data-checkout` antigo, deixa de decorar links do domínio assim que a prova se perde (e volta quando ela volta).
 */
export async function GET(req: Request): Promise<Response> {
  let info: ScriptHosts = { dynamic: false, hosts: [] };
  try {
    const store = await resolveStore(req.headers.get("host") ?? "");
    if (store) info = await runAction(scriptHosts, { storeId: store.id, actor: { kind: "public" }, origin: "public" }, {});
  } catch {
    // Banco fora ou loja não achada: o script de sempre (o `data-checkout` do snippet decide).
  }
  return new Response(tScript(info.hosts), { headers: { ...BASE_HEADERS, "Cache-Control": info.dynamic ? SHORT_CACHE : LONG_CACHE } });
}
