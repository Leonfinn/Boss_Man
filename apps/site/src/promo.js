// The home page's promo video (BOS-3693). The loop autoplays muted by itself; this script only does what autoplay and
// CSS cannot do alone:
//  - the full video replaces the loop when someone asks for it, so it downloads only then (preload="none"),
//    and gets focus so a keyboard or screen-reader user lands on its controls;
//  - a browser that prefers less motion starts no animation: it keeps the still and the play button, which starts the
//    muted loop (or, once the person asked for it, the full video plays on its own);
//  - anyone can stop the moving loop (WCAG 2.2.2, BOS-3783): a visible Pause/Play button beside it. One pattern only
//    (BOS-3783 review): its visible text changes between "Pause" and "Play", and that text is its accessible name, so
//    "click Pause" by voice matches what is on screen and there is no second aria-pressed state to contradict it.
//    The button ships hidden in the HTML and is only revealed here: without JavaScript there is nothing to stop, so
//    it must not appear. The loop carries role="img" so screen readers read it as the labelled content it is, not as an
//    unlabelled video. When the loop is stopped the pause button keeps focus; when the reduced-motion Play button
//    starts the loop it hands focus to that pause button.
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
    var pauseText = pause && pause.querySelector(".promo-pause-text");
    if (!loop || !full || !watch || !pause || !pauseText) return;

    var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    // The loop has to be a picture to a screen reader: a bare <video> with no controls is announced as an unlabelled
    // "video" and its aria-label is lost under Chromium/axe's media role.
    loop.setAttribute("role", "img");

    function start(video) {
      var started = video.play();
      if (started && started.catch) started.catch(function () {});
    }

    // One control does both jobs. Its visible text is its accessible name (no aria-label, no aria-pressed), so the
    // words on screen, by voice and to a screen reader are always the same: "Pause" while it plays, "Play" while it
    // stops. data-paused only drives the icon in CSS.
    function setPaused(paused) {
      pauseText.textContent = paused ? "Play" : "Pause";
      if (paused) pause.setAttribute("data-paused", "true");
      else pause.removeAttribute("data-paused");
      pause.setAttribute("aria-label", paused ? "Play the silent loop" : "Pause the silent loop");
    }

    function showFull() {
      loop.hidden = true;
      if (still) still.hidden = true;
      if (play) play.hidden = true;
      pause.hidden = true;
      full.hidden = false;
      watch.hidden = true;
      full.focus();
      start(full);
    }

    // The button always tells the loop's real state: refresh() reads loop.paused rather than guessing "playing" after
    // asking the loop to start, so a browser that refuses to play (a codec it cannot decode) leaves the button on
    // "Play" instead of a false "Pause".
    function refresh() {
      setPaused(loop.paused || loop.ended);
    }

    function showLoop() {
      if (play) play.hidden = true;
      if (still) still.hidden = true;
      loop.hidden = false;
      pause.hidden = false;
      start(loop);
      refresh();
      // The Play button just hid itself: move the keyboard user to the control that now has the job.
      pause.focus();
    }

    function toggleLoop() {
      // One control does both jobs: it stops the loop in place and starts it again, so focus never leaves it.
      if (loop.paused || loop.ended) {
        start(loop);
        refresh();
        return;
      }
      loop.pause();
      refresh();
    }

    watch.addEventListener("click", showFull);
    if (play) play.addEventListener("click", showLoop);
    pause.addEventListener("click", toggleLoop);

    // The controlled element's state drives the button marker, not a hand-set flag: it announces what actually
    // happens (a codec that cannot play leaves the loop paused, and the button says "Play").
    loop.addEventListener("play", function () {
      setPaused(false);
    });
    loop.addEventListener("pause", function () {
      setPaused(true);
    });

    refresh();

    if (reduced) {
      // No autoplay at all: the still and its play button stand in until the person asks for the loop. The pause
      // control only appears once the loop is actually moving (showLoop reveals it).
      loop.pause();
      loop.hidden = true;
      pause.hidden = true;
      if (still) still.hidden = false;
      if (play) play.hidden = false;
    } else {
      // The loop plays by itself: show its pause control, and the still only as a fallback for a browser that shows
      // no video at all.
      pause.hidden = false;
      if (still) still.hidden = true;
      // Some browsers refuse autoplay of a muted loop in some conditions; the button above it starts it then.
      refresh();
    }
  });
})();
