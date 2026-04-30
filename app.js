// ============================================================
//  Roomwalker — app.js
//  Three.js 3D room designer frontend
// ============================================================

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const API_BASE = 'http://localhost:8000';

// ─── State ────────────────────────────────────────────────
let roomData = null;
let furnitureItems = [];
let selectedMesh = null;
let isWalkthrough = false;
let loadingProducts = new Set();

// Drag state
let isDragging = false;
let dragMesh = null;
let dragOffset = new THREE.Vector3();
let dragPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

// Walkthrough (FPS) state
const moveState = { forward: false, back: false, left: false, right: false };
const fpsClock = new THREE.Clock();
const fpsVelocity = new THREE.Vector3();
let fpsPitch = 0;
let fpsYaw = 0;
let pointerLocked = false;

// ─── DOM refs ─────────────────────────────────────────────
const canvas         = document.getElementById('scene');
const loadingOverlay = document.getElementById('loading-overlay');
const loadingText    = document.getElementById('loading-text');
const statusMsg      = document.getElementById('status-msg');
const generateBtn    = document.getElementById('generate-btn');
const promptInput    = document.getElementById('prompt-input');
const rightSidebar   = document.getElementById('right-sidebar');
const emptyState     = document.getElementById('empty-state');
const productPanel   = document.getElementById('product-panel');
const walkthroughBtn = document.getElementById('walkthrough-btn');
const walkthroughHint= document.getElementById('walkthrough-hint');
const ambientSlider  = document.getElementById('ambient-slider');
const warmthSlider   = document.getElementById('warmth-slider');
const accentSliderEl = document.getElementById('accent-slider');

// ─── Three.js setup ───────────────────────────────────────
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xE8E4DE);
scene.fog = new THREE.Fog(0xE8E4DE, 8, 20);

const camera = new THREE.PerspectiveCamera(55, 1, 0.05, 60);
camera.position.set(0, 3.5, 5);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.07;
controls.maxPolarAngle = Math.PI / 2 - 0.04;
controls.minDistance = 1.5;
controls.maxDistance = 14;
controls.target.set(0, 0.5, 0);

const gltfLoader = new GLTFLoader();
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();

// ─── Lights ───────────────────────────────────────────────
const ambientLight = new THREE.AmbientLight(0xfff4e0, 0.65);
scene.add(ambientLight);

const sunLight = new THREE.DirectionalLight(0xfff0d0, 1.2);
sunLight.position.set(4, 8, 4);
sunLight.castShadow = true;
sunLight.shadow.mapSize.set(2048, 2048);
sunLight.shadow.camera.near = 0.1;
sunLight.shadow.camera.far = 30;
sunLight.shadow.camera.left = -8;
sunLight.shadow.camera.right = 8;
sunLight.shadow.camera.top = 8;
sunLight.shadow.camera.bottom = -8;
sunLight.shadow.bias = -0.001;
scene.add(sunLight);

const fillLight = new THREE.HemisphereLight(0xffeedd, 0x887766, 0.4);
scene.add(fillLight);

const accentLight = new THREE.PointLight(0xff9944, 0.8, 8);
accentLight.position.set(-2, 2.5, -2);
accentLight.castShadow = false;
scene.add(accentLight);

// ─── Resize handler ───────────────────────────────────────
function resizeRenderer() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== w || canvas.height !== h) {
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
}

// ─── Furniture colour palette ─────────────────────────────
const FURNITURE_COLORS = [
  0xC9A97A, 0x8B7355, 0xD4B896, 0xA0876A,
  0x7A9E87, 0x6B8FA3, 0xB8977E, 0x9E8B6B,
];
const FURNITURE_EMISSIVE = 0x000000;
const SELECTED_EMISSIVE  = 0xD97706;

// ─── Material helpers ─────────────────────────────────────
function makeMaterial(colorIndex) {
  return new THREE.MeshStandardMaterial({
    color: FURNITURE_COLORS[colorIndex % FURNITURE_COLORS.length],
    roughness: 0.7,
    metalness: 0.05,
    emissive: FURNITURE_EMISSIVE,
    emissiveIntensity: 0,
  });
}

