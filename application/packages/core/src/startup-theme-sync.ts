export const STARTUP_THEME_SYNC_SCRIPT = `(function () {
  try {
    var doc = document;
    var root = doc.documentElement;
    if (!root) return;

    var stored = null;
    try {
      stored = window.localStorage && window.localStorage.getItem("morphz:appearance-hint");
    } catch (e) {}

    var systemDark = Boolean(
      window.matchMedia &&
        window.matchMedia("(prefers-color-scheme: dark)").matches
    );
    var forceWelcomeDark = Boolean(
      window.morphzDesktop &&
        window.morphzDesktop.cloud &&
        window.morphzDesktop.cloud.initialWelcomePending
    );
    var theme = forceWelcomeDark
      ? "dark"
      : stored === "dark"
        ? "dark"
        : stored === "light"
          ? "light"
          : systemDark
            ? "dark"
            : "light";
    var color = theme === "dark" ? "#000000" : "#f3f6fa";

    if (root.dataset && root.dataset.startupPaint === "splash") {
      root.dataset.splashTheme = theme;
    }

    if (root.style) {
      root.style.colorScheme = theme;
      if (typeof root.style.setProperty === "function") {
        root.style.setProperty("--studio-browser-chrome", color);
      }
      if (!root.dataset || root.dataset.nativeMaterial !== "sidebar") {
        root.style.backgroundColor = color;
      }
    }

    var head = doc.head;
    if (head) {
      var schemeMeta = doc.querySelector('meta[name="color-scheme"]');
      if (!schemeMeta) {
        schemeMeta = doc.createElement("meta");
        schemeMeta.name = "color-scheme";
        head.appendChild(schemeMeta);
      }
      if (schemeMeta.content !== theme) {
        schemeMeta.content = theme;
      }

      var themeMeta = null;
      if (typeof doc.querySelectorAll === "function") {
        var metas = doc.querySelectorAll('meta[name="theme-color"]');
        themeMeta = metas[0] || null;
        for (var i = metas.length - 1; i >= 1; i--) {
          if (metas[i] && metas[i].parentNode) {
            metas[i].parentNode.removeChild(metas[i]);
          }
        }
      } else {
        themeMeta = doc.querySelector('meta[name="theme-color"]');
      }
      if (!themeMeta) {
        themeMeta = doc.createElement("meta");
        themeMeta.name = "theme-color";
        head.appendChild(themeMeta);
      }
      if (typeof themeMeta.removeAttribute === "function") {
        themeMeta.removeAttribute("media");
      }
      if (themeMeta.content !== color) {
        themeMeta.content = color;
      }
    }

    var vv = window.visualViewport;
    if (
      window.innerWidth <= 560 &&
      vv &&
      (vv.scale || 1) <= 1.05 &&
      root.style &&
      typeof root.style.setProperty === "function"
    ) {
      root.style.setProperty("--visual-viewport-height", Math.round(vv.height) + "px");
      root.style.setProperty(
        "--visual-viewport-offset-top",
        Math.max(0, Math.round(vv.offsetTop)) + "px"
      );
    }
  } catch (e) {}
})();
`;

export const STARTUP_THEME_SYNC_CSP_HASH =
  "sha256-plykJ3PLZk9V6oGqB9edp8223ymRPQ/GxofBUlTVj0k=";
