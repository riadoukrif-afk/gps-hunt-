import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL = 'https://ehrvjkxlmbopcjilseocl.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_EEWA6DKPVmLGzoIQuQDrgg_TzYA1qRk';
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const CYCLE_MS = 40000;        // كل 40 ثانية
const PING_MS = 5000;          // بث لمدة 5 ثوانٍ
const GRACE_SEC = 6;           // مهلة سماح قبل الإقصاء
const MAX_ACCURACY_M = 120;    // حد دقة مؤقت للاختبار
const CAPTURE_DISTANCE_M = 25; // مسافة الإمساك الميداني

const state = {
  playerId: crypto.randomUUID(),
  roomCode: null,
  role: 'runner',
  status: 'active',
  radius: 200,
  zone: null,
  matchStartedAt: null,
  outSince: null,
  watchId: null,
  markers: new Map(),
  playersCache: new Map(),
  checkpoints: [],
  decoyMarker: null,
  loopStarted: false,
  zoneLocked: false,
  nextPingAt: null,
  cooldowns: { decoy: 0, jam: 0, capture: 0 },
  jammedUntil: 0,
  infectOnEliminate: true,
  lastPos: null,
};

// طبقات خريطة تُظهر المباني
const streetBuildingsLayer = L.tileLayer(
  'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
  { maxZoom: 20, attribution: '&copy; OpenStreetMap &copy; CARTO' }
);

const satelliteBuildingsLayer = L.tileLayer(
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  { maxZoom: 19, attribution: '&copy; Esri' }
);

const map = L.map('map', { layers: [streetBuildingsLayer] }).setView([34.67, 3.25], 16);

L.control.layers(
  {
    'المباني والشوارع': streetBuildingsLayer,
    'أقمار صناعية (مبانٍ حقيقية)': satelliteBuildingsLayer,
  },
  null,
  { position: 'topright' }
).addTo(map);

let zoneCircle = null;
const checkpointLayers = [];

// صوت خفيف بدون ملفات خارجية
function playBeep(freq = 660, durationMs = 140) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.value = freq;
    gain.gain.value = 0.06;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    setTimeout(() => {
      osc.stop();
      ctx.close();
    }, durationMs);
  } catch {}
}

function vibratePattern(pattern) {
  if (navigator.vibrate) {
    try { navigator.vibrate(pattern); } catch {}
  }
}

