"use client";

// Peças animadas do checkout de app (opção A): números com odômetro (cada dígito rola numa fita 0-9) e o seletor de
// período com o indicador que desliza até a opção escolhida. Com `prefers-reduced-motion`, nada rola nem desliza
// (CSS em app-checkout.module.css). O leitor de tela lê o valor inteiro (texto escondido); as fitas ficam ocultas a ele.
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import a from "./app-checkout.module.css";

const DIGITS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];

/** Valor com odômetro: os dígitos rolam até o novo valor; vírgula, ponto e "R$" ficam parados. */
export function Odometer({ value, className }: { value: string; className?: string }) {
  const chars = [...value];
  return (
    <span className={`${a.odo} ${className ?? ""}`}>
      <span className={a.srOnly}>{value}</span>
      {chars.map((c, i) => {
        // Chave pela posição a partir da direita: R$ 99,00 → R$ 100,00 mantém as casas dos centavos no lugar.
        const key = `${chars.length - i}`;
        if (!/\d/.test(c)) {
          return (
            <span key={`c${key}`} className={a.odoChar} aria-hidden="true">
              {c === " " ? " " : c}
            </span>
          );
        }
        return (
          <span key={`d${key}`} className={a.odoDigit} aria-hidden="true">
            <span className={a.odoReel} style={{ transform: `translateY(-${Number(c)}em)` }}>
              {DIGITS.map((d) => (
                <span key={d}>{d}</span>
              ))}
            </span>
          </span>
        );
      })}
    </span>
  );
}

export interface PeriodOption {
  value: string;
  label: string;
  badge?: string;
}

/** Seletor de período (Mensal/Anual) com o indicador que desliza. Setas trocam a opção, como num grupo de rádio. */
export function PeriodToggle({ options, value, onChange, label }: { options: PeriodOption[]; value: string; onChange: (v: string) => void; label: string }) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [ind, setInd] = useState<{ left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const el = refs.current[value];
    if (el) setInd({ left: el.offsetLeft, width: el.offsetWidth });
  }, [value, options.length]);
  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const i = options.findIndex((o) => o.value === value);
    const next = options[(i + (e.key === "ArrowRight" ? 1 : options.length - 1)) % options.length]!;
    onChange(next.value);
    refs.current[next.value]?.focus();
  }
  return (
    <div className={a.period} role="radiogroup" aria-label={label} onKeyDown={onKey}>
      <span className={a.periodInd} aria-hidden="true" style={ind ? { width: ind.width, transform: `translateX(${ind.left}px)` } : { opacity: 0 }} />
      {options.map((o) => (
        <button
          key={o.value}
          ref={(el) => {
            refs.current[o.value] = el;
          }}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          className={a.periodBtn}
          onClick={() => onChange(o.value)}
        >
          {o.label}
          {o.badge ? <span className={a.periodBadge}>{o.badge}</span> : null}
        </button>
      ))}
    </div>
  );
}
