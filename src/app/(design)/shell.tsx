// Moldura das páginas do comprador: cor da loja (contraste AA), Cabeçalho da loja, rodapé e Selos de confiança.
import type { CSSProperties, ReactNode } from "react";
import { brandVarsFor } from "@/lib/brand";
import s from "./buyer.module.css";
import { Icon } from "./icons";

/**
 * `theme`: tema do checkout da loja (claro ou escuro). `embed`: checkout embutido no app (iframe): sem cabeçalho nem
 * rodapé da loja, altura do conteúdo (o app ajusta o iframe pelo `postMessage` de altura).
 */
export function BuyerShell({
  storeName,
  brandColor,
  theme = "light",
  embed = false,
  children,
}: {
  storeName: string;
  brandColor: string | null;
  theme?: "light" | "dark";
  embed?: boolean;
  children: ReactNode;
}) {
  if (embed) {
    return (
      <div className={s.page} data-theme={theme} data-embed="true" style={brandVarsFor(brandColor, theme) as CSSProperties}>
        {children}
      </div>
    );
  }
  return (
    <div className={s.page} data-theme={theme} style={brandVarsFor(brandColor, theme) as CSSProperties}>
      <header className={s.header}>
        <div className={s.headerInner}>
          <span className={s.storeName}>{storeName}</span>
          <span className={s.secure}>
            <Icon name="lock" size={15} />
            Pagamento seguro
          </span>
        </div>
      </header>
      {children}
      <footer className={s.footer}>
        <p>
          Vendido por <b>{storeName}</b>
        </p>
        <p>Checkout processado pelo Funil</p>
      </footer>
    </div>
  );
}

/** `app`: oferta de app (o acesso é liberado no app, não por e-mail). */
export function TrustSeals({ app = false }: { app?: boolean }) {
  return (
    <ul className={s.seals}>
      <li>
        <Icon name="shield-check" size={20} />
        <span>Pagamento protegido</span>
      </li>
      <li>
        <Icon name={app ? "smartphone" : "mail-check"} size={20} />
        <span>{app ? "Acesso liberado no app" : "Acesso enviado por e-mail"}</span>
      </li>
      <li>
        <Icon name="rotate-ccw" size={20} />
        <span>7 dias de garantia</span>
      </li>
    </ul>
  );
}
