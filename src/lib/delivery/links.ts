// Links pessoais de download. Um link por item do pedido (validade de 30 dias e 5 downloads, contador e revogação no
// link); cada e-mail enviado acrescenta um token ao link (`download_token`, só o sha256). Os tokens de e-mails
// anteriores continuam valendo; o token novo só é gravado depois que o e-mail saiu (falha no envio não muda nada).
import { and, eq, inArray, isNull } from "drizzle-orm";
import { randomToken, sha256 } from "@/lib/crypto";
import type { Tx } from "@/lib/db/client";
import { downloadLink, downloadToken, orderItem, product, store } from "@/lib/db/schema";
import { env } from "@/lib/env";
import { itemOrder } from "@/lib/orders/items";

export const LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_DOWNLOADS = 5;
/** `randomToken()` = 32 bytes em base64url = 43 caracteres. */
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** O que as funções de URL da loja precisam saber: slug, domínio próprio e o estado da prova de posse dele. */
export interface StoreAddr {
  domain: string | null;
  slug: string;
  /** Domínio ativado pelo painel (com prova de posse). Falso: definido pela CLI, sem prova, usado como sempre. */
  domainByPanel: boolean;
  domainProofOkAt: Date | null;
  domainProofFailedAt: Date | null;
  domainSuspendedAt: Date | null;
}
/** Colunas de `store` para montar um `StoreAddr` (`select({ ...storeAddrCols, ... })`). */
export const storeAddrCols = {
  domain: store.domain,
  slug: store.slug,
  domainByPanel: store.domainByPanel,
  domainProofOkAt: store.domainProofOkAt,
  domainProofFailedAt: store.domainProofFailedAt,
  domainSuspendedAt: store.domainSuspendedAt,
};

/** Validade da confirmação da prova: 3× o intervalo de 6 h da reconferência. Passou disso, o domínio próprio sai de uso. */
export const PROOF_VALID_MS = 18 * 60 * 60 * 1000;

/**
 * O domínio próprio da loja pode ser usado agora (URLs públicas, host que roteia, origem do cartão)? Domínio da CLI (sem
 * prova): sim, como sempre. Domínio do painel: só com a prova CONFIRMADA há até 18 h, sem falha em curso e sem suspensão.
 */
export function ownDomainInUse(s: Pick<StoreAddr, "domain" | "domainByPanel" | "domainProofOkAt" | "domainProofFailedAt" | "domainSuspendedAt">, now: Date = new Date()): boolean {
  if (!s.domain) return false;
  if (!s.domainByPanel) return true;
  if (s.domainSuspendedAt || s.domainProofFailedAt || !s.domainProofOkAt) return false;
  return now.getTime() - s.domainProofOkAt.getTime() <= PROOF_VALID_MS;
}

type BaseEnv = Pick<typeof env, "MODE" | "BASE_URL" | "PLATFORM_DOMAIN">;
/** Origem da loja no host da plataforma (`<slug>.PLATFORM_DOMAIN` no multi; BASE_URL no single): nunca um domínio próprio. */
export const platformBaseUrl = (slug: string, e: BaseEnv = env): string =>
  e.MODE === "multi" && e.PLATFORM_DOMAIN ? `https://${slug}.${e.PLATFORM_DOMAIN}` : e.BASE_URL.replace(/\/+$/, "");

/**
 * Origem das páginas PÚBLICAS da loja (checkout `/c/...`, página do pedido `/o/<publicId>`, `url` de /pagamentos): o domínio
 * próprio enquanto ele estiver em uso (`ownDomainInUse`); senão `<slug>.PLATFORM_DOMAIN` (multi) ou BASE_URL (single).
 */
export function storeBaseUrl(s: StoreAddr, e: BaseEnv = env, now: Date = new Date()): string {
  return ownDomainInUse(s, now) ? `https://${s.domain}` : platformBaseUrl(s.slug, e);
}

/**
 * Origem de tudo o que carrega SEGREDO ou CÓDIGO EXECUTÁVEL (link de download `/d/<token>`, descadastro `/sair/<token>`,
 * convite, `t.js`): para loja com domínio ativado pelo painel é SEMPRE o host da plataforma. Um domínio que outra pessoa
 * passe a controlar (expirou, foi vendido) nunca recebe um token bearer nem serve script à página de vendas. Domínio da
 * CLI (sem prova): como sempre, o próprio domínio.
 */
