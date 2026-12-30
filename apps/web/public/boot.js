// BOS-4808: recover when the entry script or stylesheet fails to load while the page is still empty
// (for example, HTML fetched just before a blue/green swap and its hashed script just after).
// Loaded as an external file before the main script so strict CSP (script-src 'self', style-src 'self') holds.
// Uses its own sessionStorage key (separate from lazy-page.tsx's bossman-chunk-reload).
(function () {
  var KEY = "bossman-boot-reload";
  var WINDOW_MS = 60000;
  var RETRY_MS = 15000;
  var MESSAGE = "This page could not load. Trying again in 15 seconds.";
  var handled = false;

  function isEmpty() {
    var root = document.getElementById("root");
    return !root || root.childNodes.length === 0;
  }

  function isBootAsset(el) {
    if (!el || !el.tagName) return false;
    var tag = el.tagName.toUpperCase();
    if (tag === "SCRIPT") return true;
    if (tag === "LINK") {
      var rel = (el.rel || "").toLowerCase();
      return rel === "stylesheet" || rel === "modulepreload";
    }
    return false;
  }

  function showMessage() {
    if (!isEmpty()) return;
    var target = document.getElementById("root") || document.body;
    if (!target) return;
    var main = document.createElement("main");
    var p = document.createElement("p");
    p.setAttribute("role", "alert");
    p.textContent = MESSAGE;
    main.appendChild(p);
    target.appendChild(main);
  }

  function onAssetError(event) {
    if (handled) return;
    if (!isBootAsset(event.target) || !isEmpty()) return;
    handled = true;

    var now = Date.now();
    var recent = false;
    try {
      var at = Number(sessionStorage.getItem(KEY) || 0);
      recent = at > 0 && now - at < WINDOW_MS;
      sessionStorage.setItem(KEY, String(now));
    } catch (_) {
      recent = true;
    }

    if (!recent) {
      location.reload();
      return;
    }

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", showMessage, { once: true });
    } else {
      showMessage();
    }
    window.setTimeout(function () {
      if (isEmpty() || document.querySelector("#root main p[role='alert']")) {
        location.reload();
      }
    }, RETRY_MS);
  }

  window.addEventListener("error", onAssetError, true);
})();
