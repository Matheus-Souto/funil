import { runAction } from "@/lib/actions/core";
import { env } from "@/lib/env";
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
 * Resposta do `/t.js` para o `Host` pedido. MODE=single: o script de sempre, com cache longo. MODE=multi: a loja vem do Host;
 * loja SEM domínio ativado pelo painel (inclusive domínio da CLI) recebe o script de sempre, com cache longo; loja com domínio
 * do painel recebe os hosts públicos VÁLIDOS dela (o domínio só com a prova confirmada, mais o host da plataforma), com cache
 * curto. Host que NÃO resolve uma loja (domínio do painel que perdeu a prova, host desconhecido, host do painel) responde 404
 * sem cache: o snippet antigo (`data-checkout` com o domínio) não ganha script nenhum enquanto a prova não volta.
 */
export async function tJsResponse(host: string, e: Pick<typeof env, "MODE" | "BASE_URL" | "PLATFORM_DOMAIN"> = env): Promise<Response> {
  const notFound = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", "Cross-Origin-Resource-Policy": "cross-origin", Vary: "Host" } });
  const script = (hosts: string[], cache: string) => new Response(tScript(hosts), { headers: { ...BASE_HEADERS, "Cache-Control": cache } });
  try {
    const store = await resolveStore(host, { mode: e.MODE, platformDomain: e.PLATFORM_DOMAIN });
    if (!store) return e.MODE === "multi" ? notFound() : script([], LONG_CACHE);
    const info: ScriptHosts = await runAction(scriptHosts, { storeId: store.id, actor: { kind: "public" }, origin: "public", server: { env: e } }, {});
    return script(info.hosts, info.dynamic ? SHORT_CACHE : LONG_CACHE);
  } catch {
    // Banco fora: no multi não dá para saber se o host é de loja com prova (falha fechada, sem cache); no single, o de sempre.
    return e.MODE === "multi" ? notFound() : script([], LONG_CACHE);
  }
}

export async function GET(req: Request): Promise<Response> {
  return tJsResponse(req.headers.get("host") ?? "");
}
