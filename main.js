import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { STLExporter } from "three/addons/exporters/STLExporter.js";
import { BufferGeometryUtils } from "three/addons/utils/BufferGeometryUtils.js";

/*
  main.js (updated)
  - allows uploading .nc files (drag & drop or file input)
  - attempts to parse NetCDF using netcdfjs (loaded as a global script)
  - builds a terrain mesh, creates a base sized to terrain footprint (base thickness independent of model scale)
  - allows X/Y/Z scaling via sliders + number inputs
  - exports merged STL (terrain + base) for 3D printing
*/

// DOM
const viewer = document.getElementById("viewer");
const fileInput = document.getElementById("fileInput");
const dropZone = document.getElementById("dropZone");
const fileList = document.getElementById("fileList");
const downloadStlBtn = document.getElementById("downloadStlBtn");

const scaleXRange = document.getElementById("scaleXRange");
const scaleXNumber = document.getElementById("scaleXNumber");
const scaleYRange = document.getElementById("scaleYRange");
const scaleYNumber = document.getElementById("scaleYNumber");
const scaleZRange = document.getElementById("scaleZRange");
const scaleZNumber = document.getElementById("scaleZNumber");
const baseThicknessRange = document.getElementById("baseThicknessRange");
const baseThicknessNumber = document.getElementById("baseThicknessNumber");

/* Three.js setup */
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xf0f0f0);

const camera = new THREE.PerspectiveCamera(45, viewer.clientWidth / viewer.clientHeight, 0.1, 2000);
camera.position.set(2.5, 2.5, 2.5);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(viewer.clientWidth, viewer.clientHeight);
renderer.setPixelRatio(window.devicePixelRatio);
viewer.appendChild(renderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0,0,0);
controls.update();

const ambient = new THREE.AmbientLight(0xffffff, 0.6);
scene.add(ambient);
const dir = new THREE.DirectionalLight(0xffffff, 0.8);
dir.position.set(5,10,7);
scene.add(dir);

window.addEventListener("resize", ()=> {
  const w = viewer.clientWidth; const h = viewer.clientHeight;
  camera.aspect = w/h; camera.updateProjectionMatrix(); renderer.setSize(w,h);
});

// group that holds terrain; scale applied to this group
const modelGroup = new THREE.Group();
scene.add(modelGroup);

let terrainMesh = null;
let baseMesh = null;
let currentData = null; // store parsed data for re-generation

// --- Utilities: NetCDF parsing with multiple fallbacks ---
function tryParseNetCDF(arrayBuffer) {
  // netcdfjs exposes 'netcdfjs' global (UMD) or 'NetCDFReader' constructor; try multiple ways
  try {
    if (window.netcdfjs && typeof window.netcdfjs.NetCDFReader === "function") {
      const reader = new window.netcdfjs.NetCDFReader(arrayBuffer);
      return reader;
    }
    if (typeof window.NetCDFReader === "function") {
      return new window.NetCDFReader(arrayBuffer);
    }
    if (window.ncdump) {
      // unlikely
      return new window.ncdump.NetCDFReader(arrayBuffer);
    }
    throw new Error("No NetCDF reader found in global scope. Ensure netcdfjs is loaded.");
  } catch (err) {
    throw err;
  }
}

