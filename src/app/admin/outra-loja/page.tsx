import Link from "next/link";
import { PIcon } from "../icons";
import s from "../panel.module.css";
import { Reload } from "./reload";

export const dynamic = "force-dynamic";
export const metadata = { title: "Loja trocada" };

// Fora do grupo (panel), de propósito: uma aba que navegou depois de a pessoa trocar de loja em outra aba (o layout do
// painel não é renderizado de novo numa navegação, e a sidebar ainda seria da loja anterior) passa por aqui e recarrega
// inteira, já na loja da sessão (ver `requirePanelActor`).
export default function OtherStorePage() {
  return (
    <div className={`${s.root} ${s.auth}`}>
      <main className={s.authBody}>
        <div className={s.banner} data-tone="info" role="status">
          <PIcon name="circle-alert" />
          <div>
            Você trocou de loja em outra aba. <Link href="/admin">Abrir o painel da loja atual</Link>.
          </div>
        </div>
        <Reload />
      </main>
    </div>
  );
}