function kelvinToRGB(k) {
  // Approximate colour temperature to RGB
  k = k / 100;
  let r, g, b;
  if (k <= 66) {
    r = 255;
    g = Math.max(0, Math.min(255, 99.471 * Math.log(k) - 161.119));
    b = k <= 19 ? 0 : Math.max(0, Math.min(255, 138.518 * Math.log(k - 10) - 305.045));
  } else {
    r = Math.max(0, Math.min(255, 329.699 * Math.pow(k - 60, -0.133)));
    g = Math.max(0, Math.min(255, 288.122 * Math.pow(k - 60, -0.0755)));
    b = 255;
  }
  return new THREE.Color(r / 255, g / 255, b / 255);
}

// ─── Room builder ─────────────────────────────────────────
let roomGroup = null;
let furnitureMeshes = []; // [{mesh, data}]

function clearScene() {
  if (roomGroup) {
    scene.remove(roomGroup);
    roomGroup.traverse(obj => {
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach(m => m.dispose());
        else obj.material.dispose();
      }
    });
  }
  roomGroup = null;
  furnitureMeshes = [];
  selectedMesh = null;
  furnitureItems = [];
}

function buildRoom(data) {
  clearScene();
  roomData = data;
  furnitureItems = data.furniture || [];

  roomGroup = new THREE.Group();
  scene.add(roomGroup);

  const rw = data.room.width  || 4;
  const rd = data.room.depth  || 4;
  const rh = 2.8;

  // ── Floor ──
  const floorGeo = new THREE.PlaneGeometry(rw, rd, 20, 20);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0xD4C9B5,
    roughness: 0.85,
    metalness: 0,
  });
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  roomGroup.add(floor);

  // ── Subtle floor grid ──
  const gridHelper = new THREE.GridHelper(Math.max(rw, rd), Math.max(rw, rd) * 2, 0xC0B8A8, 0xC0B8A8);
  gridHelper.position.y = 0.002;
  gridHelper.material.opacity = 0.25;
  gridHelper.material.transparent = true;
  roomGroup.add(gridHelper);

  // ── Walls ──
  const wallMat = new THREE.MeshStandardMaterial({ color: 0xF0EBE3, roughness: 0.9, metalness: 0 });

  function makeWall(w, h, d, px, py, pz, rx = 0, ry = 0) {
    const geo = new THREE.BoxGeometry(w, h, d);
    const mesh = new THREE.Mesh(geo, wallMat);
    mesh.position.set(px, py, pz);
    mesh.rotation.set(rx, ry, 0);
    mesh.receiveShadow = true;
    roomGroup.add(mesh);
  }

  const wt = 0.08; // wall thickness
  makeWall(rw, rh, wt, 0, rh / 2, -rd / 2);           // back
  makeWall(rw, rh, wt, 0, rh / 2,  rd / 2);           // front
  makeWall(wt, rh, rd, -rw / 2, rh / 2, 0, 0, Math.PI / 2); // left
  makeWall(wt, rh, rd,  rw / 2, rh / 2, 0, 0, Math.PI / 2); // right

  // ── Ceiling ──
  const ceilGeo = new THREE.PlaneGeometry(rw, rd);
  const ceilMat = new THREE.MeshStandardMaterial({ color: 0xF5F2EE, roughness: 1, side: THREE.BackSide });
  const ceiling = new THREE.Mesh(ceilGeo, ceilMat);
  ceiling.rotation.x = Math.PI / 2;
  ceiling.position.y = rh;
  roomGroup.add(ceiling);

  // ── Skirting boards ──
  const skirtMat = new THREE.MeshStandardMaterial({ color: 0xE8E0D4, roughness: 0.6 });
  function makeSkirt(w, d, px, pz, ry = 0) {
    const geo = new THREE.BoxGeometry(w, 0.08, d);
    const mesh = new THREE.Mesh(geo, skirtMat);
    mesh.position.set(px, 0.04, pz);
    mesh.rotation.y = ry;
    roomGroup.add(mesh);
  }
  makeSkirt(rw, wt, 0, -rd / 2);
  makeSkirt(rw, wt, 0,  rd / 2);
  makeSkirt(wt, rd, -rw / 2, 0, Math.PI / 2);
  makeSkirt(wt, rd,  rw / 2, 0, Math.PI / 2);

  // ── Ceiling light fixture ──
  const fixtureGeo = new THREE.CylinderGeometry(0.18, 0.22, 0.08, 16);
  const fixtureMat = new THREE.MeshStandardMaterial({ color: 0xF0EBE3, roughness: 0.3, metalness: 0.5 });
  const fixture = new THREE.Mesh(fixtureGeo, fixtureMat);
  fixture.position.set(0, rh - 0.04, 0);
  roomGroup.add(fixture);

  const pendantLight = new THREE.PointLight(0xfff4e0, 0.9, 6);
  pendantLight.position.set(0, rh - 0.15, 0);
  roomGroup.add(pendantLight);

  // ── Furniture ──
  furnitureItems.forEach((item, i) => {
    const fw = item.width || 0.8;
    const fd = item.depth || 0.6;
    const fh = guessFurnitureHeight(item.name);

    // Centre the room around origin: items come in [0..rw] x [0..rd]
    const fx = (item.x || 0) - rw / 2;
    const fz = (item.y || 0) - rd / 2;

    const group = new THREE.Group();
    group.position.set(fx, 0, fz);
    group.rotation.y = THREE.MathUtils.degToRad(item.rotation || 0);

    // Main body
    const bodyGeo = new THREE.BoxGeometry(fw, fh, fd);
    const bodyMat = makeMaterial(i);
    const body = new THREE.Mesh(bodyGeo, bodyMat);
    body.position.y = fh / 2;
    body.castShadow = true;
    body.receiveShadow = true;
    group.add(body);

    // Legs (for tables/chairs)
    if (needsLegs(item.name)) {
      addLegs(group, fw, fd, fh);
    }

    // Shadow catcher
    body.userData = { furnitureIndex: i, isFurniture: true };
    group.userData = { furnitureIndex: i, isFurniture: true, itemData: item };

    roomGroup.add(group);
    furnitureMeshes.push({ mesh: group, body, data: item, index: i });

    // Floating label
    addLabel(group, item.name, fh + 0.12);
  });

  // ── Reposition camera ──
  const maxDim = Math.max(rw, rd);
  camera.position.set(0, maxDim * 0.7, maxDim * 0.9);
  controls.target.set(0, 0.6, 0);
  controls.update();

  // Apply light data if present
  applyLightData(data.lights);
}