function pushFeed(text) {
  const feed = document.getElementById('eventFeed');
  const time = new Date().toLocaleTimeString('ar-DZ', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  if (feed) {
    const row = document.createElement('div');
    row.textContent = `[${time}] ${text}`;
    feed.prepend(row);
    while (feed.children.length > 6) feed.removeChild(feed.lastChild);
  }
  console.log('[FEED]', text);
}

function setStatusText(text) {
  const el = document.getElementById('statusBar');
  if (el) el.textContent = text;
}

function lockMapToZone(circle) {
  if (!circle) return;
  state.zoneLocked = true;
  const bounds = circle.getBounds().pad(0.15);
  map.fitBounds(bounds, { animate: false });
  map.setMaxBounds(bounds);
  map.options.maxBoundsViscosity = 1.0;

  map.dragging.disable();
  map.touchZoom.disable();
  map.doubleClickZoom.disable();
  map.scrollWheelZoom.disable();
  map.boxZoom.disable();
  map.keyboard.disable();
  if (map.tapHold) map.tapHold.disable();
  if (map.zoomControl) map.removeControl(map.zoomControl);
}

function distanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function bearingToArabicDir(deg) {
  const dirs = ['شمال', 'شمال شرق', 'شرق', 'جنوب شرق', 'جنوب', 'جنوب غرب', 'غرب', 'شمال غرب'];
  return dirs[Math.round(deg / 45) % 8];
}

// نقاط تفتيش داخل المنطقة
function buildCheckpoints(centerLat, centerLng, radius) {
  checkpointLayers.forEach((l) => map.removeLayer(l));
  checkpointLayers.length = 0;

  const offsets = [0, 120, 240];
  state.checkpoints = offsets.map((deg, idx) => {
    const dist = radius * 0.5;
    const rad = (deg * Math.PI) / 180;
    const dLat = (dist * Math.cos(rad)) / 111320;
    const dLng = (dist * Math.sin(rad)) / (111320 * Math.cos((centerLat * Math.PI) / 180));
    const cp = { id: idx + 1, lat: centerLat + dLat, lng: centerLng + dLng, radius: 18 };
    const circle = L.circle([cp.lat, cp.lng], {
      radius: cp.radius,
      color: '#f59e0b',
      fillColor: '#fbbf24',
      fillOpacity: 0.25,
      dashArray: '4 4',
    }).addTo(map);
    circle.bindTooltip(`نقطة تفتيش #${cp.id}`);
    checkpointLayers.push(circle);
    return cp;
  });
}

// حساب انكماش المنطقة تدريجياً بعد بدء الجولة
function getCurrentZoneRadius(baseRadius) {
  if (!state.matchStartedAt) return baseRadius;
  const elapsedSec = (Date.now() - state.matchStartedAt) / 1000;
  const shrinkStartSec = 60;
  const shrinkDurationSec = 180;
  if (elapsedSec <= shrinkStartSec) return baseRadius;

  const progress = Math.min(1, (elapsedSec - shrinkStartSec) / shrinkDurationSec);
  const targetRadius = Math.max(80, Math.round(baseRadius * 0.55));
  return Math.round(baseRadius - (baseRadius - targetRadius) * progress);
}

function drawZone(lat, lng, radius, shouldLock = true) {
  const effectiveRadius = getCurrentZoneRadius(radius);
  if (!zoneCircle) {
    zoneCircle = L.circle([lat, lng], {
      radius: effectiveRadius,
      color: effectiveRadius < radius ? '#f97316' : '#16a34a',
      fillOpacity: 0.12,
    }).addTo(map);
  } else {
    zoneCircle.setLatLng([lat, lng]);
    zoneCircle.setRadius(effectiveRadius);
    zoneCircle.setStyle({ color: effectiveRadius < radius ? '#f97316' : '#16a34a' });
  }

  if (!state.checkpoints.length) {
    buildCheckpoints(lat, lng, radius);
  }

  if (shouldLock) {
    lockMapToZone(zoneCircle);
  } else if (!state.zoneLocked) {
    map.setView([lat, lng], 16);
  }
  return effectiveRadius;
}

function upsertPlayerMarker(p) {
  if (!p || !p.id) return;
  state.playersCache.set(p.id, p);

  if (p.status === 'eliminated' || p.lat == null || p.lng == null) {
    if (state.markers.has(p.id)) {
      map.removeLayer(state.markers.get(p.id));
      state.markers.delete(p.id);
    }
    updateCompassHUD();
    return;
  }

  const color = p.role === 'hunter' ? '#ef4444' : '#3b82f6';
  const isSelf = p.id === state.playerId;
  const label = p.name || 'لاعب';

  if (!state.markers.has(p.id)) {
    const m = L.circleMarker([p.lat, p.lng], {
      radius: isSelf ? 9 : 8,
      color: isSelf ? '#ffffff' : color,
      weight: isSelf ? 2.5 : 1.5,
      fillColor: color,
      fillOpacity: 0.95,
    }).addTo(map);
    m.bindTooltip(isSelf ? `${label} (أنت)` : label);
    state.markers.set(p.id, m);
  } else {
    const m = state.markers.get(p.id);
    m.setLatLng([p.lat, p.lng]);
    m.setStyle({ color: isSelf ? '#ffffff' : color, fillColor: color });
  }

  updateCompassHUD();
}

function updateCompassHUD() {
  const el = document.getElementById('compassHud');
  if (!el || !state.lastPos) return;

  const rivals = [...state.playersCache.values()].filter(
    (p) => p.id !== state.playerId && p.status === 'active' && p.lat != null && p.lng != null && p.role !== state.role
  );

  if (!rivals.length) {
    el.textContent = 'الرادار: لا يوجد خصوم ظاهرون حالياً';
    return;
  }

  let nearest = null;
  let minDist = Infinity;
  for (const r of rivals) {
    const d = distanceMeters(state.lastPos.lat, state.lastPos.lng, r.lat, r.lng);
    if (d < minDist) {
      minDist = d;
      nearest = r;
    }
  }

  const brg = bearingDeg(state.lastPos.lat, state.lastPos.lng, nearest.lat, nearest.lng);
  const dir = bearingToArabicDir(brg);
  const alertTag = minDist <= 50 ? ' ⚠️ قريب جداً!' : '';
  el.textContent = `أقرب خصم: ~${Math.round(minDist)}م باتجاه ${dir}${alertTag}`;

  if (minDist <= 50 && state.role === 'hunter') {
    vibratePattern([120, 60, 120]);
    playBeep(880, 120);
  }
}

async function loadRoomPlayers(code) {
  const { data: players, error } = await supabase
    .from('players')
    .select('id, name, role, status, lat, lng')
    .eq('room_code', code);

  if (error) {
    console.error('loadRoomPlayers error:', error);
    return;
  }
  (players || []).forEach(upsertPlayerMarker);
}

// أزرار التصويت على الدائرة
document.querySelectorAll('.radius-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    document.querySelectorAll('.radius-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.radius = Number(btn.dataset.r);

    if (state.zone) drawZone(state.zone.lat, state.zone.lng, state.radius, false);
    if (state.roomCode) {
      await supabase.from('players').update({ zone_vote: state.radius }).eq('id', state.playerId);
    }
  });
});

