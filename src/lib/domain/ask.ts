// Pergunta do Caddy (TLS sob demanda): "posso emitir certificado para este nome?". Responde sim SÓ para o que o app já
// serve: o host do painel (BASE_URL), o PLATFORM_DOMAIN, o `<slug>.<PLATFORM_DOMAIN>` de uma loja que existe e o domínio
// ATIVO de uma loja (`store.domain`, que só é gravado depois da conferência de DNS). Domínio pendente nunca recebe
// certificado: isso protege o limite de emissões do Let's Encrypt. Resposta sem corpo e sem detalhe (nada de enumerar
// lojas). O endereço só serve a quem chega pela rede interna do compose (ver `isInternalRequest`).
import { env } from "@/lib/env";
import { normalizeHost } from "@/lib/hosts";
import { resolveStore } from "@/lib/stores";

const HOST_OK = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
/** Hosts pelos quais o Caddy (e o healthcheck local) chamam o app: o serviço `app` do compose e o loopback. */
const INTERNAL_HOSTS = new Set(["app", "localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * A requisição foi feita ao serviço `app` pela rede do compose (como o Caddy faz no `ask`)? `Host` interno (nunca o de uma
 * loja nem o do painel): o `reverse_proxy` do Caddy mantém o Host do navegador, então tráfego de fora chega com o nome
 * público. Não dá para exigir "sem X-Forwarded-*": o Next preenche esses cabeçalhos sozinho quando faltam (base-server.js).
 * A barreira principal é o Caddy, que responde 404 para `/api/internal/*` em todos os sites; esta conferência é a segunda,
 * dentro do app (e a resposta é só "sim/não" para um nome, nunca um dado de loja).
 */
export function isInternalRequest(headers: Headers): boolean {
  const host = (headers.get("host") ?? "").trim().toLowerCase().replace(/:\d+$/, "");
  return INTERNAL_HOSTS.has(host);
}

/** Este nome é servido por esta instalação? Consulta barata (um índice por rodada). */
export async function isServedHost(raw: string | null | undefined, e: Pick<typeof env, "MODE" | "PLATFORM_DOMAIN" | "BASE_URL"> = env): Promise<boolean> {
  const host = normalizeHost(raw ?? "");
  if (!host || host.length > 253 || !HOST_OK.test(host) || host.includes("..")) return false;
  let panel = "";
  try {
    panel = normalizeHost(new URL(e.BASE_URL).hostname);
  } catch {
    /* BASE_URL inválida: o env já recusa */
  }
  if (host === panel) return true;
  if (e.MODE !== "multi" || !e.PLATFORM_DOMAIN) return false;
  const platform = normalizeHost(e.PLATFORM_DOMAIN);
  if (host === platform) return true;
  return (await resolveStore(host, { mode: "multi", platformDomain: platform })) !== null;
}

/** Teto de perguntas por minuto neste processo (SNI aleatório é barato de mandar; cada pergunta custa uma consulta). */
export const ASK_PER_MINUTE = 600;
let windowStart = 0;
let windowCount = 0;
export function allowAsk(now: number = Date.now()): boolean {
  const w = Math.floor(now / 60_000);
  if (w !== windowStart) {
    windowStart = w;
    windowCount = 0;
  }
  return ++windowCount <= ASK_PER_MINUTE;
}
/** Só testes. */
export function resetAskLimit(): void {
  windowStart = 0;
  windowCount = 0;
}
