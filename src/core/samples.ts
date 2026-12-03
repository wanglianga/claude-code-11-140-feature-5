import { applyBox, applySingleCell } from './ops';
import { OctreeVolume } from './octree';
import { DEFAULT_MATERIALS, docFromVolume, parseAndBuild } from './project';
import { ProjectController } from './controller';
import type { ProjectDoc } from './types';
import type { Coord3 } from './types';

/**
 * Curated opening scene: a 128 domain with a 72^3 solid stone block, a tunnel
 * bored all the way through along X (a real through-hole), a plank deck and a
 * few repaired cells inside — the "dig a tunnel, look inside, patch a few
 * cells" narrative from the task brief.
 */
export function buildTunnelScene(): { doc: ProjectDoc; volume: OctreeVolume } {
  const size = 128 as const;
  const vol = new OctreeVolume(size, 0);

  // Solid block centred in the domain: [-36, 36)^3 (edge 72).
  applyBox(vol, [-36, -36, -36], [36, 36, 36], 1);

  // Tunnel through the whole block along X: bore Y ∈ [-8,8), Z ∈ [-6,6).
  applyBox(vol, [-36, -8, -6], [36, 8, 6], 0);

  // Plank deck along the tunnel floor: Y ∈ [-8,-6), spanning the bore.
  applyBox(vol, [-16, -8, -6], [16, -6, 6], 4);

  // Two oak support frames inside the tunnel (single-cell-thick X layers).
  applyBox(vol, [-12, -6, -6], [-11, 6, 6], 3);
  applyBox(vol, [11, -6, -6], [12, 6, 6], 3);

  // A few deliberately patched cells (gold markers + stone plug) that the
  // author can later add/delete individually.
  applySingleCell(vol, [0, -6, 0], 9);
  applySingleCell(vol, [0, -6, 1], 9);
  applySingleCell(vol, [2, -6, -1], 2);
  applySingleCell(vol, [-2, -6, 2], 2);
  applySingleCell(vol, [6, 5, 0], 8); // red brick repair on the tunnel ceiling

  const doc = docFromVolume(vol, DEFAULT_MATERIALS, { name: '隧道示范 · 128', revision: 0 });
  return { doc, volume: vol };
}

export function buildTunnelSample(): ProjectDoc {
  return buildTunnelScene().doc;
}

/** Ready-to-use controller for the tunnel sample (re-validates the doc). */
export function createTunnelController(): ProjectController {
  const { doc } = buildTunnelScene();
  const { volume } = parseAndBuild(JSON.parse(JSON.stringify(doc)));
  return new ProjectController(doc, volume);
}

/** Empty 128 project doc used by the benchmark runner. */
export function buildEmpty128(name: string): ProjectDoc {
  const vol = new OctreeVolume(128 as const, 0);
  return docFromVolume(vol, DEFAULT_MATERIALS, { name, revision: 0 });
}

/**
 * Two-room light-field teaching scene in a 32 domain.
 *
 * An 8³ stone shell (coordinates [0,8)³) is hollowed to a [1,7)³ interior and
 * split by a partition wall at x=4. A one-cell door at (4,1,3) connects the
 * two rooms, so light really travels through the opening instead of just
 * brightening the surfaces next to the lamp. The returned bake block already
 * carries the maximal legal analysis box [0,8)³, a white lamp in the left
 * room and a (swappable) dark lamp in the right room; attenuation is 0.6.
 */
export function buildLightRoomScene(): { doc: ProjectDoc; volume: OctreeVolume } {
  const size = 32 as const;
  const vol = new OctreeVolume(size, 0);

  // 8³ solid shell, then hollow the [1,7)³ interior.
  applyBox(vol, [0, 0, 0], [8, 8, 8], 1);
  applyBox(vol, [1, 1, 1], [7, 7, 7], 0);
  // Partition wall at x=4 spanning the interior.
  applyBox(vol, [4, 1, 1], [5, 7, 7], 2);
  // One-cell door through the partition at floor level.
  applySingleCell(vol, [4, 1, 3], 0);
  // A gold marker next to the door so face recolouring is easy to spot.
  applySingleCell(vol, [4, 1, 2], 9);

  const doc = docFromVolume(vol, DEFAULT_MATERIALS, { name: '光场双房小屋 · 32', revision: 0 });
  return { doc, volume: vol };
}

export function createLightRoomController(): ProjectController {
  const { doc } = buildLightRoomScene();
  const { volume } = parseAndBuild(JSON.parse(JSON.stringify(doc)));
  const ctrl = new ProjectController(doc, volume);
  const bake = ctrl.bake;
  bake.setBox([0, 0, 0], [8, 8, 8]);
  bake.setDefaultAttenuation(0.6);
  bake.addLamp([2, 3, 3], [1, 1, 1]); // white lamp in the left room
  bake.addLamp([6, 3, 3], [0, 0, 0]); // dark lamp in the right room (swap target)
  bake.prepare();
  return ctrl;
}

/**
 * Canonical calibration scene: two adjacent air cells whose other neighbours
 * are all solid, a = 0.6, E(cell1) = 1 and E(cell2) = 0. With the fixed /6
 * coupling the exact solution is L1 = 100/99, L2 = 10/99 per channel.
 */
export function buildCalibrationScene(): { doc: ProjectDoc; volume: OctreeVolume } {
  const size = 32 as const;
  const vol = new OctreeVolume(size, 0);
  // Solid block surrounding the two cells (and the analysis box border).
  applyBox(vol, [-1, -1, -1], [3, 2, 2], 1);
  applySingleCell(vol, [0, 0, 0], 0);
  applySingleCell(vol, [1, 0, 0], 0);
  const doc = docFromVolume(vol, DEFAULT_MATERIALS, { name: '双格标定 100/99 · 10/99', revision: 0 });
  return { doc, volume: vol };
}

export function createCalibrationController(): ProjectController {
  const { doc } = buildCalibrationScene();
  const { volume } = parseAndBuild(JSON.parse(JSON.stringify(doc)));
  const ctrl = new ProjectController(doc, volume);
  const bake = ctrl.bake;
  // Analysis box exactly covers the two air cells and their solid shell border.
  bake.setBox([-1, -1, -1], [3, 2, 2]);
  bake.setDefaultAttenuation(0.6);
  bake.addLamp([0, 0, 0], [1, 1, 1]);
  bake.addLamp([1, 0, 0], [0, 0, 0]);
  bake.prepare();
  return ctrl;
}

/** Coordinates the UI uses for the two-room demo (door / lamps). */
export const LIGHT_ROOM_POINTS: {
  box: { lo: Coord3; hi: Coord3 };
  door: Coord3;
  lampA: Coord3;
  lampB: Coord3;
} = {
  box: { lo: [0, 0, 0], hi: [8, 8, 8] },
  door: [4, 1, 3],
  lampA: [2, 3, 3],
  lampB: [6, 3, 3],
};