// Reader helper to extract a 2D variable and optional lat/lon
function extractGridFromReader(reader) {
  // This code tries common reader APIs (netcdfjs v1.x)
  // netcdfjs: reader.variables is array-like with objects {name, dimensions, size, ...}
  // and reader.getDataVariable(name) returns typed array.
  if (!reader) throw new Error("reader is null");

  // attempt to inspect variables
  const vars = reader.variables || reader.getVariables?.() || [];
  // normalize to array of {name, dimensions}
  let varList = [];
  if (Array.isArray(vars)) {
    varList = vars.map(v => {
      if (typeof v === "string") return { name: v };
      return v;
    });
  } else {
    // try keys
    varList = Object.keys(vars).map(n => ({ name: n }));
  }

  // find candidate 2D variable (elevation)
  let elevVar = null;
  for (const v of varList) {
    // attempt to get variable metadata
    let meta = v;
    if (!meta.dimensions && reader.getVariable) {
      try { meta = reader.getVariable(v.name) || v; } catch(e) {}
    }
    const dims = meta.dimensions || meta.dim || meta.shape || [];
    if (Array.isArray(dims) && dims.length === 2) {
      elevVar = v.name; break;
    }
  }
  if (!elevVar) {
    // fallback: pick first variable that yields a 2D array when retrieved
    for (const v of varList) {
      try {
        const data = reader.getDataVariable ? reader.getDataVariable(v.name) : reader.getDataVariable?.(v.name);
        if (!data) continue;
        // if flatten length matches product of two dims: reader.dimensions?
        // Try to inspect meta shape
        const meta = reader.getVariable ? reader.getVariable(v.name) : (v.shape ? v : null);
        if (meta && meta.dimensions && meta.dimensions.length===2) { elevVar = v.name; break; }
        // else assume it's 2D if it's an array of arrays
        if (Array.isArray(data) && Array.isArray(data[0])) { elevVar = v.name; break; }
      } catch(e) {}
    }
  }

  if (!elevVar) throw new Error("Could not find a 2D variable in the NetCDF file.");

  // Read elevation data
  let elevData = null;
  try {
    // netcdfjs: reader.getDataVariable(name) or reader.getDataVariable returns typed array flattened row-major
    if (typeof reader.getDataVariable === "function") {
      elevData = reader.getDataVariable(elevVar);
    } else if (typeof reader.getDataVariable === "object" && reader.getDataVariable[elevVar]) {
      elevData = reader.getDataVariable[elevVar];
    } else if (reader.getDataVariable) {
      elevData = reader.getDataVariable(elevVar);
    } else if (reader.getVariable) {
      const meta = reader.getVariable(elevVar);
      elevData = meta.readSlice ? meta.readSlice() : meta.data;
    }
  } catch (e) {
    console.warn("fallback reading variable via reader.variables array access", e);
  }

  // netcdfjs often returns a typed array flat; we need dimensions sizes
  let nLat = 0, nLon = 0, lat = null, lon = null;

  // try to get dimension lengths
  const dimsInfo = reader.dimensions || reader.getDimensions?.() || {};
  // netcdfjs: reader.dimensions is array of {name, size}
  if (Array.isArray(dimsInfo) && dimsInfo.length >= 2) {
    // assume last two dims are lon,lat etc
    nLat = dimsInfo[0].size || dimsInfo[0].length || dimsInfo[0].size;
    nLon = dimsInfo[1].size || dimsInfo[1].length || dimsInfo[1].size;
  } else if (reader.getVariable) {
    const meta = reader.getVariable(elevVar);
    if (meta && meta.dimensions) {
      nLat = meta.dimensions[0].length || meta.dimensions[0].size || meta.dimensions[0].length;
      nLon = meta.dimensions[1].length || meta.dimensions[1].size || meta.dimensions[1].length;
    } else if (meta && meta.shape) {
      nLat = meta.shape[0]; nLon = meta.shape[1];
    }
  }

  // If elevData is nested array (array of rows), use lengths
  if (Array.isArray(elevData) && Array.isArray(elevData[0])) {
    nLat = elevData.length; nLon = elevData[0].length;
  }

  // If no dims found, attempt to infer from variables like 'lat' and 'lon'
  if ((!nLat || !nLon) && reader.variables) {
    // try to find lat/lon variables
    let latVar = null, lonVar = null;
    for (const v of reader.variables) {
      const name = v.name || v;
      if (/^lat/i.test(name)) latVar = name;
      if (/^lon/i.test(name)) lonVar = name;
    }
    try {
      if (latVar) lat = reader.getDataVariable ? reader.getDataVariable(latVar) : reader.getVariable(latVar).data;
      if (lonVar) lon = reader.getDataVariable ? reader.getDataVariable(lonVar) : reader.getVariable(lonVar).data;
      if (lat && lon) { nLat = lat.length; nLon = lon.length; }
    } catch(e) {}
  }

  // If we still have flat typed array and dimensions unknown, try square-ish guess
  if ((!nLat || !nLon) && elevData && elevData.length) {
    const len = elevData.length;
    const approx = Math.round(Math.sqrt(len));
    if (approx * approx === len) { nLat = approx; nLon = approx; }
    else {
      // try find factors
      for (let c = Math.min(1024, len); c>=2; c--) {
        if (len % c === 0) { nLat = c; nLon = len / c; break; }
      }
    }
  }

  if (!nLat || !nLon) throw new Error("Could not determine grid dimensions for elevation data.");

  // Build 2D elevation array in row-major [nLat][nLon]
  let elevation = [];
  if (Array.isArray(elevData) && Array.isArray(elevData[0])) {
    elevation = elevData.map(r => Array.from(r));
  } else {
    // typed array flatten
    const arr = Array.from(elevData);
    // assume row-major arranged [lat][lon] consecutive
    for (let i=0;i<nLat;i++) {
      const row = arr.slice(i*nLon, (i+1)*nLon);
      elevation.push(row);
    }
  }

  // lat/lon arrays: if present, ensure they are plain JS arrays
  if (lat && lat.length) lat = Array.from(lat);
  if (lon && lon.length) lon = Array.from(lon);

  return { elevation, lat, lon };
}

