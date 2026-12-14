// Watch page: hls.js where the browser has Media Source Extensions, native HLS otherwise (Safari on iPhone).
const id = location.pathname.split('/').pop();
const $ = (name) => document.getElementById(name);
const video = $('video');
const quality = $('quality');
const label = (level) => `${level.height}p`;

function setState(text) {
  $('state').textContent = text;
}

async function waitUntilReady() {
  for (;;) {
    const res = await fetch(`/api/videos/${id}`);
    if (res.status === 404) throw new Error('This video does not exist.');
    const info = await res.json();
    $('title').textContent = info.title;
    document.title = info.title;
    if (info.status === 'failed') throw new Error(`Processing failed: ${info.reason}`);
    if (info.status === 'ready') return info;
    setState('Still processing. This page checks again every few seconds.');
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

function playWithHlsJs(src) {
  const hls = new Hls();
  hls.loadSource(src);
  hls.attachMedia(video);
  hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
    for (const [index, level] of data.levels.entries()) quality.add(new Option(label(level), String(index)));
    quality.disabled = false;
  });
  hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) => {
    $('current').textContent = `Current: ${label(hls.levels[data.level])}${hls.autoLevelEnabled ? ' (auto)' : ''}`;
  });
  quality.addEventListener('change', () => {
    hls.currentLevel = Number(quality.value); // -1 returns to automatic selection
  });
  hls.on(Hls.Events.ERROR, (_, data) => {
    if (!data.fatal) return;
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      setState('Connection problem, trying again.');
      hls.startLoad();
    } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
    else setState('Playback failed. Reload the page to try again.');
  });
}

try {
  const info = await waitUntilReady();
  video.poster = info.poster;
  setState('');
  if (window.Hls?.isSupported()) playWithHlsJs(info.playlist);
  else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = info.playlist;
    // The browser picks the rung itself; the picture size is the only thing visible from here.
    video.addEventListener('resize', () => {
      $('current').textContent = `Current: ${video.videoHeight}p`;
    });
  } else setState('This browser cannot play HLS.');
} catch (error) {
  setState(error.message);
}
