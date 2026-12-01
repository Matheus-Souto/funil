// Conferência de DNS do domínio próprio: SÓ consultas DNS (nunca HTTP/fetch para o domínio que a pessoa informou: seria
// SSRF). O resolvedor é injetável (testes) e, em produção, um `Resolver` explícito com resolvedores públicos, para não
// depender do DNS do servidor (que pode ter cache, split-horizon ou apontar para dentro da rede).
import { Resolver } from "node:dns/promises";
import { TXT_LABEL } from "./rules";

export interface DnsLookup {
  resolveTxt(name: string): Promise<string[][]>;
  resolveCname(name: string): Promise<string[]>;
  resolve4(name: string): Promise<string[]>;
  resolve6(name: string): Promise<string[]>;
}

export const DEFAULT_RESOLVERS = ["1.1.1.1", "8.8.8.8"] as const;
const TIMEOUT_MS = 3000;
const TRIES = 2;
/** Quantos CNAMEs seguir antes de desistir (laço ou cadeia absurda). */
const MAX_HOPS = 8;

/** Resolvedor padrão: servidores públicos explícitos, tempo-limite curto. */
export function createResolver(servers: readonly string[] = DEFAULT_RESOLVERS): DnsLookup {
  const r = new Resolver({ timeout: TIMEOUT_MS, tries: TRIES });
  r.setServers([...servers]);
  return r;
}

export function resolversFrom(value: string | undefined): string[] {
  const list = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : [...DEFAULT_RESOLVERS];
}

export interface DnsTarget {
  /** Alvo do CNAME (ex.: cname.plataforma.com.br). Os A dele também valem para o domínio (raiz com A ou flattening). */
  cname: string;
  /** IP do servidor (A), além dos A do alvo. Opcional. */
  ip?: string | null;
}

export type DnsFailure = "txt_missing" | "txt_wrong" | "route_missing" | "dns_unavailable";

export interface DnsResult {
  ok: boolean;
  /** TXT de posse confere. */
  txt: boolean;
  /** CNAME (direto ou em cadeia) para o alvo, ou A igual ao IP do servidor. */
  route: boolean;
  /** O que falta (vazio quando ok): TXT ausente/errado, rota (CNAME/A) ausente, DNS indisponível no momento. */
  problems: DnsFailure[];
}

const lower = (s: string) => s.trim().toLowerCase().replace(/\.$/, "");
/** Erros que só dizem "não existe" (nome ou tipo ausente): viram lista vazia. Os demais (tempo-limite, SERVFAIL, recusa) são erro de consulta. */
const EMPTY = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN", "ENOENT"]);

async function orEmpty<T>(p: Promise<T[]>): Promise<{ values: T[]; errored: boolean }> {
  try {
    return { values: await p, errored: false };
  } catch (e) {
    const code = (e as { code?: string }).code ?? "";
    if (EMPTY.has(code)) return { values: [], errored: false };
    return { values: [], errored: true };
  }
}

/**
 * Consulta de CONTROLE: um nome da própria plataforma (o alvo do CNAME). Os resolvedores estão funcionando se ela é
 * respondida (com dado ou com "não existe"); só tempo-limite, SERVFAIL ou recusa contam como resolvedor fora do ar.
 */
async function resolversWork(dns: DnsLookup, controlName: string): Promise<boolean> {
  return !(await orEmpty(dns.resolve4(controlName))).errored;
}

/**
 * Prova de posse e roteamento: o TXT `_pingapay.<domínio>` precisa ter o token da loja E o domínio precisa apontar para
 * a plataforma (CNAME, seguindo a cadeia, até o alvo; ou algum A igual ao IP do servidor). Com o proxy da Cloudflare
 * ligado (nuvem laranja) o A volta com IPs da Cloudflare: não confere e o motivo é `route_missing`.
 */
export async function checkDomainDns(domain: string, token: string, target: DnsTarget, dns: DnsLookup): Promise<DnsResult> {
  // `unavailable` aqui = alguma consulta do domínio errou (não é o mesmo que "não existe"); só vira DNS indisponível se a
  // consulta de controle também falhar. Resolvedor funcional que erra só para o domínio (SERVFAIL...) = prova NÃO confirmada.
  let unavailable = false;
  const txtRes = await orEmpty(dns.resolveTxt(`${TXT_LABEL}.${domain}`));
  unavailable ||= txtRes.errored;
  const records = txtRes.values.map((chunks) => chunks.join("").trim());
  const txt = records.some((r) => r === token);

  const wantCname = lower(target.cname);
  let route = false;
  let name = lower(domain);
  const seen = new Set<string>();
  for (let hop = 0; hop < MAX_HOPS && !route; hop++) {
    if (seen.has(name)) break;
    seen.add(name);
    const c = await orEmpty(dns.resolveCname(name));
    unavailable ||= c.errored;
    const next = c.values.map(lower)[0];
    if (next === undefined) {
      // Fim da cadeia: o nome final (domínio raiz com A, ou ALIAS/ANAME/flattening, que o resolvedor devolve como A) só
      // confirma se TODOS os A anunciados são do servidor (o IP configurado ou os A do alvo `cname.<PLATFORM_DOMAIN>`,
      // resolvidos agora) e NÃO há AAAA (não existe lista autorizada de IPv6). Um conjunto misto (o IP certo mais um A ou
      // AAAA de outro servidor) reparte o tráfego e deixaria o dono servir a loja de um servidor dele: não confirma.
      const a = await orEmpty(dns.resolve4(name));
      const a6 = await orEmpty(dns.resolve6(name));
      unavailable ||= a.errored || a6.errored;
      const mine = a.values.map((ip) => ip.trim());
      if (mine.length > 0 && a6.values.length === 0 && !a6.errored) {
        const want = new Set<string>(target.ip ? [target.ip] : []);
        const t = await orEmpty(dns.resolve4(wantCname));
        unavailable ||= t.errored;
        for (const ip of t.values) want.add(ip.trim());
        route = mine.every((ip) => want.has(ip));
      }
      break;
    }
    if (next === wantCname) route = true;
    name = next;
  }

  const ok = txt && route;
  if (!ok && unavailable && (await resolversWork(dns, wantCname))) unavailable = false;
  const problems: DnsFailure[] = [];
  if (!txt) problems.push(records.length > 0 ? "txt_wrong" : unavailable ? "dns_unavailable" : "txt_missing");
  if (!route) problems.push("route_missing");
  if (!ok && unavailable && !problems.includes("dns_unavailable")) problems.push("dns_unavailable");
  return { ok, txt, route, problems };
}