// دخول أو إنشاء غرفة
document.getElementById('joinBtn').addEventListener('click', async () => {
  const name = document.getElementById('playerName').value.trim() || 'لاعب';
  const code = document.getElementById('roomCode').value.trim();
  const role = document.getElementById('playerRole').value;
  if (!code) return alert('أدخل كود الغرفة');

  state.roomCode = code;
  state.role = role;

  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      state.lastPos = { lat: latitude, lng: longitude };

      const { data: existing, error: roomFetchError } = await supabase
        .from('rooms')
        .select('*')
        .eq('code', code)
        .maybeSingle();

      if (roomFetchError) return alert('خطأ في قراءة الغرفة: ' + roomFetchError.message);

      if (!existing) {
        const { error: roomInsertError } = await supabase.from('rooms').insert({
          code,
          host_id: state.playerId,
          center_lat: latitude,
          center_lng: longitude,
          radius_meters: state.radius,
          status: 'waiting',
        });
        if (roomInsertError) return alert('تعذر إنشاء الغرفة: ' + roomInsertError.message);
        state.zone = { lat: latitude, lng: longitude, radius: state.radius };
      } else {
        state.zone = {
          lat: existing.center_lat,
          lng: existing.center_lng,
          radius: existing.radius_meters,
        };
        state.matchStartedAt = existing.match_started_at || null;
      }

      const selfPlayer = {
        id: state.playerId,
        room_code: code,
        name,
        role,
        status: 'active',
        zone_vote: state.radius,
        lat: latitude,
        lng: longitude,
        accuracy,
        updated_at: new Date().toISOString(),
      };

      const { error: playerError } = await supabase.from('players').upsert(selfPlayer);
      if (playerError) return alert('تعذر تسجيل اللاعب: ' + playerError.message);

      upsertPlayerMarker(selfPlayer);
      drawZone(state.zone.lat, state.zone.lng, state.zone.radius, true);
      await loadRoomPlayers(code);
      subscribeRoom(code);
      pushFeed(`انضم ${name} كـ ${role === 'hunter' ? 'مطارد' : 'هارب'}`);

      if (existing?.status === 'playing') {
        setStatusText(`الغرفة ${code} قيد اللعب! جاري تشغيل الرادار...`);
        startRadarLoop();
      } else {
        setStatusText(`دخلت الغرفة ${code} | بانتظار البدء`);
      }
    },
    () => alert('يرجى تفعيل صلاحية الموقع GPS'),
    { enableHighAccuracy: true, timeout: 10000 }
  );
});

