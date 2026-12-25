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

function setStatusText(text) {
  const el = document.getElementById('statusBar');
  if (el) el.textContent = text;
}

function pushFeed(text) {
  const feed = document.getElementById('eventFeed');
  const time = new Date().toLocaleTimeString('ar-DZ', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  if (feed) {
    const row = document.createElement('div');
    row.textContent = `[${time}] ${text}`;
    feed.prepend(row);
    while (feed.children.length > 6) feed.removeChild(feed.lastChild);
  }
  console.log('[FEED]', text);
}

// فحص تحميل Leaflet قبل التهيئة
if (!window.L) {
  setStatusText('خطأ: لم يتم تحميل مكتبة الخرائط Leaflet');
  throw new Error('Leaflet (window.L) is not available');
}

// طبقات خريطة متعددة مع طبقة احتياطية
const streetBuildingsLayer = L.tileLayer(
  'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
  { maxZoom: 20, attribution: '&copy; OpenStreetMap &copy; CARTO' }
);

const satelliteBuildingsLayer = L.tileLayer(
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  { maxZoom: 19, attribution: '&copy; Esri' }
);

const osmFallbackLayer = L.tileLayer(
  'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  { maxZoom: 19, attribution: '&copy; OpenStreetMap' }
);

const map = L.map('map', {
  layers: [streetBuildingsLayer],
  preferCanvas: true,
}).setView([34.67, 3.25], 16);

L.control.layers(
  {
    'المباني والشوارع': streetBuildingsLayer,
    'أقمار صناعية (مبانٍ حقيقية)': satelliteBuildingsLayer,
    'خريطة احتياطية (OSM)': osmFallbackLayer,
  },
  null,
  { position: 'topright' }
).addTo(map);

let tileErrors = 0;
const onTileError = () => {
  tileErrors += 1;
  if (tileErrors >= 6 && !map.hasLayer(osmFallbackLayer)) {
    if (map.hasLayer(streetBuildingsLayer)) map.removeLayer(streetBuildingsLayer);
    osmFallbackLayer.addTo(map);
    pushFeed('تم التحويل تلقائياً إلى الخريطة الاحتياطية');
  }
};
streetBuildingsLayer.on('tileerror', onTileError);
satelliteBuildingsLayer.on('tileerror', onTileError);

const refreshMapSize = () => {
  requestAnimationFrame(() => map.invalidateSize({ animate: false }));
};
refreshMapSize();
setTimeout(refreshMapSize, 250);
setTimeout(refreshMapSize, 1000);
window.addEventListener('resize', refreshMapSize);
document.getElementById('togglePanelBtn')?.addEventListener('click', () => {
  setTimeout(refreshMapSize, 120);
});

let zoneCircle = null;
const checkpointLayers = [];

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
  refreshMapSize();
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

function buildCheckpoints(centerLat, centerLng, radius) {
  checkpointLayers.forEach((l) => map.removeLayer(l));
  checkpointLayers
