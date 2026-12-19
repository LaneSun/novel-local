// Synchronous zero-flash theme bootstrap served from 'self' (strict CSP: zero inline scripts).
(function () {
  var THEME_BG = {
    "cool-white": "#FFFFFF",
    "cool-slate": "#F1F3F6",
    "warm-paper": "#F8F6F1",
    "sage-mist": "#ECF1EE",
    "slate-dark": "#141619",
    "oled-black": "#000000",
  };
  var theme = "cool-white";
  try {
    var raw = localStorage.getItem("novel:prefs:v1");
    if (raw) {
      var parsed = JSON.parse(raw);
      var p = parsed && parsed.readerPrefs ? parsed.readerPrefs : parsed;
      if (p && p.followThemeSitewide !== false && p.theme && THEME_BG[p.theme]) {
        theme = p.theme;
      }
    }
  } catch (_) {}
  document.documentElement.dataset.theme = theme;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", THEME_BG[theme] || "#FFFFFF");
})();