// بدء الجولة
document.getElementById('startBtn').addEventListener('click', async () => {
  if (!state.roomCode) return alert('ادخل الغرفة أولاً');

  const { data: players, error: playersError } = await supabase
    .from('players')
    .select('zone_vote')
    .eq('room_code', state.roomCode);

  if (playersError) return alert('خطأ في قراءة التصويت: ' + playersError.message);

  const counts = { 100: 0, 200: 0, 300: 0 };
  (players || []).forEach((p) => {
    if (counts[p.zone_vote] !== undefined) counts[p.zone_vote]++;
  });

  const chosen = [100, 200, 300].sort((a, b) => counts[b] - counts[a] || b - a)[0];
  const startedAt = Date.now();

  const { error: updateError } = await supabase
    .from('rooms')
    .update({
      radius_meters: chosen,
      status: 'playing',
      match_started_at: startedAt,
    })
    .eq('code', state.roomCode);

  if (updateError) return alert('تعذر بدء الجولة: ' + updateError.message);

  state.matchStartedAt = startedAt;
  if (state.zone) {
    state.zone.radius = chosen;
    drawZone(state.zone.lat, state.zone.lng, chosen, true);
  }

  playBeep(740, 220);
  vibratePattern([200, 100, 200]);
  pushFeed(`بدأت الجولة! المنطقة الأساسية ${chosen}م`);
  setStatusText('بدأت الجولة! جاري تشغيل الرادار...');
  startRadarLoop();
});

// أدوات تكتيكية: تمويه / تشويش / إمساك
document.getElementById('decoyBtn')?.addEventListener('click', async () => {
  if (!state.lastPos || Date.now() < state.cooldowns.decoy) return;
  state.cooldowns.decoy = Date.now() + 45000;
  const fakeLat = state.lastPos.lat + (Math.random() - 0.5) * 0.0012;
  const fakeLng = state.lastPos.lng + (Math.random() - 0.5) * 0.0012;

  if (state.decoyMarker) map.removeLayer(state.decoyMarker);
  state.decoyMarker = L.circleMarker([fakeLat, fakeLng], {
    radius: 8,
    color: '#a855f7',
    fillColor: '#c084fc',
    fillOpacity: 0.7,
    dashArray: '3 3',
  }).addTo(map).bindTooltip('نبضة تمويه');

  pushFeed('تم إرسال نبضة تمويه وهمية!');
  setTimeout(() => {
    if (state.decoyMarker) map.removeLayer(state.decoyMarker);
    state.decoyMarker = null;
  }, 15000);
});

document.getElementById('jamBtn')?.addEventListener('click', () => {
  if (Date.now() < state.cooldowns.jam) return;
  state.cooldowns.jam = Date.now() + 60000;
  state.jammedUntil = Date.now() + 12000;
  playBeep(320, 250);
  pushFeed('تشويش EMP مفعّل لمدة 12 ثانية');
});

document.getElementById('captureBtn')?.addEventListener('click', async () => {
  if (state.role !== 'hunter' || !state.lastPos || Date.now() < state.cooldowns.capture) return;
  const target = [...state.playersCache.values()].find(
    (p) =>
      p.id !== state.playerId &&
      p.role === 'runner' &&
      p.status === 'active' &&
      p.lat != null &&
      p.lng != null &&
      distanceMeters(state.lastPos.lat, state.lastPos.lng, p.lat, p.lng) <= CAPTURE_DISTANCE_M
  );

  if (!target) return alert(`لا يوجد هارب ضمن ${CAPTURE_DISTANCE_M}م للإمساك به`);
  state.cooldowns.capture = Date.now() + 15000;

  await supabase
    .from('players')
    .update({ status: state.infectOnEliminate ? 'active' : 'eliminated', role: state.infectOnEliminate ? 'hunter' : 'runner' })
    .eq('id', target.id);

  pushFeed(state.infectOnEliminate ? `تمت عدوى ${target.name} وأصبح مطارداً!` : `تم الإمساك بـ ${target.name}!`);
});