function guessFurnitureHeight(name) {
  const n = (name || '').toLowerCase();
  if (n.includes('bed'))      return 0.55;
  if (n.includes('sofa') || n.includes('couch')) return 0.85;
  if (n.includes('table') && n.includes('coffee')) return 0.42;
  if (n.includes('desk') || n.includes('table'))   return 0.75;
  if (n.includes('chair'))    return 0.88;
  if (n.includes('shelf') || n.includes('bookcase')) return 1.8;
  if (n.includes('lamp'))     return 1.6;
  if (n.includes('wardrobe') || n.includes('cabinet') || n.includes('dresser')) return 1.9;
  if (n.includes('rug'))      return 0.02;
  if (n.includes('plant'))    return 1.1;
  if (n.includes('tv') || n.includes('television')) return 0.6;
  return 0.75;
}

function needsLegs(name) {
  const n = (name || '').toLowerCase();
  return n.includes('table') || n.includes('desk') || n.includes('chair') || n.includes('stool');
}

function addLegs(group, fw, fd, fh) {
  const legH = Math.min(fh * 0.25, 0.2);
  const legR = 0.025;
  const legMat = new THREE.MeshStandardMaterial({ color: 0x6B5B45, roughness: 0.6, metalness: 0.1 });
  const offX = fw / 2 - 0.06;
  const offZ = fd / 2 - 0.06;
  [[offX, offZ], [-offX, offZ], [offX, -offZ], [-offX, -offZ]].forEach(([lx, lz]) => {
    const geo = new THREE.CylinderGeometry(legR, legR, legH, 8);
    const mesh = new THREE.Mesh(geo, legMat);
    mesh.position.set(lx, legH / 2, lz);
    mesh.castShadow = true;
    group.add(mesh);
  });
}

