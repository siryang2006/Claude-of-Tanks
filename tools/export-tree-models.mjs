// Export procedural trees from Claude-of-Tanks as GLB files for Godot.
// Usage: node tools/export-tree-models.mjs
import { createCanvas, ImageData } from "@napi-rs/canvas";
import * as THREE from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

// Shim browser Canvas API for Node.js
globalThis.document = {
  createElement(tag) {
    if (tag === "canvas") return createCanvas(1, 1);
    throw new Error("shim: no " + tag);
  }
};
globalThis.ImageData = ImageData;

// Shim FileReader for Node.js (used by GLTFExporter)
class FileReader {
  constructor() { this._result = null; }
  get result() { return this._result; }
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then(buf => {
      this._result = buf;
      if (this.onloadend) this.onloadend();
    });
  }
  readAsDataURL(blob) {
    blob.arrayBuffer().then(buf => {
      const base64 = Buffer.from(buf).toString("base64");
      this._result = "data:application/octet-stream;base64," + base64;
      if (this.onloadend) this.onloadend();
    });
  }
}
globalThis.FileReader = FileReader;

function mulberry32(a) {
  return function () {
    a |= 0;
    a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = t + Math.imul(t ^ (t >>> 7), 61 | t) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TREE_SURFACE_SIZE = 256;
const TREE_BARK_COLUMNS = 240;
const TREE_BARK_STYLES = 5;

function makeBarkAlbedo(seed) {
  const styles = TREE_BARK_STYLES;
  const s = TREE_SURFACE_SIZE;
  const w = s * styles;
  const cv = createCanvas(w, s);
  const ctx = cv.getContext("2d");
  const rng = mulberry32(seed);

  for (let sty = 0; sty < styles; sty++) {
    const ox = sty * s;
    const baseH = 26 + sty * 5;
    const baseS = 35 + sty * 2;
    const baseL = 22 + sty * 3;

    ctx.fillStyle = "hsl(" + baseH + ", " + baseS + "%, " + baseL + "%)";
    ctx.fillRect(ox, 0, s, s);

    // Vertical bark fissures
    for (let i = 0; i < 80; i++) {
      const x = ox + rng() * s;
      const y0 = rng() * s;
      const l = 20 + rng() * 200;
      ctx.save();
      ctx.strokeStyle = "hsla(" + (baseH + rng() * 10 - 5) + ", " + (baseS - 10) + "%, " + (baseL - 8) + "%, 0.5)";
      ctx.lineWidth = 1 + rng() * 2;
      ctx.beginPath();
      ctx.moveTo(x, y0);
      ctx.bezierCurveTo(
        x + rng() * 6 - 3, y0 + l * 0.33,
        x + rng() * 4 - 2, y0 + l * 0.66,
        x + rng() * 3 - 1.5, y0 + l
      );
      ctx.stroke();
      ctx.restore();
    }

    // Subtle horizontal grain
    for (let i = 0; i < 40; i++) {
      const y = rng() * s;
      ctx.strokeStyle = "hsla(" + (baseH + 5) + ", " + (baseS - 5) + "%, " + (baseL + 6) + "%, 0.12)";
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(ox + rng() * s * 0.3, y);
      ctx.lineTo(ox + s * 0.3 + rng() * s * 0.7, y);
      ctx.stroke();
    }

    // Lighter patches
    for (let i = 0; i < 15; i++) {
      const px = ox + rng() * s;
      const py = rng() * s;
      ctx.fillStyle = "hsla(" + (baseH + 2) + ", " + (baseS - 15) + "%, " + (baseL + 12) + "%, 0.2)";
      ctx.beginPath();
      ctx.ellipse(px, py, 4 + rng() * 12, 3 + rng() * 6, rng() * Math.PI, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

function prepareBarkSurface(geometry, atlasWidth) {
  const uv = geometry.getAttribute("uv");
  if (!uv) return;
  for (let i = 0; i < uv.count; i++) {
    let u = uv.getX(i);
    if (u < 0) {
      uv.setXY(i, (TREE_BARK_COLUMNS + 8) / atlasWidth, 0.5);
      continue;
    }
    const style = u >= 2 ? Math.min(Math.floor((u - 2) / 2), TREE_BARK_STYLES - 1) : 0;
    const frac = u >= 2 ? Math.max(0, Math.min(1, u - 2 - Math.floor((u - 2) / 2) * 2)) : u;
    uv.setX(i, (style * TREE_SURFACE_SIZE + 2 + frac * (TREE_BARK_COLUMNS - 4)) / atlasWidth);
  }
}

async function main() {
  const [
    { growTreeSkeleton, emitBranchGeometry, emitLeafCards, TREE_GROWTH_PROFILES, weldGrownGeometry, GROWTH_SPECIES },
    { makeSprayAtlas, makePalmFrondAtlas, SPRAY_ATLAS_TILES },
  ] = await Promise.all([
    import("../src/world/treeGrowth.ts"),
    import("../src/world/treeSprayAtlas.ts"),
  ]);

  const outDir = resolve("tools/exported-trees");
  mkdirSync(outDir, { recursive: true });

  const barkTex = makeBarkAlbedo(42);
  const barkAtlasWidth = TREE_SURFACE_SIZE * TREE_BARK_STYLES;

  // Species included in the combined tree_animate.glb
  const speciesList = [
    "oak", "poplar", "pine", "spruce", "birch", "willow",
    "acacia", "fir", "cedar", "cypress", "aspen",
  ];

  const scene = new THREE.Scene();
  const texCache = new Map();
  const allGroups = [];

  for (let i = 0; i < speciesList.length; i++) {
    const species = speciesList[i];
    const profile = TREE_GROWTH_PROFILES[species];
    const seed = 200 + i * 13;
    const variant = i % 3;
    const rng = mulberry32(seed);

    // Generate tree geometry
    const skeleton = growTreeSkeleton(species, rng, { variant, tier: "desktop" });

    const woodGeo = emitBranchGeometry(skeleton, {
      tint: profile.barkTint,
      topTint: profile.barkTopTint,
      barkStyle: profile.bark,
      rng: mulberry32(seed ^ 0x77),
      tier: "desktop",
    });

    const cardsGeo = emitLeafCards(skeleton, {
      tint: function() { return [0.5, 0.62, 0.38]; },
      tiles: SPRAY_ATLAS_TILES,
      rng: mulberry32(seed ^ 0x99),
    });

    const trunkMerged = mergeGeometries([woodGeo], false);
    const trunkGeo = weldGrownGeometry(trunkMerged);
    const foliageGeo = weldGrownGeometry(cardsGeo);

    prepareBarkSurface(trunkGeo, barkAtlasWidth);

    const vertsW = trunkGeo.getAttribute("position") ? trunkGeo.getAttribute("position").count : 0;
    const vertsF = foliageGeo.getAttribute("position") ? foliageGeo.getAttribute("position").count : 0;
    console.log("[tree] " + species.padEnd(10) + " trunk: " + String(vertsW).padStart(5) + " verts  foliage: " + String(vertsF).padStart(5) + " verts");

    // Bark material
    const barkMat = new THREE.MeshStandardMaterial({
      map: barkTex, vertexColors: true, roughness: 0.92, metalness: 0.0,
    });
    const trunkMesh = new THREE.Mesh(trunkGeo, barkMat);
    trunkMesh.name = "trunk";

    // Foliage material
    let foliageTex = texCache.get(species);
    if (!foliageTex) {
      if (species === "palm") {
        foliageTex = makePalmFrondAtlas(mulberry32(seed + 51), 512, null);
      } else {
        foliageTex = makeSprayAtlas(species, mulberry32(seed + 51), 512, null, 0);
      }
      foliageTex.colorSpace = THREE.SRGBColorSpace;
      foliageTex.minFilter = THREE.LinearMipmapLinearFilter;
      foliageTex.magFilter = THREE.LinearFilter;
      foliageTex.generateMipmaps = true;
      foliageTex.needsUpdate = true;
      texCache.set(species, foliageTex);
    }

    const foliageMat = new THREE.MeshStandardMaterial({
      map: foliageTex, vertexColors: true, alphaTest: 0.5, transparent: true,
      side: THREE.DoubleSide, roughness: 0.75, metalness: 0.0, depthWrite: true,
    });
    const foliageMesh = new THREE.Mesh(foliageGeo, foliageMat);
    foliageMesh.name = "foliage";

    // Group trunk + foliage together as one tree variant
    const treeGroup = new THREE.Group();
    treeGroup.name = "tree_" + i + "_" + species;
    treeGroup.add(trunkMesh);
    treeGroup.add(foliageMesh);
    scene.add(treeGroup);
    allGroups.push(treeGroup);
  }

  // Export as binary GLB
  const exporter = new GLTFExporter();
  const glbData = await new Promise(function(resolve, reject) {
    exporter.parse(scene, resolve, reject, {
      binary: true, embedImages: true, animations: [],
    });
  });

  const outPath = resolve(outDir, "tree_animate.glb");
  writeFileSync(outPath, Buffer.from(glbData));
  const kb = (glbData.byteLength / 1024).toFixed(1);
  console.log("\n[export] " + outPath + " (" + kb + " KB)");

  // Cleanup
  scene.traverse(function(c) {
    if (c.geometry) c.geometry.dispose();
    if (c.material) { if (c.material.map) c.material.map.dispose(); c.material.dispose(); }
  });
  texCache.forEach(function(t) { t.dispose(); });
  barkTex.dispose();

  console.log("Done!");
}

main().catch(function(e) {
  console.error("Export failed:", e);
  process.exit(1);
});
