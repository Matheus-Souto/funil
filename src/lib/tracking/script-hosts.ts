// Hosts públicos válidos da loja para o `/t.js`: o script decora só os links que apontam para eles. Ação pública (a rota
// `/t.js` resolve a loja pelo Host e chama só `runAction`). A tabela `store` não tem RLS: filtra pela loja do contexto.
import { eq } from "drizzle-orm";
import { z } from "zod";
import { ActionError, defineAction } from "@/lib/actions/core";
import { store } from "@/lib/db/schema";
import { platformBaseUrl, storeAddrCols, storeBaseUrl } from "@/lib/delivery/links";

export interface ScriptHosts {
  /** Loja com domínio ativado pelo painel: a lista muda com a prova de posse (resposta de cache curto). Senão, `hosts` vem vazio. */
  dynamic: boolean;
  /** Domínio próprio (só com a prova confirmada) e host da plataforma. */
  hosts: string[];
}

export const scriptHosts = defineAction({
  name: "tracking.scriptHosts",
  description: "Hosts públicos válidos da loja para o t.js (domínio próprio com a prova confirmada e o host da plataforma).",
  input: z.object({}),
  permission: "public",
  audit: false,
  async run(ctx): Promise<ScriptHosts> {
    const [s] = await ctx.tx.select(storeAddrCols).from(store).where(eq(store.id, ctx.storeId));
    if (!s) throw new ActionError("not_found", "Loja não encontrada");
    // Sem domínio do painel não há o que mudar: o script segue como sempre, pelo `data-checkout` do snippet.
    if (!s.domainByPanel || !s.domain) return { dynamic: false, hosts: [] };
    const hosts = [new URL(storeBaseUrl(s)).host, new URL(platformBaseUrl(s.slug)).host];
    return { dynamic: true, hosts: [...new Set(hosts.map((h) => h.toLowerCase()))] };
  },
});
