// The home page's promo video (BOS-3693). The loop autoplays muted by itself; this script only does what autoplay and
// CSS cannot do alone:
//  - the full video replaces the loop when someone asks for it, so it downloads only then (preload="none"),
//    and gets focus so a keyboard or screen-reader user lands on its controls;
//  - a browser that prefers less motion starts no animation: it keeps the still and the play button, which starts the
//    muted loop (or, once the person asked for it, the full video plays on its own);
//  - anyone can stop the moving loop (WCAG 2.2.2, BOS-3783): a visible Pause/Play button beside it, whose state is
//    announced, stops the loop and takes over its label. When the loop is stopped, the play button holds focus; the
//    loop carries role="img" so screen readers read it as the labelled content it is, not as an unlabelled video.
(function () {
  document.addEventListener("DOMContentLoaded", function () {
    var figure = document.querySelector(".promo");
    if (!figure) return;
    var loop = figure.querySelector(".promo-loop");
    var still = figure.querySelector(".promo-still");
    var full = figure.querySelector(".promo-full");
    var play = figure.querySelector(".promo-play");
    var watch = figure.querySelector(".promo-watch");
    var pause = figure.querySelector(".promo-pause");
    if (!loop || !full || !watch) return;

    var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    // The loop has to be a picture to a screen reader: a bare <video> with no controls is announced as an unlabelled
    // "video" and its aria-label is lost under Chromium/axe's media role.
    loop.setAttribute("role", "img");

    function start(video) {
      var started = video.play();
      if (started && started.catch) started.catch(function () {});
    }

    // The button's job; publish it on aria-pressed so the state change is announced (a switch: pressed = playing).
    function setPaused(paused) {
      if (!pause) return;
      pause.setAttribute("aria-pressed", paused ? "true" : "false");
      pause.setAttribute("aria-label", paused ? "Play the silent loop" : "Pause the silent loop");
      pause.title = paused ? "Play" : "Pause";
    }

    function showFull() {
      loop.hidden = true;
      if (still) still.hidden = true;
      if (play) play.hidden = true;
      if (pause) pause.hidden = true;
      full.hidden = false;
      watch.hidden = true;
      full.focus();
      start(full);
    }

    function showLoop() {
      if (play) play.hidden = true;
      if (still) still.hidden = true;
      loop.hidden = false;
      if (pause) pause.hidden = false;
      setPaused(false);
      start(loop);
      // The Play button just hid itself: move the keyboard user to the control that now has the job.
      if (pause) pause.focus();
    }

    function toggleLoop() {
      if (!pause) return;
      if (loop.hidden) {
        showLoop();
        return;
      }
      if (loop.paused) {
        setPaused(false);
        start(loop);
        return;
      }
      loop.pause();
      setPaused(true);
      // Stopped again: the loop drops back to the still, and the Play button in the still is what holds focus.
      if (still) still.hidden = false;
      if (play) play.hidden = false;
      play.focus();
    }

    watch.addEventListener("click", showFull);
    if (play) play.addEventListener("click", showLoop);
    if (pause) pause.addEventListener("click", toggleLoop);

    setPaused(false);

    if (reduced) {
      // No autoplay at all: the still and its play button stand in until the person asks for the loop. The pause
      // control only appears once the loop is actually moving (showLoop reveals it).
      loop.pause();
      loop.hidden = true;
      if (pause) pause.hidden = true;
      if (still) still.hidden = false;
      if (play) play.hidden = false;
    } else if (still) {
      // The loop is playing (or about to): the still is only a fallback for a browser that shows no video at all.
      still.hidden = true;
    }
  });
})();