function addLabel(parent, text, yOffset) {
  // Canvas texture label
  const cv = document.createElement('canvas');
  cv.width = 256; cv.height = 48;
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, 256, 48);
  ctx.fillStyle = 'rgba(26, 24, 20, 0.75)';
  roundRect(ctx, 8, 8, 240, 32, 8);
  ctx.fill();
  ctx.fillStyle = '#FAF9F6';
  ctx.font = '600 14px Inter, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text.length > 22 ? text.slice(0, 21) + '…' : text, 128, 24);

  const tex = new THREE.CanvasTexture(cv);
  const geo = new THREE.PlaneGeometry(0.8, 0.15);
  const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide });
  const sprite = new THREE.Mesh(geo, mat);
  sprite.position.y = yOffset;
  sprite.userData.isLabel = true;
  parent.add(sprite);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function applyLightData(lights) {
  if (!lights || !lights.length) return;
  lights.forEach(l => {
    if (l.type === 'ambient')  ambientLight.intensity = (l.intensity || 0.65);
    if (l.type === 'key')      sunLight.intensity     = (l.intensity || 1.2);
    if (l.type === 'accent')   accentLight.intensity  = (l.intensity || 0.8);
  });
}

// ─── Labels always face camera ─────────────────────────────
function updateLabels() {
  if (!roomGroup) return;
  roomGroup.traverse(obj => {
    if (obj.userData.isLabel) {
      obj.lookAt(camera.position);
    }
  });
}

// ─── Selection ─────────────────────────────────────────────
function selectFurniture(meshGroup, index) {
  // Deselect previous
  furnitureMeshes.forEach(({ body }) => {
    if (body.material) body.material.emissive.setHex(FURNITURE_EMISSIVE);
    if (body.material) body.material.emissiveIntensity = 0;
  });

  selectedMesh = meshGroup;
  const fm = furnitureMeshes[index];
  if (fm && fm.body.material) {
    fm.body.material.emissive.setHex(SELECTED_EMISSIVE);
    fm.body.material.emissiveIntensity = 0.18;
  }

  const item = furnitureItems[index];
  showProductPanel(item, index);
}

function deselectAll() {
  furnitureMeshes.forEach(({ body }) => {
    if (body.material) body.material.emissive.setHex(FURNITURE_EMISSIVE);
    if (body.material) body.material.emissiveIntensity = 0;
  });
  selectedMesh = null;
  rightSidebar.classList.remove('visible');
  emptyState.style.display = '';
  productPanel.innerHTML = '';
}

// ─── Product panel ─────────────────────────────────────────
function showProductPanel(item, index) {
  rightSidebar.classList.add('visible');
  emptyState.style.display = 'none';

  productPanel.innerHTML = `
    <p class="section-label" style="margin:0 0 10px">${item.name}</p>
    <div id="product-loading-${index}" style="color:var(--text-sub);font-size:13px;padding:16px 0;text-align:center;">
      <div style="width:22px;height:22px;border-radius:50%;border:2px solid rgba(217,119,6,.2);border-top-color:var(--accent);animation:spin .8s linear infinite;margin:0 auto 8px;"></div>
      Finding products…
    </div>
    <div id="product-content-${index}"></div>
  `;

  if (loadingProducts.has(index)) return;
  loadingProducts.add(index);

  fetch(`${API_BASE}/get-product`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ furniture_id: item.id, product_query: item.product_query || item.name }),
  })
    .then(r => r.json())
    .then(data => {
      loadingProducts.delete(index);
      renderProductContent(data, index);
    })
    .catch(err => {
      loadingProducts.delete(index);
      const el = document.getElementById(`product-content-${index}`);
      if (el) el.innerHTML = `<p style="color:var(--text-sub);font-size:13px;">Couldn't load products. Check the API is running.</p>`;
      const ld = document.getElementById(`product-loading-${index}`);
      if (ld) ld.remove();
      console.error('Product fetch error:', err);
    });
}

