import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL = 'https://ehrvjkxlmbopcjilseocl.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_EEWA6DKPVmLGzoIQuQDrgg_TzYA1qRk';
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const CYCLE_MS = 40000; // كل 40 ثانية
const PING_MS = 5000;   // بث لمدة 5 ثوانٍ
const GRACE_SEC = 6;    // مهلة سماح قصيرة ضد خطأ GPS قبل إعلان الخسارة

const state = {
  playerId: crypto.randomUUID(),
  roomCode: null,
  role: 'runner',
  status: 'active',
  radius: 200,
  zone: null,
  outSince: null,
  watchId: null,
  markers: new Map(),
  loopStarted: false,
  mapLocked: false,
};

// تهيئة الخريطة
const map = L.map('map').setView([34.67, 3.25], 15);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
}).addTo(map);
let zoneCircle = null;

// دالة تثبيت الخريطة على منطقة اللعب
function lockMapToZone(layer) {
  if (!layer) return;
  const bounds = layer.getBounds();

  // ضبط الخريطة لتُظهر الدائرة كاملة في المنتصف
  map.fitBounds(bounds, { padding: [20, 20] });

  // إيقاف جميع حركات السحب والتكبير/التصغير
  map.dragging.disable();
  map.touchZoom.disable();
  map.doubleClickZoom.disable();
  map.scrollWheelZoom.disable();
  map.boxZoom.disable();
  map.keyboard.disable();
  if (map.tap) map.tap.disable();

  // إخفاء أزرار التكبير والتصغير (+/-)
  if (map.zoomControl) map.zoomControl.remove();

  // تقييد الحدود داخل منطقة اللعب
  map.setMaxBounds(bounds);
  state.mapLocked = true;
}

// دالة فك التثبيت (إن احتجتها عند بدء جولة جديدة لاحقاً)
function unlockMap() {
  map.dragging.enable();
  map.touchZoom.enable();
  map.doubleClickZoom.enable();
  map.scrollWheelZoom.enable();
  map.boxZoom.enable();
  map.keyboard.enable();
  if (map.tap) map.tap.enable();
  map.setMaxBounds(null);
  state.mapLocked = false;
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

function setStatusText(text) {
  document.getElementById('statusBar').textContent = text;
}

function drawZone(lat, lng, radius) {
  if (!zoneCircle) {
    zoneCircle = L.circle([lat, lng], {
      radius,
      color: '#16a34a',
      fillOpacity: 0.12,
    }).addTo(map);
  } else {
    zoneCircle.setLatLng([lat, lng]);
    zoneCircle.setRadius(radius);
  }

  // إذا كانت اللعبة قد بدأت أو المنطقة محددّة، ثبّت الخريطة عليها
  if (state.mapLocked) {
    map.fitBounds(zoneCircle.getBounds(), { padding: [20, 20] });
    map.setMaxBounds(zoneCircle.getBounds());
  } else {
    map.setView([lat, lng], 16);
  }
}

// 1. أزرار التصويت على الدائرة (100 / 200 / 300)
document.querySelectorAll('.radius-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    document.querySelectorAll('.radius-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.radius = Number(btn.dataset.r);

    if (state.roomCode) {
      await supabase
        .from('players')
        .update({ zone_vote: state.radius })
        .eq('id', state.playerId);
    }
  });
});

// 2. دخول أو إنشاء غرفة
document.getElementById('joinBtn').addEventListener('click', async () => {
  const name = document.getElementById('playerName').value.trim() || 'لاعب';
  const code = document.getElementById('roomCode').value.trim();
  const role = document.getElementById('playerRole').value;
  if (!code) return alert('أدخل كود الغرفة');

  state.roomCode = code;
  state.role = role;

  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const { latitude, longitude } = pos.coords;

      const { data: existing } = await supabase
        .from('rooms')
        .select('*')
        .eq('code', code)
        .maybeSingle();

      if (!existing) {
        await supabase.from('rooms').insert({
          code,
          host_id: state.playerId,
          center_lat: latitude,
          center_lng: longitude,
          radius_meters: state.radius,
          status: 'waiting',
        });
        state.zone = { lat: latitude, lng: longitude, radius: state.radius };
      } else {
        state.zone = {
          lat: existing.center_lat,
          lng: existing.center_lng,
          radius: existing.radius_meters,
        };
      }

      await supabase.from('players').upsert({
        id: state.playerId,
        room_code: code,
        name,
        role,
        status: 'active',
        zone_vote: state.radius,
      });

      drawZone(state.zone.lat, state.zone.lng, state.zone.radius);
      // تثبيت الخريطة مباشرة عند تحديد منطقة اللعب
      lockMapToZone(zoneCircle);

      subscribeRoom(code);
      setStatusText(`دخلت الغرفة ${code} | بانتظار البدء`);
    },
    () => alert('يرجى تفعيل صلاحية الموقع GPS')
  );
});