export function storeSecretBaseUrl(s: StoreAddr, e: BaseEnv = env): string {
  if (s.domain && !s.domainByPanel) return `https://${s.domain}`;
  return platformBaseUrl(s.slug, e);
}

export interface DeliveryLink {
  linkId: string;
  productId: string;
  productName: string;
  kind: "main" | "bump";
}

/**
 * Os links do pedido para uma entrega, na ordem dos itens (principal antes do bump, depois a posição na oferta), na
 * transação do chamador (que já conferiu que o pedido está pago): o link não revogado de cada item é reaproveitado
 * (mesmo esgotado ou vencido: o reenvio não ganha downloads; para isso existe o renew); item sem link não revogado ganha
 * um link novo (sem token ainda).
 */
export async function deliveryLinks(tx: Tx, order: { id: string; storeId: string }, now: Date = new Date()): Promise<DeliveryLink[]> {
  const items = await tx
    .select({ productId: orderItem.productId, kind: orderItem.kind, name: product.name })
    .from(orderItem)
    .innerJoin(product, eq(product.id, orderItem.productId))
    .where(eq(orderItem.orderId, order.id))
    .orderBy(...itemOrder);
  const existing = await tx
    .select({ id: downloadLink.id, productId: downloadLink.productId })
    .from(downloadLink)
    .where(and(eq(downloadLink.orderId, order.id), isNull(downloadLink.revokedAt)))
    .orderBy(downloadLink.createdAt);
  const out: DeliveryLink[] = [];
  for (const item of items) {
    let linkId = existing.find((l) => l.productId === item.productId)?.id;
    if (!linkId) {
      const [row] = await tx
        .insert(downloadLink)
        .values({
          storeId: order.storeId,
          orderId: order.id,
          productId: item.productId,
          expiresAt: new Date(now.getTime() + LINK_TTL_MS),
          maxDownloads: MAX_DOWNLOADS,
        })
        .returning({ id: downloadLink.id });
      linkId = row!.id;
    }
    out.push({ linkId, productId: item.productId, productName: item.name, kind: item.kind as "main" | "bump" });
  }
  return out;
}

export type TokenizedLink = DeliveryLink & { tokenHash: string; url: string };

/** Tokens novos (ainda não gravados) para os links: só em memória até o e-mail sair. */
export function newTokens(links: DeliveryLink[], baseUrl: string): TokenizedLink[] {
  return links.map((l) => {
    const token = randomToken();
    return { ...l, tokenHash: sha256(token), url: `${baseUrl}/d/${token}` };
  });
}

/** Grava os tokens de um e-mail que já foi enviado. */
export async function saveTokens(tx: Tx, storeId: string, links: TokenizedLink[]): Promise<void> {
  if (links.length === 0) return;
  await tx.insert(downloadToken).values(links.map((l) => ({ storeId, linkId: l.linkId, tokenHash: l.tokenHash })));
}

/**
 * Revoga os links ainda ativos do pedido. `order_status` (reembolso/contestação) fica só no link e o restore desfaz;
 * `renewed` (orders.resend com renew) revoga também todos os tokens desses links, para sempre.
 * Devolve os itens (pedido, produto) afetados.
 */
export async function revokeLinks(tx: Tx, orderId: string, reason: "order_status" | "renewed"): Promise<Array<{ id: string; productId: string }>> {
  const rows = await tx
    .update(downloadLink)
    .set({ revokedAt: new Date(), revokedReason: reason })
    .where(and(eq(downloadLink.orderId, orderId), isNull(downloadLink.revokedAt)))
    .returning({ id: downloadLink.id, productId: downloadLink.productId });
  if (reason === "renewed" && rows.length > 0) {
    await tx
      .update(downloadToken)
      .set({ revokedAt: new Date() })
      .where(and(isNull(downloadToken.revokedAt), inArray(downloadToken.linkId, rows.map((r) => r.id))));
  }
  return rows;
}

/** Desfaz só a revogação por status do pedido (a de renovação é definitiva). */
export async function restoreLinks(tx: Tx, orderId: string): Promise<number> {
  const rows = await tx
    .update(downloadLink)
    .set({ revokedAt: null, revokedReason: null })
    .where(and(eq(downloadLink.orderId, orderId), eq(downloadLink.revokedReason, "order_status")))
    .returning({ id: downloadLink.id });
  return rows.length;
}
