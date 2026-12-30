// Built-in WebRTC live caster & screen-share map controller for /overlay
// Zero external dependencies: uses browser-native RTCPeerConnection + existing /ws signaling.

const RTC_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

const SLOT_OPTIONS = [
  { value: 'casterA', label: 'Caster A · Solo / Duo Left / Slot Host', kind: 'camera' },
  { value: 'casterB', label: 'Caster B · Duo Right', kind: 'camera' },
  { value: 'facecam', label: 'Facecam · Gameplay Corner', kind: 'camera' },
  { value: 'map', label: 'Live Map · Screen Share', kind: 'screen' },
  { value: 'backstage', label: 'Backstage · Standby', kind: 'camera' },
];

export function initRtcLiveOverlay(sync, { isPreview = false, mode = 'master' } = {}) {
  const params = new URLSearchParams(window.location.search);
  const isObs = Boolean(window.obsstudio) || params.get('obs') === '1';
  const autoOpenJoin = params.get('join') === '1';
  const canShowJoinUi = !isPreview && !isObs && mode === 'master';

  let peers = []; // Array of server peer descriptors
  const remoteStreams = new Map(); // peerId -> MediaStream
  const viewerPcs = new Map(); // publisherId -> RTCPeerConnection (receiving)
  const viewerPcRev = new Map(); // publisherId -> streamRev
  const pendingIceViewer = new Map(); // publisherId -> RTCIceCandidateInit[]

  // Publisher (self) state when someone joins via /overlay
  let selfPublished = false;
  let selfStream = null;
  let selfKind = 'camera'; // 'camera' | 'screen'
  let selfSlot = 'casterA';
  let selfName = '';
  let selfAudioOn = true;
  let selfVideoOn = true;
  let selfMirror = true;
  const pubPcs = new Map(); // viewerId -> RTCPeerConnection (sending)
  const pendingIcePub = new Map(); // viewerId -> RTCIceCandidateInit[]

  function escText(str) {
    return String(str || '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  // ---------- Remote Viewer Connection Management ----------
  function closeViewerPc(peerId) {
    const pc = viewerPcs.get(peerId);
    if (pc) {
      try { pc.close(); } catch {}
      viewerPcs.delete(peerId);
    }
    viewerPcRev.delete(peerId);
    remoteStreams.delete(peerId);
    pendingIceViewer.delete(peerId);
  }

  function ensureViewerConnections() {
    const activeIds = new Set();
    for (const p of peers) {
      if (!p || p.clientId === sync.clientId) continue;
      if (p.slot === 'backstage') continue; // save bandwidth when backstage
      activeIds.add(p.clientId);
      const rev = p.streamRev || 0;
      if (!viewerPcs.has(p.clientId) || viewerPcRev.get(p.clientId) !== rev) {
        if (viewerPcs.has(p.clientId)) closeViewerPc(p.clientId);
        viewerPcRev.set(p.clientId, rev);
        // Ask publisher to send an offer (avoids glare completely)
        sync.sendRaw({ type: 'rtc_request_offer', targetId: p.clientId });
      }
    }
    for (const existingId of Array.from(viewerPcs.keys())) {
      if (!activeIds.has(existingId)) {
        closeViewerPc(existingId);
      }
    }
  }

  async function handleOffer({ fromId, sdp }) {
    if (!fromId || !sdp || fromId === sync.clientId) return;
    closeViewerPc(fromId);

    const pc = new RTCPeerConnection(RTC_CONFIG);
    viewerPcs.set(fromId, pc);

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        sync.sendRaw({ type: 'rtc_ice', targetId: fromId, candidate: ev.candidate });
      }
    };

    pc.ontrack = (ev) => {
      const stream = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
      remoteStreams.set(fromId, stream);
      syncMounts();
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        closeViewerPc(fromId);
        syncMounts();
      }
    };

    try {
      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      const queued = pendingIceViewer.get(fromId) || [];
      for (const c of queued) {
        try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
      }
      pendingIceViewer.delete(fromId);

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      sync.sendRaw({ type: 'rtc_answer', targetId: fromId, sdp: pc.localDescription });
    } catch (err) {
      console.warn('[rtc:viewer] offer failed:', err?.message || err);
      closeViewerPc(fromId);
    }
  }

  // ---------- Publisher Connection Management ----------
  function closePubPc(viewerId) {
    const pc = pubPcs.get(viewerId);
    if (pc) {
      try { pc.close(); } catch {}
      pubPcs.delete(viewerId);
    }
    pendingIcePub.delete(viewerId);
  }

  function closeAllPubPcs() {
    for (const id of Array.from(pubPcs.keys())) {
      closePubPc(id);
    }
  }

  async function handleRequestOffer({ fromId }) {
    if (!selfPublished || !selfStream || !fromId || fromId === sync.clientId) return;
    closePubPc(fromId);

    const pc = new RTCPeerConnection(RTC_CONFIG);
    pubPcs.set(fromId, pc);

    for (const track of selfStream.getTracks()) {
      pc.addTrack(track, selfStream);
    }

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        sync.sendRaw({ type: 'rtc_ice', targetId: fromId, candidate: ev.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        closePubPc(fromId);
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      sync.sendRaw({ type: 'rtc_offer', targetId: fromId, sdp: pc.localDescription });
    } catch (err) {
      console.warn('[rtc:pub] offer failed:', err?.message || err);
      closePubPc(fromId);
    }
  }

  async function handleAnswer({ fromId, sdp }) {
    const pc = pubPcs.get(fromId);
    if (!pc || !sdp) return;
    try {
      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      const queued = pendingIcePub.get(fromId) || [];
      for (const c of queued) {
        try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
      }
      pendingIcePub.delete(fromId);
    } catch (err) {
      console.warn('[rtc:pub] answer failed:', err?.message || err);
    }
  }

  async function handleIce({ fromId, candidate }) {
    if (!fromId || !candidate) return;
    const vpc = viewerPcs.get(fromId);
    if (vpc && vpc.remoteDescription) {
      try { await vpc.addIceCandidate(new RTCIceCandidate(candidate)); } catch {}
      return;
    }
    const ppc = pubPcs.get(fromId);
    if (ppc && ppc.remoteDescription) {
      try { await ppc.addIceCandidate(new RTCIceCandidate(candidate)); } catch {}
      return;
    }
    if (vpc) {
      if (!pendingIceViewer.has(fromId)) pendingIceViewer.set(fromId, []);
      pendingIceViewer.get(fromId).push(candidate);
    } else if (ppc) {
      if (!pendingIcePub.has(fromId)) pendingIcePub.set(fromId, []);
      pendingIcePub.get(fromId).push(candidate);
    }
  }

  // ---------- Mount Active Streams Into Cutout Holes ----------
  function findPeerForSlot(slot) {
    return peers.find((p) => p && p.slot === slot) || null;
  }

  function isElementVisiblyActive(node) {
    if (!node) return false;
    const layer = node.closest('.scene-layer, .ov-layer');
    if (layer && layer.classList.contains('hidden')) return false;
    return true;
  }

  let lastActiveSlotsKey = '';

  function findLivePeerForSlot(slot) {
    const peer = findPeerForSlot(slot);
    if (!peer) return null;
    const isSelf = Boolean(peer.clientId === sync.clientId && selfPublished && selfStream);
    const stream = isSelf ? selfStream : remoteStreams.get(peer.clientId);
    const hasVideoTrack = Boolean(stream && stream.getVideoTracks().some((t) => t.readyState === 'live'));
    if (!stream || peer.video === false || !hasVideoTrack) return null;
    return { peer, stream, isSelf };
  }

  function syncMounts() {
    // Track live slots with active video so Map View and Gameplay Facecam can auto-switch 0/1/2 caster layouts
    const liveSlotSet = new Set();
    for (const p of peers) {
      if (p && p.slot && findLivePeerForSlot(p.slot)) liveSlotSet.add(p.slot);
    }
    const activeSlots = Array.from(liveSlotSet).sort();
    const activeKey = activeSlots.join(',');
    if (activeKey !== lastActiveSlotsKey) {
      lastActiveSlotsKey = activeKey;
      document.documentElement.dataset.rtcActiveSlots = activeKey;
      document.dispatchEvent(new CustomEvent('lf-rtc-slots', { detail: { slots: activeSlots } }));
    }

    const mounts = document.querySelectorAll('[data-rtc-slot]');
    for (const mount of mounts) {
      const slot = mount.dataset.rtcSlot;
      const fallbackSlot = mount.dataset.rtcFallback || '';
      const resolved = findLivePeerForSlot(slot) || (fallbackSlot ? findLivePeerForSlot(fallbackSlot) : null);
      const showVideo = Boolean(resolved);
      const peer = resolved ? resolved.peer : null;
      const stream = resolved ? resolved.stream : null;
      const isSelf = resolved ? resolved.isSelf : false;

      const frameParent = mount.closest('.obs-hole');
      if (frameParent) {
        frameParent.classList.toggle('has-rtc-feed', showVideo);
      }

      if (!showVideo) {
        const oldVid = mount.querySelector('video');
        if (oldVid) {
          oldVid.srcObject = null;
          oldVid.remove();
        }
        mount.classList.remove('active');
        continue;
      }

      let vid = mount.querySelector('video');
      if (!vid) {
        vid = document.createElement('video');
        vid.autoplay = true;
        vid.playsInline = true;
        vid.className = 'rtc-slot-video';
        mount.appendChild(vid);
      }

      if (vid.srcObject !== stream) {
        vid.srcObject = stream;
      }

      const fitMode = slot === 'map' || peer.kind === 'screen' ? 'contain' : 'cover';
      vid.style.objectFit = fitMode;
      vid.classList.toggle('mirrored', Boolean(peer.mirror) && peer.kind !== 'screen' && slot !== 'map');

      // Audio policy: never play self or preview audio (zero echo/feedback); mute map share audio unless caster enabled on camera
      const visiblyActive = isElementVisiblyActive(mount);
      const shouldMute = isPreview
        || isSelf
        || !visiblyActive
        || Boolean(peer.mutedByOperator)
        || !peer.audio
        || slot === 'map';

      vid.muted = shouldMute;
      const playPromise = vid.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          // Regular browsers may block unmuted autoplay before gesture; keep video playing muted
          vid.muted = true;
          vid.play().catch(() => {});
        });
      }

      mount.classList.add('active');
    }

    updateSelfUi();
  }

  // ---------- Wire Sync Events ----------
  sync.on('rtcPeers', ({ peers: list }) => {
    peers = Array.isArray(list) ? list : [];
    const me = peers.find((p) => p && p.clientId === sync.clientId);
    if (me && selfPublished) {
      selfSlot = me.slot;
    }
    ensureViewerConnections();
    syncMounts();
  });

  sync.on('rtcRequestOffer', handleRequestOffer);
  sync.on('rtcOffer', handleOffer);
  sync.on('rtcAnswer', handleAnswer);
  sync.on('rtcIce', handleIce);
  sync.on('rtcKicked', () => {
    stopPublishing({ notifyServer: false });
    showNotice('You were removed from the live broadcast by the operator.');
  });

  // Clean up on tab close
  window.addEventListener('beforeunload', () => {
    if (selfPublished) {
      sync.sendRaw({ type: 'rtc_leave' });
    }
    stopMediaTracks();
  });

  // ---------- Minimal Auto-Hiding Join UI (NEVER shown in OBS or Operator Preview) ----------
  let uiRoot = null;
  let triggerBtn = null;
  let drawer = null;
  let liveBar = null;
  let previewVideoEl = null;
  let noticeEl = null;
  let idleTimer = null;
  let noticeTimer = null;
  let drawerOpen = false;
  let draftKind = 'camera'; // 'camera' | 'screen'

  function showNotice(text) {
    if (!noticeEl) return;
    noticeEl.textContent = text;
    noticeEl.classList.add('show');
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => noticeEl?.classList.remove('show'), 4500);
  }

  function stopMediaTracks() {
    if (selfStream) {
      for (const t of selfStream.getTracks()) {
        try { t.stop(); } catch {}
      }
      selfStream = null;
    }
    if (previewVideoEl) {
      previewVideoEl.srcObject = null;
    }
  }

  async function populateDevices() {
    if (!drawer || !navigator.mediaDevices?.enumerateDevices) return;
    const camSel = drawer.querySelector('#rtc-cam-select');
    const micSel = drawer.querySelector('#rtc-mic-select');
    if (!camSel || !micSel) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter((d) => d.kind === 'videoinput');
      const mics = devices.filter((d) => d.kind === 'audioinput');
      const prevCam = camSel.value;
      const prevMic = micSel.value;
      camSel.innerHTML = cams.length
        ? cams.map((d, i) => `<option value="${escText(d.deviceId)}">${escText(d.label || `Camera ${i + 1}`)}</option>`).join('')
        : '<option value="">Default Camera</option>';
      micSel.innerHTML = mics.length
        ? mics.map((d, i) => `<option value="${escText(d.deviceId)}">${escText(d.label || `Microphone ${i + 1}`)}</option>`).join('')
        : '<option value="">Default Microphone</option>';
      if (prevCam && cams.some((d) => d.deviceId === prevCam)) camSel.value = prevCam;
      if (prevMic && mics.some((d) => d.deviceId === prevMic)) micSel.value = prevMic;
    } catch {}
  }

  async function acquireStream(kind = draftKind) {
    stopMediaTracks();
    const camId = drawer?.querySelector('#rtc-cam-select')?.value || '';
    const micId = drawer?.querySelector('#rtc-mic-select')?.value || '';

    if (kind === 'screen') {
      if (!navigator.mediaDevices?.getDisplayMedia) {
        throw new Error('Screen sharing is not supported in this browser.');
      }
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 60 } },
        audio: false,
      });
      const vTrack = stream.getVideoTracks()[0];
      if (vTrack) {
        vTrack.onended = () => {
          if (selfPublished && selfKind === 'screen') {
            stopPublishing();
          }
        };
      }
      selfStream = stream;
      selfKind = 'screen';
      selfAudioOn = false;
      selfVideoOn = true;
    } else {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Camera access requires HTTPS or localhost.');
      }
      const constraints = {
        video: camId
          ? { deviceId: { exact: camId }, width: { ideal: 1280 }, height: { ideal: 720 } }
          : { width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: micId
          ? { deviceId: { exact: micId }, echoCancellation: true, noiseSuppression: true }
          : { echoCancellation: true, noiseSuppression: true },
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      selfStream = stream;
      selfKind = 'camera';
      selfAudioOn = true;
      selfVideoOn = true;
      await populateDevices();
    }

    if (previewVideoEl) {
      previewVideoEl.srcObject = selfStream;
      previewVideoEl.classList.toggle('mirrored', selfKind === 'camera' && selfMirror);
      previewVideoEl.play().catch(() => {});
    }
    return selfStream;
  }

  async function goLive() {
    const slotSel = drawer?.querySelector('#rtc-slot-select');
    const nameInput = drawer?.querySelector('#rtc-name-input');
    const goBtn = drawer?.querySelector('#rtc-go-live-btn');
    if (goBtn) {
      goBtn.disabled = true;
      goBtn.textContent = 'Connecting...';
    }

    selfSlot = slotSel?.value || (draftKind === 'screen' ? 'map' : 'casterA');
    selfName = (nameInput?.value || '').trim() || (selfSlot === 'map' ? 'Live Map' : 'Caster');

    try {
      await acquireStream(draftKind);
      closeAllPubPcs();
      selfPublished = true;
      sync.sendRaw({
        type: 'rtc_join',
        name: selfName,
        slot: selfSlot,
        kind: selfKind,
        audio: selfAudioOn,
        video: selfVideoOn,
        mirror: selfKind === 'camera' && selfMirror,
      });
      setDrawerOpen(false);
      syncMounts();
      showNotice(`Live as ${selfName} (${slotLabelShort(selfSlot)})`);
    } catch (err) {
      showNotice(err?.message || 'Could not access camera/screen.');
    } finally {
      if (goBtn) {
        goBtn.disabled = false;
        goBtn.textContent = selfPublished ? 'Reconnect Feed' : 'Go Live';
      }
    }
  }

  function stopPublishing({ notifyServer = true } = {}) {
    selfPublished = false;
    closeAllPubPcs();
    stopMediaTracks();
    if (notifyServer) {
      sync.sendRaw({ type: 'rtc_leave' });
    }
    syncMounts();
    updateSelfUi();
  }

  function toggleSelfAudio() {
    if (!selfStream || selfKind === 'screen') return;
    selfAudioOn = !selfAudioOn;
    for (const t of selfStream.getAudioTracks()) t.enabled = selfAudioOn;
    sync.sendRaw({ type: 'rtc_update', audio: selfAudioOn });
    updateSelfUi();
  }

  function toggleSelfVideo() {
    if (!selfStream) return;
    selfVideoOn = !selfVideoOn;
    for (const t of selfStream.getVideoTracks()) t.enabled = selfVideoOn;
    sync.sendRaw({ type: 'rtc_update', video: selfVideoOn });
    syncMounts();
  }

  function toggleSelfMirror() {
    selfMirror = !selfMirror;
    if (previewVideoEl) {
      previewVideoEl.classList.toggle('mirrored', selfKind === 'camera' && selfMirror);
    }
    if (selfPublished && selfKind === 'camera') {
      sync.sendRaw({ type: 'rtc_update', mirror: selfMirror });
    }
    updateSelfUi();
  }

  function slotLabelShort(slot) {
    if (slot === 'casterA') return 'Caster A';
    if (slot === 'casterB') return 'Caster B';
    if (slot === 'facecam') return 'Facecam';
    if (slot === 'map') return 'Live Map';
    return 'Backstage';
  }

  function setDrawerOpen(open) {
    drawerOpen = Boolean(open);
    if (drawer) drawer.classList.toggle('open', drawerOpen);
    if (drawerOpen) {
      uiRoot?.classList.add('awake');
      populateDevices();
    }
  }

  function wakeUi() {
    if (!uiRoot) return;
    uiRoot.classList.add('awake');
    clearTimeout(idleTimer);
    if (!drawerOpen) {
      idleTimer = setTimeout(() => {
        uiRoot?.classList.remove('awake');
      }, 3200);
    }
  }

  function updateSelfUi() {
    if (!uiRoot) return;
    if (triggerBtn) triggerBtn.style.display = selfPublished ? 'none' : 'inline-flex';
    if (liveBar) {
      liveBar.style.display = selfPublished ? 'inline-flex' : 'none';
      const label = liveBar.querySelector('[data-rtc-self-status]');
      if (label) {
        const me = peers.find((p) => p && p.clientId === sync.clientId);
        const opMuted = Boolean(me?.mutedByOperator);
        label.textContent = `LIVE · ${slotLabelShort(selfSlot)}${opMuted ? ' · Muted by Operator' : ''}`;
      }
      const micBtn = liveBar.querySelector('[data-rtc-toggle-mic]');
      if (micBtn) {
        micBtn.textContent = selfAudioOn ? 'Mic On' : 'Mic Off';
        micBtn.classList.toggle('off', !selfAudioOn);
        micBtn.disabled = selfKind === 'screen';
      }
      const camBtn = liveBar.querySelector('[data-rtc-toggle-cam]');
      if (camBtn) {
        camBtn.textContent = selfVideoOn ? (selfKind === 'screen' ? 'Share On' : 'Cam On') : (selfKind === 'screen' ? 'Share Paused' : 'Cam Off');
        camBtn.classList.toggle('off', !selfVideoOn);
      }
    }
    const mirrorBtn = drawer?.querySelector('#rtc-mirror-btn');
    if (mirrorBtn) {
      mirrorBtn.textContent = selfMirror ? 'Mirror: On' : 'Mirror: Off';
      mirrorBtn.classList.toggle('active', selfMirror);
    }
  }

  function mountJoinUi() {
    if (!canShowJoinUi) return;

    uiRoot = document.createElement('div');
    uiRoot.className = 'rtc-join-root';
    uiRoot.innerHTML = `
      <div class="rtc-notice" role="status"></div>

      <button type="button" class="rtc-trigger-pill" title="Join as Live Caster or Share Live Map">
        <span class="rtc-dot"></span>
        <span>Join as Caster / Share Map</span>
      </button>

      <div class="rtc-live-bar">
        <span class="rtc-live-pill"><span class="rtc-dot live"></span><span data-rtc-self-status>LIVE</span></span>
        <button type="button" class="rtc-mini-btn" data-rtc-toggle-mic>Mic On</button>
        <button type="button" class="rtc-mini-btn" data-rtc-toggle-cam>Cam On</button>
        <button type="button" class="rtc-mini-btn" data-rtc-open-setup>Settings</button>
        <button type="button" class="rtc-mini-btn danger" data-rtc-leave>Leave</button>
      </div>

      <div class="rtc-drawer" role="dialog" aria-label="Join Live Broadcast">
        <div class="rtc-drawer-head">
          <div>
            <div class="rtc-drawer-title">Join Live Broadcast</div>
            <div class="rtc-drawer-sub">Stream your webcam or live game map directly into the broadcast.</div>
          </div>
          <button type="button" class="rtc-close-btn" aria-label="Close">&times;</button>
        </div>

        <div class="rtc-kind-tabs">
          <button type="button" class="rtc-kind-tab active" data-kind="camera">Camera &amp; Mic</button>
          <button type="button" class="rtc-kind-tab" data-kind="screen">Share Live Map / Screen</button>
        </div>

        <div class="rtc-preview-wrap">
          <video class="rtc-self-preview" autoplay playsinline muted></video>
          <span class="rtc-preview-hint">Preview</span>
        </div>

        <div class="rtc-form-grid">
          <label class="rtc-field">
            <span>Display Name</span>
            <input type="text" id="rtc-name-input" placeholder="e.g. Caster Ravi" maxlength="48" />
          </label>
          <label class="rtc-field">
            <span>Broadcast Slot</span>
            <select id="rtc-slot-select">
              ${SLOT_OPTIONS.map((o) => `<option value="${o.value}">${o.label}</option>`).join('')}
            </select>
          </label>
        </div>

        <div class="rtc-device-row" id="rtc-device-row">
          <label class="rtc-field">
            <span>Camera</span>
            <select id="rtc-cam-select"><option value="">Default Camera</option></select>
          </label>
          <label class="rtc-field">
            <span>Microphone</span>
            <select id="rtc-mic-select"><option value="">Default Microphone</option></select>
          </label>
        </div>

        <div class="rtc-drawer-foot">
          <button type="button" class="rtc-mini-btn" id="rtc-mirror-btn">Mirror: On</button>
          <div style="display:flex;gap:8px;margin-left:auto;">
            <button type="button" class="rtc-mini-btn" id="rtc-cancel-btn">Close</button>
            <button type="button" class="rtc-go-btn" id="rtc-go-live-btn">Go Live</button>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(uiRoot);
    triggerBtn = uiRoot.querySelector('.rtc-trigger-pill');
    drawer = uiRoot.querySelector('.rtc-drawer');
    liveBar = uiRoot.querySelector('.rtc-live-bar');
    previewVideoEl = uiRoot.querySelector('.rtc-self-preview');
    noticeEl = uiRoot.querySelector('.rtc-notice');

    triggerBtn.addEventListener('click', () => setDrawerOpen(true));
    drawer.querySelector('.rtc-close-btn').addEventListener('click', () => setDrawerOpen(false));
    drawer.querySelector('#rtc-cancel-btn').addEventListener('click', () => setDrawerOpen(false));
    drawer.querySelector('#rtc-go-live-btn').addEventListener('click', goLive);
    drawer.querySelector('#rtc-mirror-btn').addEventListener('click', toggleSelfMirror);

    liveBar.querySelector('[data-rtc-toggle-mic]').addEventListener('click', toggleSelfAudio);
    liveBar.querySelector('[data-rtc-toggle-cam]').addEventListener('click', toggleSelfVideo);
    liveBar.querySelector('[data-rtc-open-setup]').addEventListener('click', () => setDrawerOpen(true));
    liveBar.querySelector('[data-rtc-leave]').addEventListener('click', () => stopPublishing());

    const slotSel = drawer.querySelector('#rtc-slot-select');
    const devRow = drawer.querySelector('#rtc-device-row');
    drawer.querySelectorAll('.rtc-kind-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        draftKind = btn.dataset.kind;
        drawer.querySelectorAll('.rtc-kind-tab').forEach((b) => b.classList.toggle('active', b === btn));
        if (devRow) devRow.style.display = draftKind === 'screen' ? 'none' : 'grid';
        if (draftKind === 'screen' && slotSel) {
          slotSel.value = 'map';
        } else if (draftKind === 'camera' && slotSel && slotSel.value === 'map') {
          slotSel.value = 'casterA';
        }
      });
    });

    window.addEventListener('mousemove', wakeUi, { passive: true });
    window.addEventListener('touchstart', wakeUi, { passive: true });
    wakeUi();
    updateSelfUi();
    if (autoOpenJoin) {
      setDrawerOpen(true);
    }
  }

  mountJoinUi();

  return {
    syncMounts,
    getPeers: () => peers.slice(),
  };
}
