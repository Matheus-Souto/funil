// Loja da aba do painel, na primeira carga da página: roda no parse do HTML (script de mesma origem, síncrono), antes
// da hidratação, para que um `fetch` feito logo depois do carregamento já leve a loja em que a tela foi renderizada.
// Mesma lógica e mesmos nomes de `installTabStoreFetch` (src/lib/auth/tab-store.ts), que o componente `TabStore` usa nas
// renderizações seguintes (inclusive numa navegação no navegador, quando um <script> inserido pelo React não roda).
// A loja vem do atributo `data-loja` deste <script>; só é comparada pelo servidor com a loja da sessão.
(function () {
  var script = document.currentScript;
  var store = script && script.getAttribute("data-loja");
  if (store) window.__funilLoja = store;
  if (window.__funilFetch) return;
  window.__funilFetch = true;
  var original = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var current = window.__funilLoja;
    try {
      var url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (typeof current !== "string" || !current || new URL(url, location.href).origin !== location.origin) return original(input, init);
    } catch {
      return original(input, init);
    }
    var headers = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined));
    headers.set("x-funil-loja", current);
    return original(input, Object.assign({}, init, { headers: headers }));
  };
})();
