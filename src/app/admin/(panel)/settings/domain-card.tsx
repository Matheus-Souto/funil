"use client";

// Domínio do checkout (aba "Domínio", MODE=multi, só o dono): a loja digita o próprio domínio, cria no DNS um TXT (prova de
// posse) e um CNAME (ou A, no domínio raiz), e a plataforma confere sozinha. O domínio ativo continua valendo até o novo
// ser verificado. Nada aqui é regra de negócio: tudo passa pelas ações `store.*Domain` (src/lib/domain).
// Fica dentro do <form> das Configurações, então só usa botões `type="button"` e trata o Enter do campo à mão.
import { useRouter } from "next/navigation";
import { useEffect, useId, useState } from "react";
import { dateTimeSP } from "@/lib/format";
import type { DomainView } from "@/lib/domain/core";
import { Badge, Notice } from "../../blocks";
import s from "../../panel.module.css";
import { CopyField, Dialog, Live, useActionRunner } from "../../ui";
import { removeDomainAction, requestDomainAction, verifyDomainAction } from "../actions";

type View = Extract<DomainView, { enabled: true }>;
/** A página recarrega os dados do servidor com a conferência automática (que roda em segundo plano): a cada 30 s, só com a aba visível. */
const REFRESH_MS = 30_000;

function DnsRecord({ type, name, value }: { type: string; name: string; value: string }) {
  return (
    <div className={s.domRecord}>
      <span className={s.domRecordType}>{type}</span>
      <div className={s.domRecordFields}>
        <small>Nome</small>
        <CopyField text={name} label="Copiar nome" />
        <small>Valor</small>
        <CopyField text={value} label="Copiar valor" />
      </div>
    </div>
  );
}

