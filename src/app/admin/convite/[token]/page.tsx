import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { runAction } from "@/lib/actions/core";
import { clientIpFrom } from "@/lib/client-ip";
import { env } from "@/lib/env";
import { dateTimeSP } from "@/lib/format";
import { inviteStoreFor } from "@/lib/stores";
import { inviteAcceptUrl } from "@/lib/team/invites";
import { inviteInfo, NO_INVITE_STORE } from "@/lib/team/accept";
import { Art } from "../../blocks";
import { BrandLogo } from "../../brand";
import s from "../../panel.module.css";
import { AcceptForm } from "./accept-form";
import { GONE_TEXT } from "./texts";

export const dynamic = "force-dynamic";
// O token vai no caminho: sem Referer (o next.config.ts também manda o cabeçalho) e fora dos buscadores.
export const metadata: Metadata = { title: "Convite para a equipe", referrer: "no-referrer", robots: { index: false, follow: false } };

// Aceite do convite da equipe (spec "Equipe e convites", seção 6). Fora do grupo (panel), como o login: abre sem sessão.
// O GET só lê (`team.inviteInfo`); quem aceita é o POST do formulário. Token inválido de qualquer tipo mostra a mesma
// mensagem, para a página não dizer se um token existe.
// MODE=multi: a página atende no host do painel (o link traz a loja em `?loja=`); o link antigo, no host da loja, vai para
// lá antes de qualquer consulta do token (`inviteStoreFor`).
export default async function InvitePage({ params, searchParams }: { params: Promise<{ token?: string }>; searchParams: Promise<{ loja?: string | string[] }> }) {
  const { token = "" } = await params;
  const { loja } = await searchParams;
  const h = await headers();
  const where = await inviteStoreFor(h.get("host") ?? "", typeof loja === "string" ? loja : undefined);
  if (where?.moveToPanel) redirect(inviteAcceptUrl({ id: where.store.id, domain: null, slug: where.store.slug }, token.slice(0, 200)));
  const found = where?.store ?? null;
  // Sem loja: o mesmo caminho (com o limite por IP) numa loja sem convites, para a página não dizer se a loja existe.
  const info = await runAction(
    inviteInfo,
    { storeId: found?.id ?? NO_INVITE_STORE, actor: { kind: "public" }, origin: "public", server: { ip: clientIpFrom(h, env.TRUST_PROXY) } },
    { token: token.slice(0, 200) },
  );
  return (
    <div className={`${s.root} ${s.auth}`}>
      <header className={s.authTop}>
        <span className={s.brand}>
          <BrandLogo />
        </span>
      </header>
      <main className={s.authBody}>
        <Art name={info ? "email" : "cadeado"} size={120} className={s.authArt} />
        {info ? (
          <>
            <h1>
              {info.storeName} convidou você como {info.roleLabel}
            </h1>
            <p className={s.authLead}>O convite vale até {dateTimeSP(info.expiresAt)}.</p>
            <AcceptForm token={token} storeId={found?.id ?? NO_INVITE_STORE} email={info.email} hasAccount={info.hasAccount} />
          </>
        ) : (
          <>
            <h1>Convite indisponível</h1>
            <p className={s.authLead}>{GONE_TEXT}</p>
          </>
        )}
      </main>
      <footer className={s.authFoot}>
        <span>PingaPay · plataforma de vendas de código aberto</span>
      </footer>
    </div>
  );
}
