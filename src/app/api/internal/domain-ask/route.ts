import { allowAsk, isInternalRequest, isServedHost } from "@/lib/domain/ask";

export const dynamic = "force-dynamic";

const reply = (status: number): Response => new Response(null, { status, headers: { "cache-control": "no-store" } });

/**
 * `GET /api/internal/domain-ask?domain=<host>`: o `ask` do TLS sob demanda do Caddy. 200 = pode emitir; 404 = não. Sem
 * corpo. Só pela rede interna do compose (o Caddy responde 404 para `/api/internal/*` em todos os sites). Infraestrutura,
 * não regra de negócio: a decisão fica em `src/lib/domain/ask.ts`, como `/api/health` com `dbHealthy`.
 */
export async function GET(req: Request): Promise<Response> {
  if (!isInternalRequest(req.headers)) return reply(404);
  if (!allowAsk()) return reply(429);
  const domain = new URL(req.url, "http://interno.invalid").searchParams.get("domain");
  try {
    return reply((await isServedHost(domain)) ? 200 : 404);
  } catch {
    // Banco fora: o Caddy trata qualquer resposta que não seja 2xx como "não emita".
    return reply(503);
  }
}
