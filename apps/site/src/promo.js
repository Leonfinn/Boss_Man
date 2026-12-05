// The home page's promo video (BOS-3693). The loop autoplays muted by itself; this script only does what autoplay and
// CSS cannot do alone:
//  - the full video with sound replaces the loop when someone asks for it, so it downloads only then (preload="none"),
//    and gets focus so a keyboard or screen-reader user lands on its controls;
//  - a browser that prefers less motion starts no animation: it keeps the still and the play button, which starts the
//    muted loop (or, once the person asked for it, the full video plays on its own).
(function () {
  document.addEventListener("DOMContentLoaded", function () {
    var figure = document.querySelector(".promo");
    if (!figure) return;
    var loop = figure.querySelector(".promo-loop");
    var still = figure.querySelector(".promo-still");
    var full = figure.querySelector(".promo-full");
    var play = figure.querySelector(".promo-play");
    var watch = figure.querySelector(".promo-watch");
    if (!loop || !full || !watch) return;

    var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    function showFull() {
      loop.hidden = true;
      if (still) still.hidden = true;
      if (play) play.hidden = true;
      full.hidden = false;
      watch.hidden = true;
      full.focus();
      var started = full.play();
      if (started && started.catch) started.catch(function () {});
    }

    function showLoop() {
      if (play) play.hidden = true;
      if (still) still.hidden = true;
      loop.hidden = false;
      var started = loop.play();
      if (started && started.catch) started.catch(function () {});
    }

    watch.addEventListener("click", showFull);
    if (play) play.addEventListener("click", showLoop);

    if (reduced) {
      // No autoplay at all: the still and its play button stand in until the person asks for the loop.
      loop.pause();
      loop.hidden = true;
      if (still) still.hidden = false;
      if (play) play.hidden = false;
    } else if (still) {
      // The loop is playing (or about to): the still is only a fallback for a browser that shows no video at all.
      still.hidden = true;
    }
  });
})();
