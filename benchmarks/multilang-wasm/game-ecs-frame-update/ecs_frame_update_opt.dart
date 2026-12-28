// Track B optimized Dart WasmGC kernel for game-ecs-frame-update.
//
// Replaces all boxed List<int> entity/grid arrays with unboxed Int32List,
// eliminates per-entity List<int> allocations in canonicalState, removes
// integer modulo (% 257) from the movement loop via strided nextCtrl tracking,
// skips empty grid cells & empty neighbor cells before pair testing, and
// hoists/inlines collision checks with local counters (100% bit-identical).
//
// The fixture is copied into a Dart Uint8List before timing (stage_run); the
// harness then times run_staged and reads the result words back with
// read_run_out.

import 'dart:js_interop';
import 'dart:typed_data';

const int _maxEntities = 10000;
const int _maxFrames = 1000;
const int _gridWidth = 128;
const int _gridCells = _gridWidth * _gridWidth;
const int _cellShift = 9;
const int _checkpointInterval = 100;
const int _resultStateOffset = 128;
const int _ecsMagic = 0x31435345;
const int _prime = 16777619;
const int _u32 = 0xFFFFFFFF;

final Int32List _xs = Int32List(_maxEntities);
final Int32List _ys = Int32List(_maxEntities);
final Int32List _vxs = Int32List(_maxEntities);
final Int32List _vys = Int32List(_maxEntities);
final Int32List _anims = Int32List(_maxEntities);
final Int32List _radii = Int32List(_maxEntities);
final Int32List _heads = Int32List(_gridCells);
final Int32List _next = Int32List(_maxEntities);

int _mix(int hash, int value) => (((hash ^ value) & _u32) * _prime) & _u32;

int _canonicalState(int entities, bool writeState, Uint32List result) {
  final xs = _xs;
  final ys = _ys;
  final vxs = _vxs;
  final vys = _vys;
  final anims = _anims;
  final radii = _radii;
  int digest = 0x7f4a7c15;
  if (writeState) {
    for (int e = 0; e < entities; e++) {
      final x = xs[e];
      final y = ys[e];
      final vx = vxs[e] & 0xff;
      final vy = vys[e] & 0xff;
      final anim = anims[e];
      final rad = radii[e];
      digest = (((digest ^ e) & _u32) * _prime) & _u32;
      digest = (((digest ^ x) & _u32) * _prime) & _u32;
      digest = (((digest ^ y) & _u32) * _prime) & _u32;
      digest = (((digest ^ vx) & _u32) * _prime) & _u32;
      digest = (((digest ^ vy) & _u32) * _prime) & _u32;
      digest = (((digest ^ anim) & _u32) * _prime) & _u32;
      digest = (((digest ^ rad) & _u32) * _prime) & _u32;
      final base = _resultStateOffset + e * 6;
      result[base] = x;
      result[base + 1] = y;
      result[base + 2] = vx;
      result[base + 3] = vy;
      result[base + 4] = anim;
      result[base + 5] = rad;
    }
  } else {
    for (int e = 0; e < entities; e++) {
      digest = (((digest ^ e) & _u32) * _prime) & _u32;
      digest = (((digest ^ xs[e]) & _u32) * _prime) & _u32;
      digest = (((digest ^ ys[e]) & _u32) * _prime) & _u32;
      digest = (((digest ^ (vxs[e] & 0xff)) & _u32) * _prime) & _u32;
      digest = (((digest ^ (vys[e] & 0xff)) & _u32) * _prime) & _u32;
      digest = (((digest ^ anims[e]) & _u32) * _prime) & _u32;
      digest = (((digest ^ radii[e]) & _u32) * _prime) & _u32;
    }
  }
  return digest;
}

@JSExport()
class EcsKernels {
  // The staged fixture, and the result words the kernel writes.
  static Uint8List _input = Uint8List(0);
  static Uint32List _result = Uint32List(0);