// --- Geometry construction ---
function buildTerrainMeshFromGrid(elevation) {
  const nLat = elevation.length;
  const nLon = elevation[0].length;
  const widthSegments = nLon - 1, heightSegments = nLat - 1;
  const width = 1.0, height = 1.0;

  const geometry = new THREE.PlaneGeometry(width, height, widthSegments, heightSegments);
  const positions = geometry.attributes.position;
  const vertexCount = positions.count;

  // compute min/max for normalization
  let minElev = Infinity, maxElev = -Infinity;
  for (let i=0;i<nLat;i++) for (let j=0;j<nLon;j++) {
    const v = Number(elevation[i][j]);
    if (!Number.isFinite(v)) continue;
    if (v < minElev) minElev = v;
    if (v > maxElev) maxElev = v;
  }
  if (!isFinite(minElev)) minElev = 0;
  if (!isFinite(maxElev)) maxElev = 1;

  const range = maxElev - minElev || 1;
  const zScaleBase = 0.3 / range;

  for (let i=0;i<vertexCount;i++) {
    const ix = i % (widthSegments + 1);
    const iy = Math.floor(i / (widthSegments + 1));
    const elev = Number(elevation[iy][ix]);
    const z = (elev - minElev) * zScaleBase;
    positions.setZ(i, z);
  }
  positions.needsUpdate = true;
  geometry.computeVertexNormals();

  const material = new THREE.MeshStandardMaterial({ color:0x6688aa, side:THREE.DoubleSide });
  const mesh = new THREE.Mesh(geometry, material);
  // center XY and bring lowest z to 0
  geometry.computeBoundingBox();
  const bbox = geometry.boundingBox;
  const offsetX = (bbox.min.x + bbox.max.x) / 2;
  const offsetY = (bbox.min.y + bbox.max.y) / 2;
  const offsetZ = bbox.min.z;
  mesh.position.set(-offsetX, -offsetY, -offsetZ);
  mesh.rotateX(-Math.PI/2); // make Y up -> we want Z up; ensure plane orientation correct
  // Note: rotation might require adjustment depending on input arrangement
  return mesh;
}

// create base mesh sized to the modelGroup's world bounding box; thickness applied along Z
function createBaseForModel(modelGroup, thickness) {
  const bbox = new THREE.Box3().setFromObject(modelGroup);
  const size = new THREE.Vector3(); const center = new THREE.Vector3();
  bbox.getSize(size); bbox.getCenter(center);
  const geom = new THREE.BoxGeometry(size.x, thickness, size.z); // note: BoxGeometry(width, height, depth) where y is vertical
  const mat = new THREE.MeshStandardMaterial({ color:0x666666 });
  const mesh = new THREE.Mesh(geom, mat);
  // place so top of base aligns with bbox.min.y (assuming y is up after rotation)
  const topY = bbox.min.y;
  mesh.position.set(center.x, topY - thickness/2, center.z);
  return mesh;
}

// Update or create base with given thickness (thickness in world units)
function updateBase(thickness) {
  if (!modelGroup) return;
  if (baseMesh) {
    baseMesh.geometry.dispose();
    scene.remove(baseMesh);
    baseMesh = null;
  }
  baseMesh = createBaseForModel(modelGroup, thickness);
  scene.add(baseMesh);
}