function renderProductContent(data, index) {
  const loadEl = document.getElementById(`product-loading-${index}`);
  if (loadEl) loadEl.remove();
  const container = document.getElementById(`product-content-${index}`);
  if (!container) return;

  const img = data.image
    ? `<img src="${data.image}" alt="${data.name}" style="width:100%;border-radius:10px;object-fit:cover;max-height:180px;background:#fff;margin-bottom:10px;" />`
    : '';

  const alts = (data.alternatives || []).map(a => `
    <a href="${a.url}" target="_blank" rel="noopener" style="text-decoration:none;color:inherit;">
      <div class="alt-card">
        <img src="${a.image || ''}" alt="${a.name}" style="width:56px;height:56px;object-fit:cover;border-radius:8px;background:#fff;flex-shrink:0;" />
        <div style="min-width:0;">
          <div style="font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${a.name}</div>
          <div class="price-badge" style="font-size:11px;margin:4px 0 0;">${a.price || '—'}</div>
        </div>
      </div>
    </a>
  `).join('');

  container.innerHTML = `
    ${img}
    <div style="font-size:14px;font-weight:600;margin-bottom:4px;line-height:1.3;">${data.name || '—'}</div>
    <div class="price-badge">${data.price || 'Price unavailable'}</div>
    <a href="${data.url}" target="_blank" rel="noopener" style="display:block;margin:10px 0 0;text-decoration:none;">
      <button class="buy-btn">View Product →</button>
    </a>
    ${alts ? `<hr class="divider" /><p class="section-label" style="margin-bottom:8px;">Alternatives</p>${alts}` : ''}
  `;
}

// ─── Generate room ─────────────────────────────────────────
async function generateRoom(prompt) {
  if (!prompt) return;

  setStatus('Generating your room…');
  showLoading('Designing your space…');

  try {
    const res = await fetch(`${API_BASE}/generate-room`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `Server error ${res.status}`);
    }

    const data = await res.json();
    setStatus(`Room ready — ${(data.furniture || []).length} items placed.`);
    hideLoading();
    buildRoom(data);
    loadingProducts.clear();
  } catch (e) {
    hideLoading();
    setStatus(`Error: ${e.message}`);
    console.error('Generate error:', e);
  }
}

// ─── Drag to reposition furniture ──────────────────────────
function getIntersectedFurniture(event) {
  const rect = canvas.getBoundingClientRect();
  pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);

  // Collect all furniture meshes to test against
  const targets = [];
  furnitureMeshes.forEach(({ mesh }) => {
    mesh.traverse(obj => { if (obj.isMesh && !obj.userData.isLabel) targets.push(obj); });
  });

  const hits = raycaster.intersectObjects(targets);
  if (!hits.length) return null;

  // Walk up to find the group with furnitureIndex
  let obj = hits[0].object;
  while (obj && obj.userData.furnitureIndex === undefined) obj = obj.parent;
  return obj || null;
}

// ─── Mouse / touch interaction ─────────────────────────────
let mouseDownPos = { x: 0, y: 0 };
let mouseMovedFar = false;

canvas.addEventListener('mousedown', e => {
  if (isWalkthrough) return;
  mouseDownPos = { x: e.clientX, y: e.clientY };
  mouseMovedFar = false;

  const obj = getIntersectedFurniture(e);
  if (!obj) return;

  isDragging = true;
  dragMesh = obj;
  controls.enabled = false;

  // Find drag offset on drag plane y=0
  const rect = canvas.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const hitPoint = new THREE.Vector3();
  raycaster.ray.intersectPlane(dragPlane, hitPoint);
  dragOffset.copy(hitPoint).sub(dragMesh.position);
  dragOffset.y = 0;
});

canvas.addEventListener('mousemove', e => {
  if (isWalkthrough) return;
  const dx = e.clientX - mouseDownPos.x;
  const dy = e.clientY - mouseDownPos.y;
  if (Math.sqrt(dx * dx + dy * dy) > 5) mouseMovedFar = true;

  if (!isDragging || !dragMesh) return;

  const rect = canvas.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);

  const hitPoint = new THREE.Vector3();
  raycaster.ray.intersectPlane(dragPlane, hitPoint);
  dragMesh.position.x = hitPoint.x - dragOffset.x;
  dragMesh.position.z = hitPoint.z - dragOffset.z;
  dragMesh.position.y = 0;
});

