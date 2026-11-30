// Domínio próprio do checkout (MODE=multi): normalização e regras de quais domínios uma loja pode pedir. Puro (sem banco
// nem rede): usado pelas ações, pelo formulário e pelos testes. O que depende de outras lojas (domínio já ativo em outra)
// fica em src/lib/domain/store.ts.
import { domainToASCII, domainToUnicode } from "node:url";

/** Prefixo do TXT de prova de posse: `_pingapay.<domínio>`. */
export const TXT_LABEL = "_pingapay";
export const MAX_DOMAIN = 253;

export type DomainProblem = "empty" | "format" | "wildcard" | "ip" | "tld" | "length" | "reserved";

/** Texto para a pessoa; `reserved` é propositalmente igual ao de "domínio de outra loja" (ver store.ts). */
export const DOMAIN_PROBLEM_TEXT: Record<DomainProblem, string> = {
  empty: "Informe o domínio (ex.: checkout.minhaloja.com.br).",
  format: "Domínio inválido. Use só o endereço, como checkout.minhaloja.com.br.",
  wildcard: "Domínio com curinga (*) não é aceito. Informe um endereço só.",
  ip: "Endereço IP não serve: informe um domínio, como checkout.minhaloja.com.br.",
  tld: "Domínio inválido: confira a terminação (.com.br, .com...).",
  length: "Domínio longo demais (máximo de 253 caracteres, 63 por parte).",
  reserved: "Este domínio não pode ser usado. Escolha outro endereço seu.",
};

export type Normalized = { ok: true; domain: string } | { ok: false; problem: DomainProblem };

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
/** Terminações que nunca são domínio público de uma loja. */
const SPECIAL_TLDS = new Set(["localhost", "local", "internal", "invalid", "test", "example", "onion", "arpa", "lan", "home", "corp", "intranet", "localdomain"]);

/**
 * Normaliza o que a pessoa digitou: minúsculas, sem esquema (`https://`), sem caminho/consulta/porta e sem ponto final;
 * IDN vira punycode. Recusa curinga, usuário@, IP e domínio fora do formato de nome. Não confere reserva (veja
 * `domainPolicy`).
 */
export function normalizeDomainInput(raw: string): Normalized {
  let v = (typeof raw === "string" ? raw : "").trim().toLowerCase();
  if (!v) return { ok: false, problem: "empty" };
  if (v.length > 2048) return { ok: false, problem: "length" };
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  v = v.split(/[/?#]/)[0]!;
  if (v.includes("@")) return { ok: false, problem: "format" };
  if (v.includes("*")) return { ok: false, problem: "wildcard" };
  // IPv6 literal ([::1] ou ::1): nunca é domínio.
  if (v.startsWith("[") || (v.match(/:/g) ?? []).length > 1) return { ok: false, problem: "ip" };
  v = v.replace(/:\d{1,5}$/, "").replace(/\.$/, "");
  if (!v) return { ok: false, problem: "empty" };
  if (/\s/.test(v)) return { ok: false, problem: "format" };
  const ascii = domainToASCII(v);
  if (!ascii) return { ok: false, problem: "format" };
  if (ascii.length > MAX_DOMAIN) return { ok: false, problem: "length" };
  const labels = ascii.split(".");
  if (labels.length < 2) return { ok: false, problem: "format" };
  if (labels.some((l) => l.length > 63)) return { ok: false, problem: "length" };
  if (!labels.every((l) => LABEL.test(l))) return { ok: false, problem: "format" };
  const tld = labels[labels.length - 1]!;
  // 1.2.3.4 e 0x7f.1 (a URL normaliza para IPv4): terminação numérica nunca é TLD.
  if (/^[0-9]+$/.test(tld) || /^0x[0-9a-f]+$/.test(tld)) return { ok: false, problem: "ip" };
  if (!TLD.test(tld) || SPECIAL_TLDS.has(tld)) return { ok: false, problem: "tld" };
  return { ok: true, domain: ascii };
}

/** Forma legível (Unicode) de um domínio guardado em punycode; igual ao original se não houver IDN. */
export function displayDomain(domain: string): string {
  return domain.includes("xn--") ? domainToUnicode(domain) || domain : domain;
}

export interface DomainContext {
  /** PLATFORM_DOMAIN (MODE=multi). */
  platformDomain: string;
  /** Host do BASE_URL (painel da plataforma). */
  panelHost: string;
  /** Host do CARD_ORIGIN, se houver. */
  cardHost?: string | null;
  /** Alvo do CNAME (cname.<PLATFORM_DOMAIN> por padrão). */
  cnameTarget: string;
}

const isSameOrSub = (host: string, base: string): boolean => !!base && (host === base || host.endsWith(`.${base}`));

/**
 * Domínios que uma loja não pode pedir: o PLATFORM_DOMAIN e qualquer subdomínio dele (slugs das lojas, `app.`, `pagar.`,
 * `cname.`), o host do painel, o do cartão, o alvo do CNAME e qualquer `pagar.<algo>` (o serviço de cartão). Devolve
 * `reserved` ou nulo. Domínio de OUTRA loja não passa por aqui (precisa do banco).
 */
export function domainPolicy(domain: string, ctx: DomainContext): DomainProblem | null {
  const platform = ctx.platformDomain.toLowerCase();
  if (isSameOrSub(domain, platform)) return "reserved";
  if (domain === ctx.panelHost.toLowerCase() || isSameOrSub(domain, ctx.panelHost.toLowerCase())) return "reserved";
  if (ctx.cardHost && domain === ctx.cardHost.toLowerCase()) return "reserved";
  if (domain === ctx.cnameTarget.toLowerCase()) return "reserved";
  if (domain.split(".")[0] === "pagar") return "reserved";
  return null;
}

/** Normaliza e confere as reservas de uma vez. */
export function validateDomain(raw: string, ctx: DomainContext): Normalized {
  const n = normalizeDomainInput(raw);
  if (!n.ok) return n;
  const p = domainPolicy(n.domain, ctx);
  return p ? { ok: false, problem: p } : n;
}

/** Apex = domínio registrável sem subdomínio (`minhaloja.com.br`, `minhaloja.com`): não aceita CNAME no DNS. Heurística pelos sufixos usuais. */
const SECOND_LEVEL = new Set(["com", "net", "org", "gov", "edu", "ind", "art", "eco", "blog", "app", "dev", "adv", "eng", "mil", "co", "ac", "or", "ne"]);
export function isApexDomain(domain: string): boolean {
  const labels = domain.split(".");
  if (labels.length <= 2) return true;
  if (labels.length === 3) {
    const [, sld, tld] = labels as [string, string, string];
    return tld.length === 2 && SECOND_LEVEL.has(sld);
  }
  return false;
}