// 3. بدء الجولة وحسم التصويت
document.getElementById('startBtn').addEventListener('click', async () => {
  if (!state.roomCode) return;
  const { data: players } = await supabase
    .from('players')
    .select('zone_vote')
    .eq('room_code', state.roomCode);

  const counts = { 100: 0, 200: 0, 300: 0 };
  (players || []).forEach((p) => {
    if (counts[p.zone_vote] !== undefined) counts[p.zone_vote]++;
  });

  const chosen = [100, 200, 300].sort((a, b) => counts[b] - counts[a] || b - a)[0];

  await supabase
    .from('rooms')
    .update({
      radius_meters: chosen,
      status: 'playing',
      match_started_at: Date.now(),
    })
    .eq('code', state.roomCode);
});

// 4. الاستماع اللحظي للغرفة واللاعبين
function subscribeRoom(code) {
  supabase
    .channel(`room-${code}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'rooms', filter: `code=eq.${code}` },
      (payload) => {
        const room = payload.new;
        if (!room) return;
        state.zone = {
          lat: room.center_lat,
          lng: room.center_lng,
          radius: room.radius_meters,
        };
        drawZone(room.center_lat, room.center_lng, room.radius_meters);
        // تثبيت الخريطة مجدداً على نصف القطر النهائي بعد بدء الجولة
        if (room.status === 'playing') {
          lockMapToZone(zoneCircle);
          startRadarLoop();
        }
      }
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'players', filter: `room_code=eq.${code}` },
      (payload) => {
        const p = payload.new;
        if (!p) return;

        if (p.status === 'eliminated' || !p.lat || !p.lng) {
          if (state.markers.has(p.id)) {
            map.removeLayer(state.markers.get(p.id));
            state.markers.delete(p.id);
          }
          return;
        }

        const color = p.role === 'hunter' ? '#ef4444' : '#3b82f6';
        if (!state.markers.has(p.id)) {
          const m = L.circleMarker([p.lat, p.lng], {
            radius: 8,
            color,
            fillOpacity: 0.9,
          }).addTo(map);
          m.bindTooltip(p.name);
          state.markers.set(p.id, m);
        } else {
          state.markers.get(p.id).setLatLng([p.lat, p.lng]);
        }
      }
    )
    .subscribe();
}

// 5. دورة الرادار: 5 ثوانٍ بث كل 40 ثانية + فحص الخروج = خسارة
function startRadarLoop() {
  if (state.loopStarted) return;
  state.loopStarted = true;

  const runBurst = () => {
    if (state.status === 'eliminated') return;
    setStatusText('الرادار يعمل الآن (5 ثوانٍ)...');

    state.watchId = navigator.geolocation.watchPosition(
      async (pos) => {
        const { latitude: lat, longitude: lng, accuracy } = pos.coords;
        if (accuracy > 40) return;

        const dist = distanceMeters(lat, lng, state.zone.lat, state.zone.lng);
        let newStatus = 'active';

        if (dist > state.zone.radius) {
          state.outSince ??= Date.now();
          if ((Date.now() - state.outSince) / 1000 >= GRACE_SEC) {
            newStatus = 'eliminated';
            state.status = 'eliminated';
            setStatusText('خرجت من المنطقة! لقد خسرت.');
          }
        } else {
          state.outSince = null;
        }

        await supabase
          .from('players')
          .update({
            status: newStatus,
            lat: newStatus === 'eliminated' ? null : lat,
            lng: newStatus === 'eliminated' ? null : lng,
            accuracy,
            updated_at: new Date().toISOString(),
          })
          .eq('id', state.playerId);
      },
      () => {},
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 5000 }
    );

    setTimeout(() => {
      if (state.watchId !== null) navigator.geolocation.clearWatch(state.watchId);
      state.watchId = null;
      if (state.status !== 'eliminated') {
        setStatusText('إخفاء الموقع (بانتظار النبضة القادمة بعد 35 ثانية)');
      }
    }, PING_MS);
  };

  runBurst();
  setInterval(runBurst, CYCLE_MS);
}
