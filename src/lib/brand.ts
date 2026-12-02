// Cor da loja no checkout (T01 do design): a loja escolhe uma cor e o sistema deriva as variáveis `--color-brand*`
// com contraste AA garantido. Calculado no servidor e aplicado como estilo inline no contêiner da página.
//   --color-brand         a cor escolhida
//   --color-on-brand      texto sobre a marca: branco, tinta ou preto, o primeiro com contraste ≥ 4,5:1
//   --color-brand-hover   a cor 8 pontos de luminosidade (HSL) mais longe do texto da marca, com ≥ 4,5:1 contra ele
//   --color-brand-soft    12% da cor sobre branco (fundo de seleção)
//   --color-brand-strong  a cor escurecida até 4,5:1 sobre o soft (e, portanto, sobre branco): texto, ícones, bordas
// Os pares texto/fundo garantidos estão listados em tests/brand.test.ts.

export type BrandVars = {
  "--color-brand": string;
  "--color-brand-hover": string;
  "--color-brand-soft": string;
  "--color-on-brand": string;
  "--color-brand-strong": string;
};

/** Padrão da plataforma (o lima do painel; tokens `--color-primary*`). Igual a brandVars("#9BE86A"). */
export const DEFAULT_BRAND: BrandVars = {
  "--color-brand": "#9BE86A",
  "--color-brand-hover": "#B3ED8D",
  "--color-brand-soft": "#F3FCED",
  "--color-on-brand": "#15201B",
  "--color-brand-strong": "#3E8114",
};

const WHITE = "#FFFFFF";
const INK = "#15201B";
const BLACK = "#000000";
const AA = 4.5;

type Rgb = [number, number, number];

function parseHex(hex: string): Rgb | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const toHex = (c: Rgb) => `#${c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("")}`.toUpperCase();

function luminance([r, g, b]: Rgb): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Razão de contraste WCAG entre duas cores #RRGGBB. */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(parseHex(a)!);
  const lb = luminance(parseHex(b)!);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function toHsl([r, g, b]: Rgb): [number, number, number] {
  const [rr, gg, bb] = [r / 255, g / 255, b / 255];
  const max = Math.max(rr, gg, bb);
  const min = Math.min(rr, gg, bb);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l * 100];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === rr ? (gg - bb) / d + (gg < bb ? 6 : 0) : max === gg ? (bb - rr) / d + 2 : (rr - gg) / d + 4;
  return [h * 60, s * 100, l * 100];
}

function fromHsl(h: number, s: number, l: number): Rgb {
  const ss = s / 100;
  const ll = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = ss * Math.min(ll, 1 - ll);
  const f = (n: number) => ll - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

/** Variáveis da marca para a cor `hex` (#RRGGBB); `null` ou inválida -> padrão da plataforma. */
export function brandVars(hex: string | null | undefined): BrandVars {
  const rgb = hex ? parseHex(hex) : null;
  if (!rgb) return DEFAULT_BRAND;
  const brand = toHex(rgb);
  const [h, s, l] = toHsl(rgb);
  const onBrand = [WHITE, INK, BLACK].find((c) => contrastRatio(c, brand) >= AA) ?? BLACK;
  const soft = toHex(rgb.map((v) => 255 + (v - 255) * 0.12) as Rgb);
  // Hover: 8 pontos de luminosidade no sentido que AUMENTA o contraste com o texto da marca (mais escuro com texto
  // branco, mais claro com texto escuro) e continua até 4,5:1 (o arredondamento HSL pode perder um pouco).
  const dir = onBrand === WHITE ? -1 : 1;
  let hl = Math.min(100, Math.max(0, l + 8 * dir));
  let hover = toHex(fromHsl(h, s, hl));
  while (contrastRatio(onBrand, hover) < AA && hl > 0 && hl < 100) {
    hl = Math.min(100, Math.max(0, hl + dir));
    hover = toHex(fromHsl(h, s, hl));
  }
  // Strong: escurece até 4,5:1 sobre o fundo suave da marca (o pior fundo em que aparece; branco é mais claro).
  let strong = brand;
  for (let ll = l; contrastRatio(strong, soft) < AA && ll > 0; ) {
    ll = Math.max(0, ll - 1);
    strong = toHex(fromHsl(h, s, ll));
  }
  return {
    "--color-brand": brand,
    "--color-brand-hover": hover,
    "--color-brand-soft": soft,
    "--color-on-brand": onBrand,
    "--color-brand-strong": strong,
  };
}

/** Fundo do checkout escuro (o `--color-bg` do tema escuro em buyer.module.css). */
export const DARK_BG = "#0C0E0D";

/**
 * Variáveis da marca para o tema do checkout. No escuro, a cor e o texto sobre ela são os mesmos; o fundo suave vira a
 * cor misturada ao fundo escuro (18%) e o "forte" (texto e links na cor da loja) CLAREIA até 4,5:1 sobre esse fundo.
 */
export function brandVarsFor(hex: string | null | undefined, theme: "light" | "dark"): BrandVars {
  const light = brandVars(hex);
  if (theme === "light") return light;
  const brand = parseHex(light["--color-brand"])!;
  const bg = parseHex(DARK_BG)!;
  const soft = toHex(bg.map((v, i) => v + (brand[i]! - v) * 0.18) as Rgb);
  const [h, s, l] = toHsl(brand);
  let strong = light["--color-brand"];
  for (let ll = l; contrastRatio(strong, soft) < AA && ll < 100; ) {
    ll = Math.min(100, ll + 1);
    strong = toHex(fromHsl(h, s, ll));
  }
  return { ...light, "--color-brand-soft": soft, "--color-brand-strong": strong };
}