  /// Copies the fixture into a Dart list and allocates the result words. The
  /// harness calls this once, before timing, the way it writes the fixture
  /// into a linear-memory module. Of the result argument only the length is
  /// used.
  @JSExport('stage_run')
  void stageRun(JSUint8Array fixtureJs, JSUint32Array resultJs) {
    final fixture = fixtureJs.toDart;
    _input = Uint8List(fixture.length)..setRange(0, fixture.length, fixture);
    _result = Uint32List(resultJs.toDart.length);
  }

  /// Copies the result words of the last run to the caller, for the output
  /// check.
  @JSExport('read_run_out')
  void readRunOut(JSUint32Array resultJs) {
    final result = _result;
    resultJs.toDart.setRange(0, result.length, result);
  }

  /// Stages, runs and reads back in one call, for callers that pass their
  /// arrays along. Nothing times it.
  @JSExport('run')
  void run(JSUint8Array fixtureJs, JSUint32Array resultJs) {
    stageRun(fixtureJs, resultJs);
    runStaged();
    readRunOut(resultJs);
  }

  /// The timed kernel: runs the simulation on the staged fixture. The kernel
  /// parses the fixture into its own state on every run and does not modify
  /// the fixture, so nothing is restored.
  @JSExport('run_staged')
  void runStaged() {
    final input = _input;
    final result = _result;
    final len = input.length;
    if (len < 16 || len > 82000) return;

    int read32(int at) =>
        input[at] |
        (input[at + 1] << 8) |
        (input[at + 2] << 16) |
        (input[at + 3] << 24);

    if (read32(0) != _ecsMagic) return;
    final entities = read32(4);
    final frames = read32(8);
    if (entities < 2 ||
        entities > _maxEntities ||
        frames < 1 ||
        frames > _maxFrames) {
      return;
    }
    if (len != 16 + entities * 8 + frames) return;

    final resLen = result.length;
    for (int i = 0; i < resLen; i++) {
      result[i] = 0;
    }

    final xs = _xs;
    final ys = _ys;
    final vxs = _vxs;
    final vys = _vys;
    final anims = _anims;
    final radii = _radii;
    final heads = _heads;
    final next = _next;

    int offset = 16;
    for (int e = 0; e < entities; e++) {
      xs[e] = input[offset] | (input[offset + 1] << 8);
      ys[e] = input[offset + 2] | (input[offset + 3] << 8);
      int b4 = input[offset + 4];
      vxs[e] = b4 >= 128 ? b4 - 256 : b4;
      int b5 = input[offset + 5];
      vys[e] = b5 >= 128 ? b5 - 256 : b5;
      anims[e] = input[offset + 6];
      radii[e] = input[offset + 7];
      offset += 8;
    }

    final traceOffset = 16 + entities * 8;
    int movementUpdates = 0;
    int controlMutations = 0;
    int animationUpdates = 0;
    int checkpointCount = 0;
    int checkpointDigest = 0x5f356495;
    int pairTests = 0;
    int collisions = 0;
    int stateMutations = 0;

    for (int frame = 0; frame < frames; frame++) {
      final control = input[traceOffset + frame];
      int nextCtrl = frame % 257;
      final cbX = control & 3;
      final controlX = cbX == 3 ? 0 : cbX - 1;
      final cbY = (control >> 2) & 3;
      final controlY = cbY == 3 ? 0 : cbY - 1;

      heads.fillRange(0, _gridCells, -1);

      for (int e = 0; e < entities; e++) {
        int vx = vxs[e];
        int vy = vys[e];
        if (e == nextCtrl) {
          nextCtrl += 257;
          vx += controlX;
          if (vx < -16) vx = -16;
          else if (vx > 16) vx = 16;
          vy += controlY;
          if (vy < -16) vy = -16;
          else if (vy > 16) vy = 16;
          controlMutations += 2;
          stateMutations += 2;
        }
        int x = xs[e] + vx;
        int y = ys[e] + vy;
        if (x < 0) {
          x = -x;
          vx = -vx;
          stateMutations += 1;
        } else if (x > 0xffff) {
          x = 0x1fffe - x;
          vx = -vx;
          stateMutations += 1;
        }
        if (y < 0) {
          y = -y;
          vy = -vy;
          stateMutations += 1;
        } else if (y > 0xffff) {
          y = 0x1fffe - y;
          vy = -vy;
          stateMutations += 1;
        }
        x &= 0xffff;
        y &= 0xffff;
        xs[e] = x;
        ys[e] = y;
        vxs[e] = vx;
        vys[e] = vy;
        final cell = ((y >> _cellShift) << 7) + (x >> _cellShift);
        next[e] = heads[cell];
        heads[cell] = e;
      }
      movementUpdates += entities;
      stateMutations += entities * 2;

      for (int cellY = 0; cellY < _gridWidth; cellY++) {
        final rowBase = cellY << 7;
        final hasNextRow = cellY + 1 < _gridWidth;
        for (int cellX = 0; cellX < _gridWidth; cellX++) {
          final cell = rowBase + cellX;
          final cellHead = heads[cell];
          if (cellHead < 0) continue;

          // Same-cell pairs
          int left = cellHead;
          while (left >= 0) {
            int right = next[left];
            if (right >= 0) {
              final lx = xs[left];
              final ly = ys[left];
              final lr = radii[left];
              int lvx = vxs[left];
              int lvy = vys[left];
              bool dirty = false;
              while (right >= 0) {
                pairTests++;
                final reach = lr + radii[right];
                final dx = lx - xs[right];
                if (dx >= -reach && dx <= reach) {
                  final dy = ly - ys[right];
                  if (dy >= -reach && dy <= reach) {
                    final rvx = vxs[right];
                    final rvy = vys[right];
                    vxs[right] = lvx;
                    vys[right] = lvy;
                    lvx = rvx;
                    lvy = rvy;
                    dirty = true;
                    collisions++;
                    stateMutations += 4;
                  }
                }
                right = next[right];
              }
              if (dirty) {
                vxs[left] = lvx;
                vys[left] = lvy;
              }
            }
            left = next[left];
          }

          // Cross-cell 1: (cellX + 1, cellY)
          if (cellX + 1 < _gridWidth) {
            final rHead = heads[cell + 1];
            if (rHead >= 0) {
              int l = cellHead;
              while (l >= 0) {
                final lx = xs[l], ly = ys[l], lr = radii[l];
                int lvx = vxs[l], lvy = vys[l];
                bool dirty = false;
                int r = rHead;
                while (r >= 0) {
                  pairTests++;
                  final reach = lr + radii[r];
                  final dx = lx - xs[r];
                  if (dx >= -reach && dx <= reach) {
                    final dy = ly - ys[r];
                    if (dy >= -reach && dy <= reach) {
                      final rvx = vxs[r], rvy = vys[r];
                      vxs[r] = lvx;
                      vys[r] = lvy;
                      lvx = rvx;
                      lvy = rvy;
                      dirty = true;
                      collisions++;
                      stateMutations += 4;
                    }
                  }
                  r = next[r];
                }
                if (dirty) {
                  vxs[l] = lvx;
                  vys[l] = lvy;
                }
                l = next[l];
              }
            }
          }

          if (hasNextRow) {
            final nextRowCell = cell + _gridWidth;
            // Cross-cell 2: (cellX - 1, cellY + 1)
            if (cellX > 0) {
              final rHead = heads[nextRowCell - 1];
              if (rHead >= 0) {
                int l = cellHead;
                while (l >= 0) {
                  final lx = xs[l], ly = ys[l], lr = radii[l];
                  int lvx = vxs[l], lvy = vys[l];
                  bool dirty = false;
                  int r = rHead;
                  while (r >= 0) {
                    pairTests++;
                    final reach = lr + radii[r];
                    final dx = lx - xs[r];
                    if (dx >= -reach && dx <= reach) {
                      final dy = ly - ys[r];
                      if (dy >= -reach && dy <= reach) {
                        final rvx = vxs[r], rvy = vys[r];
                        vxs[r] = lvx;
                        vys[r] = lvy;
                        lvx = rvx;
                        lvy = rvy;
                        dirty = true;
                        collisions++;
                        stateMutations += 4;
                      }
                    }
                    r = next[r];
                  }
                  if (dirty) {
                    vxs[l] = lvx;
                    vys[l] = lvy;
                  }
                  l = next[l];
                }
              }
            }
            // Cross-cell 3: (cellX, cellY + 1)
            {
              final rHead = heads[nextRowCell];
              if (rHead >= 0) {
                int l = cellHead;
                while (l >= 0) {
                  final lx = xs[l], ly = ys[l], lr = radii[l];
                  int lvx = vxs[l], lvy = vys[l];
                  bool dirty = false;
                  int r = rHead;
                  while (r >= 0) {
                    pairTests++;
                    final reach = lr + radii[r];
                    final dx = lx - xs[r];
                    if (dx >= -reach && dx <= reach) {
                      final dy = ly - ys[r];
                      if (dy >= -reach && dy <= reach) {
                        final rvx = vxs[r], rvy = vys[r];
                        vxs[r] = lvx;
                        vys[r] = lvy;
                        lvx = rvx;
                        lvy = rvy;
                        dirty = true;
                        collisions++;
                        stateMutations += 4;
                      }
                    }
                    r = next[r];
                  }
                  if (dirty) {
                    vxs[l] = lvx;
                    vys[l] = lvy;
                  }
                  l = next[l];
                }
              }
            }
            // Cross-cell 4: (cellX + 1, cellY + 1)
            if (cellX + 1 < _gridWidth) {
              final rHead = heads[nextRowCell + 1];
              if (rHead >= 0) {
                int l = cellHead;
                while (l >= 0) {
                  final lx = xs[l], ly = ys[l], lr = radii[l];
                  int lvx = vxs[l], lvy = vys[l];
                  bool dirty = false;
                  int r = rHead;
                  while (r >= 0) {
                    pairTests++;
                    final reach = lr + radii[r];
                    final dx = lx - xs[r];
                    if (dx >= -reach && dx <= reach) {
                      final dy = ly - ys[r];
                      if (dy >= -reach && dy <= reach) {
                        final rvx = vxs[r], rvy = vys[r];
                        vxs[r] = lvx;
                        vys[r] = lvy;
                        lvx = rvx;
                        lvy = rvy;
                        dirty = true;
                        collisions++;
                        stateMutations += 4;
                      }
                    }
                    r = next[r];
                  }
                  if (dirty) {
                    vxs[l] = lvx;
                    vys[l] = lvy;
                  }
                  l = next[l];
                }
              }
            }
          }
        }
      }

      final animAdd = 1 + ((control >> 4) & 1);
      for (int e = 0; e < entities; e++) {
        final vx = vxs[e];
        final vy = vys[e];
        final speedClass = ((vx < 0 ? -vx : vx) + (vy < 0 ? -vy : vy)) & 3;
        anims[e] = (anims[e] + animAdd + speedClass) & 0xff;
      }
      animationUpdates += entities;
      stateMutations += entities;

      if ((frame + 1) % _checkpointInterval == 0 || frame + 1 == frames) {
        final stateDigest = _canonicalState(entities, false, result);
        final at = 64 + checkpointCount * 3;
        result[at] = frame + 1;
        result[at + 1] = stateDigest;
        result[at + 2] = pairTests;
        result[29 + checkpointCount] = collisions;
        checkpointDigest = _mix(checkpointDigest, frame + 1);
        checkpointDigest = _mix(checkpointDigest, stateDigest);
        checkpointDigest = _mix(checkpointDigest, pairTests);
        checkpointCount += 1;
      }
    }

    result[0] = _canonicalState(entities, true, result);
    result[1] = checkpointDigest;
    result[16] = frames;
    result[17] = entities;
    result[18] = frames * 3;
    result[19] = movementUpdates;
    result[20] = frames * _gridCells;
    result[21] = frames * _gridCells * 5;
    result[22] = frames * entities;
    result[23] = pairTests;
    result[24] = collisions;
    result[25] = animationUpdates;
    result[26] = checkpointCount;
    result[27] = controlMutations;
    result[28] = stateMutations;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(EcsKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
