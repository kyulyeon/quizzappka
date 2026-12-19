/* =========================================================================
   YouTube 재생 도우미
   - YouTube 주소에서 영상 ID 추출 (watch / youtu.be / shorts / live / embed)
   - YouTube IFrame Player API 를 화면 밖 숨김 iframe 으로 붙여서
     특정 구간(start ~ len)만 재생하거나 전체 재생하는 엔진 제공
   ========================================================================= */
(function () {
  'use strict';

  var ID_RE = /^[A-Za-z0-9_-]{11}$/;

  function parseId(url) {
    var s = String(url || '').trim();
    if (!s) return '';
    if (ID_RE.test(s)) return s;
    var m = s.match(/(?:youtube\.com\/watch[^#]*[?&]v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/|youtube\.com\/live\/|youtube-nocookie\.com\/embed\/|music\.youtube\.com\/watch[^#]*[?&]v=)([A-Za-z0-9_-]{11})/);
    if (m) return m[1];
    try {
      var u = new URL(s);
      var v = u.searchParams.get('v');
      if (v && ID_RE.test(v)) return v;
      var parts = u.pathname.split('/').filter(Boolean);
      for (var i = parts.length - 1; i >= 0; i--) {
        if (ID_RE.test(parts[i])) return parts[i];
      }
    } catch (e) {}
    return '';
  }

  function isYouTube(url) {
    var s = String(url || '');
    return /youtu\.?be/i.test(s) || /youtube\.com/i.test(s) || ID_RE.test(s.trim());
  }

  function thumb(id) {
    return 'https://i.ytimg.com/vi/' + encodeURIComponent(id) + '/hqdefault.jpg';
  }

  /* ---------------------- IFrame API 로더 (공용) ---------------------- */
  var apiP = null;
  function loadApi() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    if (apiP) return apiP;
    apiP = new Promise(function (resolve, reject) {
      var done = false;
      function ok() { if (done) return; done = true; resolve(); }
      function no(msg) { if (done) return; done = true; apiP = null; reject(new Error(msg || 'YouTube API 로드 실패')); }
      var prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = function () {
        if (typeof prev === 'function') { try { prev(); } catch (e) {} }
        if (window.YT && window.YT.Player) ok(); else no();
      };
      var s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.async = true;
      s.onerror = function () { no('YouTube API 스크립트를 불러올 수 없어요'); };
      (document.head || document.documentElement).appendChild(s);
      setTimeout(function () {
        if (window.YT && window.YT.Player) ok();
        else no('YouTube API 응답이 없어요 (네트워크 확인)');
      }, 12000);
    });
    return apiP;
  }

  /* --------------------------- 재생 엔진 --------------------------- */
  /* create({ onEnded }) → { prepare, playSegment, playFull, stop, setVolume } */
  function create(opts) {
    opts = opts || {};
    var onEnded = typeof opts.onEnded === 'function' ? opts.onEnded : function () {};
    var host = opts.container || null;

    var player = null, ready = false, readyP = null;
    var pending = null, token = 0, stopTimer = null, playingFull = false;
    var volume = 100;

    function clearStopTimer() {
      if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
    }

    function settle(v) {
      if (!pending) return;
      var p = pending;
      pending = null;
      p.resolve(v);
    }
    function fail(msg) {
      if (!pending) return;
      var p = pending;
      pending = null;
      p.reject(new Error(msg));
    }

    function onPlaying() {
      if (!pending) return;
      var p = pending;
      pending = null;
      p.resolve(true);
      if (!playingFull && p.len > 0) {
        clearStopTimer();
        stopTimer = setTimeout(function () {
          stopTimer = null;
          try { player.pauseVideo(); } catch (e) {}
        }, p.len * 1000 + 80);
      }
    }

    function mount() {
      if (!document.body) return null;
      var box = document.createElement('div');
      box.className = 'yt-hidden-player';
      box.style.cssText = 'position:fixed;left:-9999px;top:0;width:200px;height:120px;overflow:hidden;opacity:0;pointer-events:none;';
      box.setAttribute('aria-hidden', 'true');
      (host || document.body).appendChild(box);
      var inner = document.createElement('div');
      box.appendChild(inner);
      return inner;
    }

    function ensure() {
      if (ready && player) return Promise.resolve(player);
      if (readyP) return readyP;
      readyP = loadApi().then(function () {
        return new Promise(function (resolve, reject) {
          var mountEl = mount();
          if (!mountEl) { reject(new Error('YouTube 플레이어를 넣을 위치가 없어요')); return; }
          player = new window.YT.Player(mountEl, {
            width: '200',
            height: '120',
            playerVars: {
              controls: 0,
              disablekb: 1,
              playsinline: 1,
              modestbranding: 1,
              rel: 0,
              fs: 0,
              iv_load_policy: 3,
              autoplay: 0,
              enablejsapi: 1
            },
            events: {
              onReady: function () {
                ready = true;
                try { player.setVolume(volume); } catch (e) {}
                resolve(player);
              },
              onStateChange: function (ev) {
                if (ev.data === 1) onPlaying();
                else if (ev.data === 0) {
                  playingFull = false;
                  clearStopTimer();
                  try { onEnded(); } catch (e) {}
                }
              },
              onError: function (ev) {
                readyP = null;
                var code = ev && ev.data;
                var extra = (code === 101 || code === 150) ? ' (삽입이 금지된 영상이에요)' : '';
                fail('YouTube 영상을 재생할 수 없어요 (오류 ' + code + ')' + extra);
                if (!pending) { try { onEnded(); } catch (e) {} }
              }
            }
          });
        });
      }).catch(function (e) {
        readyP = null;
        throw e;
      });
      return readyP;
    }

    function prepare() {
      return ensure().then(function () { return true; })
        .catch(function () { return false; });
    }

    function startPlay(videoId, start, len, full) {
      if (!ID_RE.test(String(videoId || ''))) {
        return Promise.reject(new Error('YouTube 주소에서 영상 ID를 찾지 못했어요'));
      }
      playingFull = !!full;
      return ensure().then(function (pl) {
        return new Promise(function (resolve, reject) {
          clearStopTimer();
          var my = ++token;
          var to = setTimeout(function () {
            if (pending && pending.token === my) {
              fail('YouTube 재생이 시작되지 않았어요 — 다시 눌러주세요');
            }
          }, 7000);
          pending = {
            token: my,
            len: len || 0,
            resolve: function (v) { clearTimeout(to); resolve(v); },
            reject: function (e) { clearTimeout(to); reject(e); }
          };
          try { pl.setVolume(Math.max(0, Math.min(100, volume))); } catch (e) {}
          var cur = '';
          try { cur = (pl.getVideoData && pl.getVideoData().video_id) || ''; } catch (e) {}
          if (cur === videoId) {
            try { pl.seekTo(start, true); } catch (e) {}
            try { pl.playVideo(); } catch (e) { fail(String(e.message || e)); return; }
            setTimeout(function () {
              if (!pending || pending.token !== my) return;
              var st = -1;
              try { st = pl.getPlayerState(); } catch (e) {}
              if (st === 1 || st === 3) onPlaying();
            }, 150);
          } else {
            try {
              pl.loadVideoById({ videoId: videoId, startSeconds: Math.max(0, Number(start) || 0) });
            } catch (e) {
              fail(String((e && e.message) || e));
            }
          }
        });
      });
    }

    function playSegment(videoId, start, len, vol) {
      if (typeof vol === 'number') volume = Math.max(0, Math.min(100, vol));
      return startPlay(videoId, Math.max(0, Number(start) || 0), Math.max(0.3, Number(len) || 1), false);
    }

    function playFull(videoId, vol) {
      if (typeof vol === 'number') volume = Math.max(0, Math.min(100, vol));
      return startPlay(videoId, 0, 0, true);
    }

    function stop() {
      token++;
      clearStopTimer();
      playingFull = false;
      if (pending) settle(false);
      if (player && ready) { try { player.pauseVideo(); } catch (e) {} }
    }

    function setVolume(v) {
      v = Math.max(0, Math.min(100, Number(v) || 0));
      volume = v;
      if (player && ready) { try { player.setVolume(v); } catch (e) {} }
    }

    return {
      prepare: prepare,
      playSegment: playSegment,
      playFull: playFull,
      stop: stop,
      setVolume: setVolume
    };
  }

  window.YTClip = {
    parseId: parseId,
    isYouTube: isYouTube,
    thumb: thumb,
    create: create
  };
})();