function subscribeRoom(code) {
  supabase
    .channel(`room-${code}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'rooms', filter: `code=eq.${code}` },
      (payload) => {
        const room = payload.new;
        if (!room) return;
        state.zone = { lat: room.center_lat, lng: room.center_lng, radius: room.radius_meters };
        state.matchStartedAt = room.match_started_at || state.matchStartedAt;
        drawZone(room.center_lat, room.center_lng, room.radius_meters, true);
        if (room.status === 'playing') startRadarLoop();
      }
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'players', filter: `room_code=eq.${code}` },
      (payload) => {
        if (payload.eventType === 'DELETE' && payload.old?.id) {
          upsertPlayerMarker({ id: payload.old.id, status: 'eliminated' });
          return;
        }
        const prev = state.playersCache.get(payload.new?.id);
        upsertPlayerMarker(payload.new);
        if (payload.new?.status === 'eliminated' && prev?.status !== 'eliminated') {
          pushFeed(`خرج ${payload.new.name || 'لاعب'} من اللعبة`);
        }
      }
    )
    .subscribe();
}

function startRadarLoop() {
  if (state.loopStarted) return;
  state.loopStarted = true;

  // عدّاد تنازلي للنبضة
  setInterval(() => {
    if (!state.nextPingAt || state.status === 'eliminated') return;
    const remSec = Math.max(0, Math.ceil((state.nextPingAt - Date.now()) / 1000));
    const cdEl = document.getElementById('radarCountdown');
    if (cdEl) cdEl.textContent = `النبضة القادمة: ${remSec}ث`;
    if (state.zone) drawZone(state.zone.lat, state.zone.lng, state.zone.radius, true);
  }, 1000);

  const runBurst = () => {
    if (state.status === 'eliminated' || !state.zone) return;
    state.nextPingAt = Date.now() + CYCLE_MS;
    playBeep(620, 120);
    vibratePattern([80]);
    setStatusText('الرادار يعمل الآن (5 ثوانٍ)...');

    state.watchId = navigator.geolocation.watchPosition(
      async (pos) => {
        const { latitude: lat, longitude: lng, accuracy } = pos.coords;
        if (accuracy > MAX_ACCURACY_M) return;
        state.lastPos = { lat, lng };

        const activeRadius = drawZone(state.zone.lat, state.zone.lng, state.zone.radius, true);
        const dist = distanceMeters(lat, lng, state.zone.lat, state.zone.lng);

        // مكافأة نقطة التفتيش: تخفيف مهلة الخروج وتأخير نبضة مؤقت
        const onCheckpoint = state.checkpoints.some((cp) => distanceMeters(lat, lng, cp.lat, cp.lng) <= cp.radius);
        if (onCheckpoint && state.role === 'runner') {
          state.jammedUntil = Math.max(state.jammedUntil, Date.now() + 8000);
        }

        let newStatus = 'active';
        let newRole = state.role;

        if (dist > activeRadius) {
          state.outSince ??= Date.now();
          if ((Date.now() - state.outSince) / 1000 >= GRACE_SEC) {
            if (state.role === 'runner' && state.infectOnEliminate) {
              newRole = 'hunter';
              state.role = 'hunter';
              state.outSince = null;
              pushFeed('خرجت من المنطقة وتحولت إلى مطارد (عدوى)!');
            } else {
              newStatus = 'eliminated';
              state.status = 'eliminated';
              setStatusText('خرجت من المنطقة! لقد خسرت.');
            }
          }
        } else {
          state.outSince = null;
        }

        const isJammed = Date.now() < state.jammedUntil;
        const nextLat = newStatus === 'eliminated' ? null : lat;
        const nextLng = newStatus === 'eliminated' ? null : lng;

        const { error } = await supabase
          .from('players')
          .update({
            role: newRole,
            status: newStatus,
            lat: isJammed ? null : nextLat,
            lng: isJammed ? null : nextLng,
            accuracy,
            updated_at: new Date().toISOString(),
          })
          .eq('id', state.playerId);

        if (error) {
          console.error('radar update error:', error);
          return;
        }

        upsertPlayerMarker({
          id: state.playerId,
          name: document.getElementById('playerName').value.trim() || 'لاعب',
          role: newRole,
          status: newStatus,
          lat: nextLat,
          lng: nextLng,
        });
      },
      () => {},
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 5000 }
    );

    setTimeout(() => {
      if (state.watchId !== null) navigator.geolocation.clearWatch(state.watchId);
      state.watchId = null;
      if (state.status !== 'eliminated') {
        setStatusText('إخفاء الموقع (بانتظار النبضة القادمة)');
      }
    }, PING_MS);
  };

  runBurs