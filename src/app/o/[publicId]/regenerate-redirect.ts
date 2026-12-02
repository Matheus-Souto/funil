// Destino do redirecionamento de `regeneratePixAction` (puro, para testar): preserva `embed=1` em sessão embutida.

export function regeneratePixRedirectPath(publicId: string, opts: { embed: boolean; pix?: "limite" | "erro" }): string {
  const q = new URLSearchParams();
  if (opts.embed) q.set("embed", "1");
  if (opts.pix) q.set("pix", opts.pix);
  const qs = q.toString();
  return `/o/${encodeURIComponent(publicId)}${qs ? `?${qs}` : ""}`;
}
