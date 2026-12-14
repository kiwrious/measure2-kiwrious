/* ============================================================
   Welcome-screen teaser video
   - Sits beside the "Plug in / Connect" card, the same height as it.
   - Virtually cropped to the app window inside the 1920×1080 teaser
     (see styles/teaser.css); the file itself is not cropped.
   - Starts paused under frosted glass with a centre play button. While it
     plays, the start card is frosted instead; clicking the card pauses the
     video and uncovers it. No glass in full screen.
   ============================================================ */

const RATIO = 16 / 9;             // the cropped app window (1600×900) is still 16:9
const STACK_QUERY = '(max-width: 1000px)'; // keep in sync with styles/teaser.css

const ICONS = {
  play: '<path d="M8 5v14l11-7z"/>',
  pause: '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>',
  volOn: '<path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>',
  volOff: '<path d="M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.8 8.8 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z"/>',
  full: '<path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/>',
  fullExit: '<path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/>',
};
const svg = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

export function initTeaser() {
  const root = document.getElementById('teaser');
  const card = document.getElementById('welcome-start');
  if (!root) return;
  const media = root.parentElement;
  const frame = root.querySelector('.teaser__frame');
  const crop = root.querySelector('.teaser__crop');
  const video = root.querySelector('video');
  const glass = root.querySelector('.teaser__glass');
  const bigPlay = root.querySelector('.teaser__play');
  const btnPlay = root.querySelector('[data-teaser="play"]');
  const btnMute = root.querySelector('[data-teaser="mute"]');
  const btnFull = root.querySelector('[data-teaser="full"]');
  const cardGlass = card && card.querySelector('.card-glass');
  const stack = window.matchMedia(STACK_QUERY);

  // The box takes the full height of its cell (= the start card) and is
  // 16:9 wide, or the cell's width if that is narrower.
  const fit = () => {
    if (stack.matches) {
      root.style.width = '';
      root.style.height = '';
      return;
    }
    const h = media.clientHeight;
    root.style.width = `${Math.min(media.clientWidth, h * RATIO)}px`;
    root.style.height = `${h}px`;
  };
  // The 16:9 crop covers the frame (trims a little off the sides if the box
  // is narrower than 16:9); in full screen the frame is exactly 16:9.
  const cover = () => {
    const fw = frame.clientWidth;
    const fh = frame.clientHeight;
    const w = Math.max(fw, fh * RATIO);
    const h = w / RATIO;
    Object.assign(crop.style, {
      width: `${w}px`, height: `${h}px`, left: `${(fw - w) / 2}px`, top: `${(fh - h) / 2}px`,
    });
  };
  new ResizeObserver(fit).observe(media);
  new ResizeObserver(cover).observe(frame);
  stack.addEventListener('change', fit);
  fit();
  cover();

  const isFull = () => document.fullscreenElement === root;
  const sync = () => {
    const playing = !video.paused && !video.ended;
    root.classList.toggle('is-playing', playing);
    root.classList.toggle('is-started', root.dataset.started === '1');
    glass.classList.toggle('is-hidden', playing || isFull());
    bigPlay.hidden = playing;
    bigPlay.setAttribute('aria-label', root.dataset.started === '1' ? 'Resume video' : 'Play video');
    btnPlay.hidden = root.dataset.started !== '1';
    btnPlay.innerHTML = svg(playing ? 'pause' : 'play');
    btnPlay.setAttribute('aria-label', playing ? 'Pause video' : 'Play video');
    btnPlay.title = playing ? 'Pause' : 'Play';
    btnMute.innerHTML = svg(video.muted ? 'volOff' : 'volOn');
    btnMute.setAttribute('aria-label', video.muted ? 'Turn sound on' : 'Turn sound off');
    btnMute.title = video.muted ? 'Sound on' : 'Sound off';
    btnFull.innerHTML = svg(isFull() ? 'fullExit' : 'full');
    btnFull.setAttribute('aria-label', isFull() ? 'Exit full screen' : 'Full screen');
    btnFull.title = isFull() ? 'Exit full screen' : 'Full screen';
    if (cardGlass) cardGlass.classList.toggle('is-shown', playing);
  };

  const togglePlay = () => {
    if (video.paused) video.play().catch(() => { /* blocked: stays on the poster */ });
    else video.pause();
  };

  video.addEventListener('play', () => { root.dataset.started = '1'; sync(); });
  video.addEventListener('pause', sync);
  video.addEventListener('ended', () => {
    // Back to the poster with the play button
    root.dataset.started = '';
    video.load();
    sync();
  });
  video.addEventListener('volumechange', sync);
  document.addEventListener('fullscreenchange', sync);

  video.addEventListener('click', togglePlay);
  glass.addEventListener('click', togglePlay);
  bigPlay.addEventListener('click', togglePlay);
  btnPlay.addEventListener('click', togglePlay);
  btnMute.addEventListener('click', () => { video.muted = !video.muted; });
  btnFull.addEventListener('click', () => {
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else if (root.requestFullscreen) {
      root.requestFullscreen().catch(() => {});
      if (video.paused) togglePlay();
    } else if (video.webkitEnterFullscreen) {
      // iPhone Safari: only the video element itself can go full screen
      video.webkitEnterFullscreen();
      if (video.paused) togglePlay();
    }
  });

  // Clicking (or tabbing into) the frosted start card pauses the video,
  // which uncovers the card and puts the glass back over the video.
  if (card) {
    const reveal = () => { if (!video.paused) video.pause(); };
    if (cardGlass) cardGlass.addEventListener('click', reveal);
    card.addEventListener('focusin', reveal);
  }

  sync();
}

/* "About this page" full-screen view, opened from the ⓘ button in the top bar */
export function initAbout() {
  const btn = document.getElementById('about-btn');
  const dlg = document.getElementById('about-dialog');
  if (!btn || !dlg) return;
  btn.addEventListener('click', () => {
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
  });
  // Full-screen view: closes with the × button or Esc
  dlg.querySelector('.about-dialog__close').addEventListener('click', () => dlg.close());
}
