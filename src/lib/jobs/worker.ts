import { log } from "@/lib/log";
import { runDueJobs, scheduleOnce } from "@/lib/jobs";
import { PCI_MONITOR_EVERY_MS } from "@/lib/security/page-monitor";
import { getHandlers } from "./handlers";

export const WORKER_INTERVAL_MS = 2000;
export const EXPIRE_EVERY_MS = 5 * 60 * 1000;
/** Varredura das cópias carimbadas: uma por dia (agendada para daqui a 24 h sempre que não houver outra na fila). */
export const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;
/** Varredura da fila de aprovação e dos links de upload do MCP: uma por hora. */
export const SWEEP_MCP_EVERY_MS = 60 * 60 * 1000;
/** Retenção dos contatos de checkout abandonado (30 dias): uma varredura por hora, como o sweep_mcp. */
export const SWEEP_LEADS_EVERY_MS = SWEEP_MCP_EVERY_MS;
/** Reconciliação periódica de cobranças Pix pendentes de assinaturas ativas: uma por hora. */
export const RECONCILE_SUBSCRIPTION_PIX_EVERY_MS = SWEEP_MCP_EVERY_MS;

/** Quando agendar o sweep_leads: ao subir o worker, já (nada vencido espera uma hora); depois, de hora em hora. */
export function sweepLeadsRunAt(startup: boolean, nowMs: number = Date.now()): Date {
  return new Date(startup ? nowMs : nowMs + SWEEP_LEADS_EVERY_MS);
}

/**
 * Liga o worker (intervalo de 2 s) e os agendamentos (expire_orders e recovery_scan a cada 5 min, sweep_watermarks e sweep_app_trials diários, sweep_mcp e
 * sweep_leads de hora em hora (o sweep_leads, o primeiro já ao subir), pci_page_monitor semanal). Devolve a função de parada.
 */
export function startWorker(): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await runDueJobs(getHandlers());
    } catch (e) {
      log.error("worker de jobs falhou", { error: e });
    } finally {
      busy = false;
    }
  };
  const schedule = (startup = false) => {
    void scheduleOnce("expire_orders").catch((e: unknown) => log.error("falha ao agendar expire_orders", { error: e }));
    // Domínio próprio pendente: reconfere o DNS (lojas sem pedido pendente não custam nada).
    void scheduleOnce("domain_recheck").catch((e: unknown) => log.error("falha ao agendar domain_recheck", { error: e }));
    // Recuperação de vendas por e-mail: mesma cadência do expire_orders (lojas sem a recuperação ligada não custam nada).
    void scheduleOnce("recovery_scan").catch((e: unknown) => log.error("falha ao agendar recovery_scan", { error: e }));
    void scheduleOnce("sweep_watermarks", new Date(Date.now() + SWEEP_EVERY_MS)).catch((e: unknown) =>
      log.error("falha ao agendar sweep_watermarks", { error: e }),
    );
    void scheduleOnce("sweep_mcp", new Date(Date.now() + SWEEP_MCP_EVERY_MS)).catch((e: unknown) =>
      log.error("falha ao agendar sweep_mcp", { error: e }),
    );
    void scheduleOnce("sweep_leads", sweepLeadsRunAt(startup)).catch((e: unknown) =>
      log.error("falha ao agendar sweep_leads", { error: e }),
    );
    // Retenção dos testes do app (ip e user agent em 7 dias, teste sem pagamento em 180): uma vez por dia.
    void scheduleOnce("sweep_app_trials", new Date(Date.now() + SWEEP_EVERY_MS)).catch((e: unknown) =>
      log.error("falha ao agendar sweep_app_trials", { error: e }),
    );
    // Assinaturas Pix ativas: reconcilia cobranças PENDING perdidas (caso PAYMENT_CREATED falhe ou ainda não esteja ativo).
    void scheduleOnce("app_subscription_reconcile_pix", new Date(Date.now() + RECONCILE_SUBSCRIPTION_PIX_EVERY_MS)).catch((e: unknown) =>
      log.error("falha ao agendar app_subscription_reconcile_pix", { error: e }),
    );
    // PCI DSS 11.6.1: cabeçalhos e scripts das páginas de pagamento conferidos em produção, toda semana.
    void scheduleOnce("pci_page_monitor", new Date(Date.now() + PCI_MONITOR_EVERY_MS)).catch((e: unknown) =>
      log.error("falha ao agendar pci_page_monitor", { error: e }),
    );
  };
  schedule(true);
  // Uma vez por subida: número de páginas dos produtos anteriores à coluna page_count (idempotente; sem nulos, só lê).
  void scheduleOnce("backfill_page_count").catch((e: unknown) => log.error("falha ao agendar backfill_page_count", { error: e }));
  const a = setInterval(() => void tick(), WORKER_INTERVAL_MS);
  const b = setInterval(() => void schedule(), EXPIRE_EVERY_MS);
  a.unref();
  b.unref();
  return () => {
    clearInterval(a);
    clearInterval(b);
  };
}