canvas.addEventListener('mouseup', e => {
  if (isWalkthrough) return;

  if (isDragging && dragMesh) {
    // Validate placement
    if (roomData) {
      const rw = roomData.room.width;
      const rd = roomData.room.depth;
      const idx = dragMesh.userData.furnitureIndex;
      if (idx !== undefined) {
        const clampedX = Math.max(-rw / 2, Math.min(rw / 2, dragMesh.position.x));
        const clampedZ = Math.max(-rd / 2, Math.min(rd / 2, dragMesh.position.z));
        dragMesh.position.x = clampedX;
        dragMesh.position.z = clampedZ;
      }
    }
    isDragging = false;
    dragMesh = null;
    controls.enabled = true;
    return;
  }

  controls.enabled = true;

  if (!mouseMovedFar) {
    const obj = getIntersectedFurniture(e);
    if (obj) {
      const idx = obj.userData.furnitureIndex;
      if (idx !== undefined) selectFurniture(obj, idx);
    } else {
      deselectAll();
    }
  }
});

// Right-click to rotate selected furniture
canvas.addEventListener('contextmenu', e => {
  e.preventDefault();
  if (selectedMesh) {
    selectedMesh.rotation.y += Math.PI / 4;
  }
});

// ─── Walkthrough mode ──────────────────────────────────────
walkthroughBtn.addEventListener('click', () => {
  if (isWalkthrough) {
    exitWalkthrough();
  } else {
    enterWalkthrough();
  }
});

function enterWalkthrough() {
  isWalkthrough = true;
  walkthroughBtn.textContent = 'Exit walkthrough';
  walkthroughHint.style.display = 'block';
  controls.enabled = false;

  // Position camera at eye level inside room
  const rw = roomData ? roomData.room.width : 4;
  const rd = roomData ? roomData.room.depth : 4;
  camera.position.set(0, 1.65, rd / 2 - 0.5);
  fpsPitch = 0;
  fpsYaw = Math.PI;
  camera.rotation.order = 'YXZ';

  canvas.requestPointerLock();
  fpsClock.start();
}

function exitWalkthrough() {
  isWalkthrough = false;
  walkthroughBtn.textContent = 'Walk through';
  walkthroughHint.style.display = 'none';
  controls.enabled = true;

  document.exitPointerLock();
  moveState.forward = moveState.back = moveState.left = moveState.right = false;

  // Reset to orbit view
  const rw = roomData ? roomData.room.width : 4;
  const rd = roomData ? roomData.room.depth : 4;
  camera.position.set(0, rw * 0.7, rd * 0.9);
  camera.rotation.set(0, 0, 0);
  controls.target.set(0, 0.5, 0);
  controls.update();
}

document.addEventListener('pointerlockchange', () => {
  pointerLocked = document.pointerLockElement === canvas;
});

document.addEventListener('mousemove', e => {
  if (!isWalkthrough || !pointerLocked) return;
  fpsYaw   -= e.movementX * 0.002;
  fpsPitch -= e.movementY * 0.002;
  fpsPitch  = Math.max(-Math.PI / 3, Math.min(Math.PI / 3, fpsPitch));
});

document.addEventListener('keydown', e => {
  switch (e.code) {
    case 'KeyW': case 'ArrowUp':    moveState.forward = true; break;
    case 'KeyS': case 'ArrowDown':  moveState.back    = true; break;
    case 'KeyA': case 'ArrowLeft':  moveState.left    = true; break;
    case 'KeyD': case 'ArrowRight': moveState.right   = true; break;
    case 'Escape': if (isWalkthrough) exitWalkthrough(); break;
  }
});

document.addEventListener('keyup', e => {
  switch (e.code) {
    case 'KeyW': case 'ArrowUp':    moveState.forward = false; break;
    case 'KeyS': case 'ArrowDown':  moveState.back    = false; break;
    case 'KeyA': case 'ArrowLeft':  moveState.left    = false; break;
    case 'KeyD': case 'ArrowRight': moveState.right   = false; break;
  }
});

