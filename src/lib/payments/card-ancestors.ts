// Origens extras do `frame-ancestors` da página do cartão (`CARD_ORIGIN/form/<loja>?a=<token>`) no checkout embutido:
// o checkout da loja abre dentro de um iframe do app, e o `frame-ancestors` vale para a cadeia inteira de molduras, então
// a página do cartão também precisa autorizar a origem do app. O serviço `card` não lê a conexão do app (o papel `card`
// só enxerga a do Asaas): o app assina a lista com a CARD_TICKET_KEY, por loja e com validade, e o `card` confere.
// Formato: base64url(JSON {s, a, e}) + "." + base64url(HMAC-SHA256). Módulo puro (entra no bundle do `card`).
import { createHmac, timingSafeEqual } from "node:crypto";

/** Validade do token (o iframe é montado logo depois de a página do checkout carregar). */
export const FRAME_ANCESTORS_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_TOKEN_LEN = 2048;
const MAX_ORIGINS = 10;
/** Só origem https sem porta, como os Hosts de retorno (`https://host`). */
const HTTPS_ORIGIN = /^https:\/\/[a-z0-9.-]{1,253}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const sign = (payload: string, key: string): Buffer => createHmac("sha256", `frame-ancestors:${key}`).update(payload).digest();

export function signFrameAncestors(storeId: string, origins: string[], key: string, now: Date = new Date()): string {
  if (!key) throw new Error("CARD_TICKET_KEY ausente");
  const list = origins.filter((o) => HTTPS_ORIGIN.test(o)).slice(0, MAX_ORIGINS);
  const payload = Buffer.from(JSON.stringify({ s: storeId.toLowerCase(), a: list, e: Math.floor((now.getTime() + FRAME_ANCESTORS_TTL_MS) / 1000) })).toString("base64url");
  return `${payload}.${sign(payload, key).toString("base64url")}`;
}

/** As origens do token, se ele é íntegro, da loja `storeId` e não venceu; senão, lista vazia (nada a mais). */
export function verifyFrameAncestors(token: string | null | undefined, storeId: string, key: string, now: Date = new Date()): string[] {
  if (!token || !key || token.length > MAX_TOKEN_LEN) return [];
  const parts = token.split(".");
  if (parts.length !== 2) return [];
  const [payload, sig] = parts as [string, string];
  if (!payload || !SIGNATURE.test(sig)) return [];
  const given = Buffer.from(sig, "base64url");
  const expected = sign(payload, key);
  if (given.length !== expected.length || !timingSafeEqual(given, expected) || given.toString("base64url") !== sig) return [];
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return [];
  }
  const { s, a, e } = (body ?? {}) as Record<string, unknown>;
  if (typeof s !== "string" || !UUID.test(s) || s !== storeId.toLowerCase()) return [];
  if (typeof e !== "number" || !Number.isInteger(e) || e <= Math.floor(now.getTime() / 1000)) return [];
  if (!Array.isArray(a) || a.length > MAX_ORIGINS || !a.every((o) => typeof o === "string" && HTTPS_ORIGIN.test(o))) return [];
  return a as string[];
}