// Merge and export STL (terrain + base) into single mesh
function exportMergedSTL() {
  if (!terrainMesh) { alert("地形データが読み込まれていません"); return; }
  if (!baseMesh) { alert("土台がありません"); return; }

  terrainMesh.updateMatrixWorld(true);
  baseMesh.updateMatrixWorld(true);

  // prepare geometries in world coordinates
  const g1 = terrainMesh.geometry.clone();
  g1.applyMatrix4(terrainMesh.matrixWorld);

  const g2 = baseMesh.geometry.clone();
  g2.applyMatrix4(baseMesh.matrixWorld);

  const merged = BufferGeometryUtils.mergeBufferGeometries([g1, g2], true);
  merged.computeVertexNormals();

  const mergedMesh = new THREE.Mesh(merged, new THREE.MeshStandardMaterial());
  const exporter = new STLExporter();
  const stl = exporter.parse(mergedMesh);
  const blob = new Blob([stl], { type: "application/vnd.ms-pki.stl" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = "terrain_with_base.stl";
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

// ---------------------------------
// File handling: drag/drop and input
// ---------------------------------
function handleFileArrayBuffer(name, arrayBuffer) {
  fileList.textContent = "ロード中: " + name;
  try {
    const reader = tryParseNetCDF(arrayBuffer);
    const grid = extractGridFromReader(reader); // {elevation, lat, lon}

    currentData = grid;
    // remove old meshes
    if (terrainMesh) { modelGroup.remove(terrainMesh); terrainMesh.geometry.dispose(); terrainMesh = null; }
    if (baseMesh) { scene.remove(baseMesh); baseMesh.geometry.dispose(); baseMesh = null; }

    terrainMesh = buildTerrainMeshFromGrid(grid.elevation);

    // add to model group; ensure upright axis: we rotated plane in builder
    modelGroup.add(terrainMesh);

    // reset scale to 1
    modelGroup.scale.set(1,1,1);
    scaleXRange.value = scaleXNumber.value = 1;
    scaleYRange.value = scaleYNumber.value = 1;
    scaleZRange.value = scaleZNumber.value = 1;

    // create base with current thickness
    const thickness = parseFloat(baseThicknessNumber.value) || parseFloat(baseThicknessRange.value) || 5;
    updateBase(thickness);

    // enable download
    downloadStlBtn.disabled = false;

    // adjust camera to fit model
    const box = new THREE.Box3().setFromObject(modelGroup);
    const size = new THREE.Vector3(); box.getSize(size);
    const maxSize = Math.max(size.x, size.y, size.z);
    const dist = Math.max(maxSize*2, 2.0);
    camera.position.set(dist, dist, dist);
    controls.target.set(0,0,0);
    controls.update();

    fileList.textContent = "読み込み完了: " + name + "  (grid: " + grid.elevation.length + " x " + grid.elevation[0].length + ")";
  } catch (err) {
    console.error(err);
    fileList.textContent = "読み込みエラー: " + (err.message || err);
    alert("NetCDF 読み込みに失敗しました。コンソールを確認してください。");
  }
}

function handleFile(file) {
  const reader = new FileReader();
  reader.onload = function(e) {
    const ab = e.target.result;
    handleFileArrayBuffer(file.name, ab);
  };
  reader.onerror = function(e) {
    alert("ファイル読み込み失敗");
  };
  reader.readAsArrayBuffer(file);
}

dropZone.addEventListener("dragover", (e)=> { e.preventDefault(); dropZone.style.borderColor="#888"; });
dropZone.addEventListener("dragleave", (e)=> { e.preventDefault(); dropZone.style.borderColor="#bbb"; });
dropZone.addEventListener("drop", (e)=> {
  e.preventDefault();
  dropZone.style.borderColor="#bbb";
  const f = e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) { handleFile(f); }
});

fileInput.addEventListener("change", (e)=> {
  const f = e.target.files && e.target.files[0];
  if (f) handleFile(f);
});

// UI: scale controls
function bindScale(rangeEl, numEl, axis) {
  const onRange = ()=> {
    const v = parseFloat(rangeEl.value);
    numEl.value = v;
    const sx = axis === "x" ? v : modelGroup.scale.x;
    const sy = axis === "y" ? v : modelGroup.scale.y;
    const sz = axis === "z" ? v : modelGroup.scale.z;
    modelGroup.scale.set(sx, sy, sz);
    // recompute base to follow scaled footprint (but thickness independent)
    const thickness = parseFloat(baseThicknessNumber.value) || parseFloat(baseThicknessRange.value) || 5;
    updateBase(thickness);
  };
  const onNum = ()=> {
    let v = parseFloat(numEl.value);
    if (Number.isNaN(v)) v = 1;
    rangeEl.value = v;
    const sx = axis === "x" ? v : modelGroup.scale.x;
    const sy = axis === "y" ? v : modelGroup.scale.y;
    const sz = axis === "z" ? v : modelGroup.scale.z;
    modelGroup.scale.set(sx, sy, sz);
    const thickness = parseFloat(baseThicknessNumber.value) || parseFloat(baseThicknessRange.value) || 5;
    updateBase(thickness);
  };
  rangeEl.addEventListener("input", onRange);
  numEl.addEventListener("change", onNum);
}

bindScale(scaleXRange, scaleXNumber, "x");
bindScale(scaleYRange, scaleYNumber, "y");
bindScale(scaleZRange, scaleZNumber, "z");

baseThicknessRange.addEventListener("input", (e)=> {
  const v = parseFloat(e.target.value);
  baseThicknessNumber.value = v;
  updateBase(v);
});
baseThicknessNumber.addEventListener("change", (e)=> {
  let v = parseFloat(e.target.value); if (Number.isNaN(v)) v = 5;
  baseThicknessRange.value = v;
  updateBase(v);
});

downloadStlBtn.addEventListener("click", ()=> {
  exportMergedSTL();
});

// initial instructions
fileList.textContent = "NC ファイルをアップロードしてください (.nc)";
renderer.setClearColor(0xf0f0f0);

// render loop
function animate() { requestAnimationFrame(animate); renderer.render(scene,camera); }
animate();