export function DomainCard({ view, checkoutHost, slug }: { view: View; checkoutHost: string; slug: string }) {
  const id = useId();
  const run = useActionRunner();
  const router = useRouter();
  const [domain, setDomain] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const { active, pending } = view;
  const waiting = pending?.status === "waiting";

  // Reflete a conferência automática sem a pessoa precisar clicar (só leitura do banco: não consulta DNS daqui).
  useEffect(() => {
    if (!waiting) return;
    const h = window.setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, REFRESH_MS);
    return () => window.clearInterval(h);
  }, [waiting, router]);

  const request = () => {
    if (!domain.trim() || run.pending) return;
    void run.run(() => requestDomainAction({ domain }), { onOk: () => setDomain("") });
  };
  const platformAddress = `${slug}.${view.platformDomain}`;
  const missing = pending?.missing ?? [];
  const txtOk = pending ? pending.checkedAt !== null && !missing.some((m) => m === "txt_missing" || m === "txt_wrong") : false;
  const routeOk = pending ? pending.checkedAt !== null && !missing.includes("route_missing") : false;

  return (
    <section className={s.setCard} aria-label="Domínio do checkout">
      <div className={s.setBody}>
        <div className={s.setText}>
          <h3>Domínio do checkout</h3>
          <p>
            Use um endereço seu (ex.: <code className={s.mono}>checkout.minhaloja.com.br</code>) em vez de <code className={s.mono}>{platformAddress}</code>. Os links de
            download, descadastro e convite e o checkout passam a usar o novo endereço.
          </p>
        </div>

        <div className={s.domCurrent}>
          <div>
            <small>Endereço do checkout agora</small>
            <b>{active ? active.display : checkoutHost}</b>
          </div>
          {active ? (
            active.suspended ? (
              <Badge tone="danger">Prova perdida</Badge>
            ) : (
              <Badge tone={active.issuing ? "info" : "success"}>{active.issuing ? "Certificado em emissão" : "Ativo"}</Badge>
            )
          ) : (
            <Badge tone="neutral">Endereço da plataforma</Badge>
          )}
        </div>

        {active?.suspended ? (
          <div className={s.domPending} aria-live="polite">
            <p className={s.hint}>
              <b>Domínio suspenso.</b> Não encontramos mais a prova de que {active.display} é seu (o registro TXT abaixo) por mais de 3 dias. Enquanto isso, o checkout não abre nesse
              endereço e novos certificados não são emitidos; a loja continua em {platformAddress}. Se o domínio é seu, recrie o registro (e confira que o apontamento segue
              para a plataforma) e clique em Verificar agora: ele volta sozinho. Se não é mais seu, remova-o.
            </p>
            {active.txt ? <DnsRecord type="TXT" name={active.txt.name} value={active.txt.value} /> : null}
            <DnsRecord type={active.ip ? "A ou CNAME" : "CNAME"} name={active.domain} value={active.ip ? `${active.ip} ou ${active.cname}` : active.cname} />
            <div className={s.domActions}>
              <button type="button" className={`${s.btn} ${s.btnPrimary}`} disabled={run.pending} onClick={() => void run.run(() => verifyDomainAction("active"))}>
                {run.pending ? "Conferindo…" : "Verificar agora"}
              </button>
            </div>
          </div>
        ) : active?.proofFailing ? (
          <Notice tone="warning">
            Não encontramos a prova do domínio na última conferência. Por segurança, o código mudou: crie o registro TXT <code className={s.mono}>{active.txt?.name}</code> com o valor{" "}
            <code className={s.mono}>{active.txt?.value}</code> (o antigo não vale mais) e clique em Verificar agora. Se continuar faltando por mais de 3 dias, o domínio é suspenso.
          </Notice>
        ) : active && !active.inUse ? (
          <Notice tone="warning">
            A prova de que {active.display} é seu não foi confirmada nas últimas 18 horas. Enquanto isso, o checkout e os e-mails usam {platformAddress}; conferimos de novo
            sozinhos a cada poucas horas. Se não voltar, confira os registros de DNS e clique em Verificar agora.
          </Notice>
        ) : null}
        {active?.slugHostUnreachable ? (
          <Notice tone="warning">
            Os links de entrega e de descadastro usam o endereço da plataforma ({platformAddress}), que ainda não está atendido. Fale com o suporte da plataforma para
            ligá-lo: enquanto isso, esses links não abrem.
          </Notice>
        ) : null}
        {active?.issuing ? (
          <Notice tone="info">
            O certificado HTTPS é emitido no primeiro acesso, em alguns segundos. Abra{" "}
            <a href={`https://${active.domain}/`} target="_blank" rel="noreferrer">
              https://{active.display}
            </a>{" "}
            para concluir.
          </Notice>
        ) : null}
        {active && view.turnstile ? (
          <Notice tone="info">
            Se o checkout nesse endereço mostrar erro na verificação de segurança, avise a equipe da plataforma: o endereço precisa ser liberado no Turnstile da
            Cloudflare.
          </Notice>
        ) : null}

        {pending ? (
          <div className={s.domPending} aria-live="polite">
            <div className={s.domPendingHead}>
              <b>{pending.display}</b>
              {pending.status === "waiting" ? <Badge tone="warning">Aguardando DNS</Badge> : null}
              {pending.status === "expired" ? <Badge tone="danger">Prazo encerrado</Badge> : null}
              {pending.status === "taken" ? <Badge tone="danger">Já em uso por outra loja</Badge> : null}
            </div>
            {pending.status === "taken" ? (
              <p className={s.hint}>Este domínio foi ativado por outra loja enquanto o seu esperava. Cancele o pedido e use outro endereço.</p>
            ) : (
              <>
                <p className={s.hint}>
                  Crie os dois registros no DNS do domínio (onde você o comprou ou na Cloudflare). A propagação costuma levar poucos minutos e pode levar até
                  algumas horas.
                </p>
                <ol className={s.domSteps}>
                  <li>
                    <div className={s.domStepHead}>
                      <b>1. Prova de que o domínio é seu</b>
                      {pending.checkedAt ? <Badge tone={txtOk ? "success" : "warning"}>{txtOk ? "Conferido" : missing.includes("txt_wrong") ? "Valor diferente" : "Não encontrado"}</Badge> : null}
                    </div>
                    <DnsRecord type="TXT" name={pending.txt.name} value={pending.txt.value} />
                  </li>
                  <li>
                    <div className={s.domStepHead}>
                      <b>2. Apontar o domínio para a plataforma</b>
                      {pending.checkedAt ? <Badge tone={routeOk ? "success" : "warning"}>{routeOk ? "Conferido" : "Não encontrado"}</Badge> : null}
                    </div>
                    {pending.apex && pending.ip ? (
                      <>
                        <DnsRecord type="A" name={pending.domain} value={pending.ip} />
                        <p className={s.hint}>Domínio raiz não aceita CNAME na maioria dos provedores, por isso o registro é do tipo A.</p>
                      </>
                    ) : (
                      <DnsRecord type="CNAME" name={pending.domain} value={pending.cname} />
                    )}
                    {pending.apex && !pending.ip ? (
                      <p className={s.hint}>Domínio raiz não aceita CNAME na maioria dos provedores. Prefira um subdomínio, como checkout.</p>
                    ) : null}
                  </li>
                </ol>
                <Notice tone="warning">
                  Se o domínio está na Cloudflare, deixe o proxy <b>desligado</b> (nuvem cinza, “Somente DNS”) nesses registros: com a nuvem laranja a conferência não encontra o
                  apontamento e o certificado não é emitido.
                </Notice>
                {pending.checkedAt ? (
                  <p className={s.hint}>
                    Última conferência: {dateTimeSP(pending.checkedAt)}.
                    {missing.includes("dns_unavailable") ? " Não foi possível consultar o DNS agora; tentamos de novo sozinhos." : ""}
                  </p>
                ) : (
                  <p className={s.hint}>Ainda não conferimos. Clique em Verificar agora quando criar os registros.</p>
                )}
                {pending.status === "expired" ? (
                  <p className={s.hint}>A conferência automática parou em {dateTimeSP(pending.expiresAt)}. “Verificar agora” continua valendo, ou faça um novo pedido.</p>
                ) : (
                  <p className={s.hint}>Conferimos sozinhos a cada poucos minutos até {dateTimeSP(pending.expiresAt)}.</p>
                )}
              </>
            )}
            <div className={s.domActions}>
              {pending.status !== "taken" ? (
                <button type="button" className={`${s.btn} ${s.btnPrimary}`} disabled={run.pending} onClick={() => void run.run(() => verifyDomainAction("pending"))}>
                  {run.pending ? "Conferindo…" : "Verificar agora"}
                </button>
              ) : null}
              <button type="button" className={s.btn} disabled={run.pending} onClick={() => void run.run(() => removeDomainAction("pending"))}>
                Cancelar pedido
              </button>
            </div>
          </div>
        ) : (
          <div className={s.domForm}>
            <label className={s.domLabel} htmlFor={`${id}-dominio`}>
              {active ? "Trocar de domínio" : "Seu domínio"}
              <small>{active ? "O domínio atual continua ativo até o novo ser verificado." : "Um subdomínio, como checkout.minhaloja.com.br, é o mais simples."}</small>
            </label>
            <div className={s.domFormRow}>
              <input
                id={`${id}-dominio`}
                className={s.input}
                value={domain}
                maxLength={253}
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder="checkout.minhaloja.com.br"
                onChange={(e) => setDomain(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    request();
                  }
                }}
              />
              <button type="button" className={`${s.btn} ${s.btnPrimary}`} disabled={run.pending || !domain.trim()} onClick={request}>
                {run.pending ? "Pedindo…" : active ? "Trocar domínio" : "Usar este domínio"}
              </button>
            </div>
          </div>
        )}

        {active ? (
          <div className={s.domActions}>
            <button type="button" className={`${s.btn} ${s.btnDanger}`} disabled={run.pending} onClick={() => setConfirmRemove(true)}>
              Remover domínio
            </button>
          </div>
        ) : null}
        <Live msg={confirmRemove ? null : run.msg} />
      </div>

      <Dialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        tone="danger"
        title={`Remover ${active?.display ?? "o domínio"}?`}
        footer={
          <>
            <button type="button" className={s.btn} onClick={() => setConfirmRemove(false)} data-autofocus>
              Cancelar
            </button>
            <button
              type="button"
              className={`${s.btn} ${s.btnDanger}`}
              disabled={run.pending}
              onClick={async () => {
                const r = await run.run(() => removeDomainAction("active"));
                if (r.ok) setConfirmRemove(false);
              }}
            >
              {run.pending ? "Removendo…" : "Remover"}
            </button>
          </>
        }
      >
        <p>
          O checkout deixa de abrir em {active?.display}. Links já enviados por e-mail (download, descadastro, convite) e páginas de pedido nesse endereço param de
          funcionar. A loja continua em {platformAddress}.
        </p>
        {run.msg?.tone === "error" ? <Live msg={run.msg} /> : null}
      </Dialog>
    </section>
  );
}