function updateFPS(dt) {
  const speed = 3.5;
  const dir = new THREE.Vector3();

  camera.rotation.set(fpsPitch, fpsYaw, 0, 'YXZ');

  if (moveState.forward) dir.z -= 1;
  if (moveState.back)    dir.z += 1;
  if (moveState.left)    dir.x -= 1;
  if (moveState.right)   dir.x += 1;

  dir.normalize().multiplyScalar(speed * dt);
  dir.applyEuler(new THREE.Euler(0, fpsYaw, 0));

  camera.position.add(dir);
  camera.position.y = 1.65; // Lock to eye height

  // Clamp inside room
  if (roomData) {
    const hw = roomData.room.width / 2 - 0.2;
    const hd = roomData.room.depth / 2 - 0.2;
    camera.position.x = Math.max(-hw, Math.min(hw, camera.position.x));
    camera.position.z = Math.max(-hd, Math.min(hd, camera.position.z));
  }
}

// ─── Lighting sliders ──────────────────────────────────────
ambientSlider.addEventListener('input', () => {
  ambientLight.intensity = parseFloat(ambientSlider.value) / 100 * 1.5;
});

warmthSlider.addEventListener('input', () => {
  const k = parseInt(warmthSlider.value);
  const col = kelvinToRGB(k);
  ambientLight.color.copy(col);
  sunLight.color.copy(col);
});

accentSliderEl.addEventListener('input', () => {
  accentLight.intensity = parseFloat(accentSliderEl.value) / 100 * 1.5;
});

// Mood presets
document.querySelectorAll('.mood-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const preset = btn.dataset.preset;
    if (preset === 'golden') {
      ambientSlider.value = 55;
      warmthSlider.value = 2800;
      accentSliderEl.value = 70;
    } else if (preset === 'daylight') {
      ambientSlider.value = 80;
      warmthSlider.value = 5500;
      accentSliderEl.value = 20;
    } else if (preset === 'night') {
      ambientSlider.value = 20;
      warmthSlider.value = 2400;
      accentSliderEl.value = 85;
    }
    ambientSlider.dispatchEvent(new Event('input'));
    warmthSlider.dispatchEvent(new Event('input'));
    accentSliderEl.dispatchEvent(new Event('input'));
  });
});

// ─── Prompt chips ─────────────────────────────────────────
document.querySelectorAll('.prompt-chip').forEach(chip => {
  chip.addEventListener('click', () => {
    promptInput.value = chip.dataset.prompt || '';
    promptInput.focus();
  });
});

// Generate button
generateBtn.addEventListener('click', () => {
  const p = promptInput.value.trim();
  if (!p) {
    promptInput.style.outline = '2px solid var(--accent)';
    setTimeout(() => promptInput.style.outline = '', 800);
    return;
  }
  generateRoom(p);
});

promptInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') generateBtn.click();
});

// ─── Loading helpers ──────────────────────────────────────
function showLoading(msg) {
  loadingText.textContent = msg || 'Loading…';
  loadingOverlay.style.display = 'flex';
}

function hideLoading() {
  loadingOverlay.style.display = 'none';
}

function setStatus(msg) {
  statusMsg.textContent = msg;
}

// ─── Render loop ──────────────────────────────────────────
const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);
  resizeRenderer();

  const dt = Math.min(clock.getDelta(), 0.1);

  if (isWalkthrough) {
    updateFPS(fpsClock.getDelta());
  } else {
    controls.update();
  }

  updateLabels();
  renderer.render(scene, camera);
}

// ─── Init ────────────────────────────────────────────────
function init() {
  // Check for prompt passed from landing page
  const params = new URLSearchParams(window.location.search);
  const autoPrompt = params.get('prompt');

  if (autoPrompt) {
    promptInput.value = autoPrompt;
    generateRoom(autoPrompt);
  } else {
    setStatus('Ready. Describe a room to get started.');
    // Show a default empty room
    buildRoom({
      room: { width: 4, depth: 4, style_prompt: 'empty room' },
      furniture: [],
      lights: [],
    });
  }

  animate();
}

init();