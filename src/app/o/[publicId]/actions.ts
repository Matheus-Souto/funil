"use server";

// "Gerar novo código Pix" (POST): só chama a ação `orders.regeneratePix` e volta para a página do pedido
// (preservando `embed=1` quando o pedido pertence a uma sessão embutida).
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ActionError, runAction } from "@/lib/actions/core";
import { checkoutEmbedAncestors } from "@/lib/apps/embed";
import { regenerateOrderPix } from "@/lib/checkout";
import { resolveStore } from "@/lib/stores";
import { regeneratePixRedirectPath } from "./regenerate-redirect";

export async function regeneratePixAction(publicId: string, embed = false): Promise<void> {
  const store = await resolveStore((await headers()).get("host") ?? "");
  if (!store) redirect(regeneratePixRedirectPath(publicId, { embed }));
  const isEmbed =
    embed &&
    (await runAction(checkoutEmbedAncestors, { storeId: store.id, actor: { kind: "public" }, origin: "public" }, { publicId }).catch(() => [])).length > 0;
  let pix: "limite" | "erro" | undefined;
  try {
    await runAction(regenerateOrderPix, { storeId: store.id, actor: { kind: "public" }, origin: "public" }, { publicId });
  } catch (e) {
    pix = e instanceof ActionError && e.code === "rate_limited" ? "limite" : "erro";
  }
  redirect(regeneratePixRedirectPath(publicId, { embed: isEmbed, pix }));
}
