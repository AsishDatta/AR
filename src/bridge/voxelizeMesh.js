/**
 * Coarse occupancy from a closed triangle mesh already baked to AR metres.
 * Used when the bridge does not advertise vertebra_mask volumes so cut faces
 * still show solid bone instead of a hollow STL shell.
 */

/**
 * @param {import("three").BufferGeometry} geometry
 * @param {{ maxDim?: number }} [opts]
 * @returns {{ occupancy: Uint8Array, dims: [number, number, number], originAr: [number, number, number], spacingAr: [number, number, number] }}
 */
export function voxelizeGeometryAr(geometry, { maxDim = 56 } = {}) {
  geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  if (!box || box.isEmpty()) {
    throw new Error("Cannot voxelize empty geometry.");
  }

  const pad = 0.0015; // metres
  const min = [box.min.x - pad, box.min.y - pad, box.min.z - pad];
  const max = [box.max.x + pad, box.max.y + pad, box.max.z + pad];
  const extent = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const longest = Math.max(extent[0], extent[1], extent[2], 1e-6);
  const step = longest / Math.max(8, maxDim - 1);
  const nx = Math.max(8, Math.min(maxDim, Math.ceil(extent[0] / step) + 1));
  const ny = Math.max(8, Math.min(maxDim, Math.ceil(extent[1] / step) + 1));
  const nz = Math.max(8, Math.min(maxDim, Math.ceil(extent[2] / step) + 1));
  const sx = extent[0] / Math.max(1, nx - 1);
  const sy = extent[1] / Math.max(1, ny - 1);
  const sz = extent[2] / Math.max(1, nz - 1);

  const pos = geometry.attributes.position;
  const index = geometry.index;
  const triCount = index ? index.count / 3 : pos.count / 3;
  const tris = new Float32Array(triCount * 9);
  for (let t = 0; t < triCount; t++) {
    let i0;
    let i1;
    let i2;
    if (index) {
      i0 = index.getX(t * 3);
      i1 = index.getX(t * 3 + 1);
      i2 = index.getX(t * 3 + 2);
    } else {
      i0 = t * 3;
      i1 = t * 3 + 1;
      i2 = t * 3 + 2;
    }
    const o = t * 9;
    tris[o] = pos.getX(i0);
    tris[o + 1] = pos.getY(i0);
    tris[o + 2] = pos.getZ(i0);
    tris[o + 3] = pos.getX(i1);
    tris[o + 4] = pos.getY(i1);
    tris[o + 5] = pos.getZ(i1);
    tris[o + 6] = pos.getX(i2);
    tris[o + 7] = pos.getY(i2);
    tris[o + 8] = pos.getZ(i2);
  }

  // Surface stamp: mark voxels that intersect any triangle AABB (conservative shell).
  const shell = new Uint8Array(nx * ny * nz);
  const stampRadius = 1; // voxels
  for (let t = 0; t < triCount; t++) {
    const o = t * 9;
    const ax = tris[o];
    const ay = tris[o + 1];
    const az = tris[o + 2];
    const bx = tris[o + 3];
    const by = tris[o + 4];
    const bz = tris[o + 5];
    const cx = tris[o + 6];
    const cy = tris[o + 7];
    const cz = tris[o + 8];
    const tminX = Math.min(ax, bx, cx);
    const tminY = Math.min(ay, by, cy);
    const tminZ = Math.min(az, bz, cz);
    const tmaxX = Math.max(ax, bx, cx);
    const tmaxY = Math.max(ay, by, cy);
    const tmaxZ = Math.max(az, bz, cz);
    let i0 = Math.floor((tminX - min[0]) / sx) - stampRadius;
    let i1 = Math.ceil((tmaxX - min[0]) / sx) + stampRadius;
    let j0 = Math.floor((tminY - min[1]) / sy) - stampRadius;
    let j1 = Math.ceil((tmaxY - min[1]) / sy) + stampRadius;
    let k0 = Math.floor((tminZ - min[2]) / sz) - stampRadius;
    let k1 = Math.ceil((tmaxZ - min[2]) / sz) + stampRadius;
    i0 = Math.max(0, i0);
    j0 = Math.max(0, j0);
    k0 = Math.max(0, k0);
    i1 = Math.min(nx - 1, i1);
    j1 = Math.min(ny - 1, j1);
    k1 = Math.min(nz - 1, k1);
    for (let k = k0; k <= k1; k++) {
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          shell[i + nx * (j + ny * k)] = 1;
        }
      }
    }
  }

  // Interior fill: for each (j,k) row along +X, even-odd span fill from shell hits.
  const occ = new Uint8Array(nx * ny * nz);
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const hits = [];
      for (let i = 0; i < nx; i++) {
        if (shell[i + nx * (j + ny * k)]) hits.push(i);
      }
      if (hits.length < 2) {
        for (const i of hits) occ[i + nx * (j + ny * k)] = 1;
        continue;
      }
      // Pair consecutive shell runs into filled spans (closed mesh approx).
      let p = 0;
      while (p < hits.length) {
        const a = hits[p];
        let b = a;
        while (p + 1 < hits.length && hits[p + 1] <= b + 2) {
          p += 1;
          b = hits[p];
        }
        // Look for next separate shell cluster as the far wall.
        let q = p + 1;
        if (q >= hits.length) {
          for (let i = a; i <= b; i++) occ[i + nx * (j + ny * k)] = 1;
          break;
        }
        const c = hits[q];
        let d = c;
        while (q + 1 < hits.length && hits[q + 1] <= d + 2) {
          q += 1;
          d = hits[q];
        }
        for (let i = a; i <= d; i++) occ[i + nx * (j + ny * k)] = 1;
        p = q + 1;
      }
    }
  }

  // Ensure shell voxels stay occupied.
  for (let i = 0; i < occ.length; i++) {
    if (shell[i]) occ[i] = 1;
  }

  if (!occ.some((v) => v)) {
    throw new Error("Voxelization produced empty occupancy.");
  }

  return {
    occupancy: occ,
    dims: [nx, ny, nz],
    originAr: min,
    spacingAr: [sx, sy, sz],
  };
}
