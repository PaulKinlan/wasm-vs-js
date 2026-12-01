// Track B JavaScript optimization for dom.todomvc-journey.v1:
// Replaces per-action temporary [opcode, id, value, focus] array allocations +
// TypedArray.prototype.set() calls, per-filter array.includes() allocation,
// object property counter mutations, and per-run TypedArray allocations with
// direct scalar indexed Int32Array writes, branchless range validation, local
// scalar counters, and a reusable TypedArray workspace.
// Equivalence class: bit-identical (exact commands Int32Array, flags/versions
// Uint8Arrays, active filter, all 8 counters, and journey FNV-1a digest).

const TODO_COUNT = 100;
const ACTION_ADD = 1;
const ACTION_TOGGLE = 2;
const ACTION_FILTER = 3;
const ACTION_EDIT = 4;
const ACTION_REMOVE = 5;

export function createTodoOptWorkspace(encodedLength = 600) {
  return {
    flags: new Uint8Array(TODO_COUNT),
    versions: new Uint8Array(TODO_COUNT),
    commands: new Int32Array(encodedLength),
    filter: 0,
    counters: {
      actions: 0,
      adds: 0,
      toggles: 0,
      filters: 0,
      removes: 0,
      edits: 0,
      stateWrites: 0,
      commandsEmitted: 0,
    },
  };
}

const defaultWorkspace = createTodoOptWorkspace(600);

export function runTodoEngineOpt(encoded, ws = defaultWorkspace) {
  const len = encoded.length;
  const flags = ws.flags;
  const versions = ws.versions;
  flags.fill(0);
  versions.fill(0);
  let commands = ws.commands;
  if (commands.length !== len) {
    commands = new Int32Array(len);
    ws.commands = commands;
  }

  let filter = 0;
  let actions = 0;
  let adds = 0;
  let toggles = 0;
  let filters = 0;
  let removes = 0;
  let edits = 0;
  let stateWrites = 0;

  for (let offset = 0; offset < len; offset += 4) {
    const opcode = encoded[offset];
    const id = encoded[offset + 1];
    const value = encoded[offset + 2];
    const focus = encoded[offset + 3];

    if (opcode === ACTION_ADD) {
      if ((flags[id] & 1) !== 0) throw new Error("duplicate add");
      flags[id] = 1;
      versions[id] = 0;
      adds += 1;
      stateWrites += 2;
    } else if (opcode === ACTION_TOGGLE) {
      if ((flags[id] & 1) === 0) throw new Error("toggle missing");
      flags[id] ^= 2;
      toggles += 1;
      stateWrites += 1;
    } else if (opcode === ACTION_FILTER) {
      if ((value >>> 0) > 2) throw new Error("invalid filter");
      filter = value;
      filters += 1;
      stateWrites += 1;
    } else if (opcode === ACTION_EDIT) {
      if ((flags[id] & 1) === 0 || value !== 1) throw new Error("invalid edit");
      versions[id] = value;
      edits += 1;
      stateWrites += 1;
    } else if (opcode === ACTION_REMOVE) {
      if ((flags[id] & 1) === 0) throw new Error("remove missing");
      flags[id] = 0;
      removes += 1;
      stateWrites += 1;
    } else {
      throw new Error("unknown opcode");
    }

    commands[offset] = opcode;
    commands[offset + 1] = id;
    commands[offset + 2] = value;
    commands[offset + 3] = focus;
    actions += 1;
  }

  const counters = ws.counters;
  counters.actions = actions;
  counters.adds = adds;
  counters.toggles = toggles;
  counters.filters = filters;
  counters.removes = removes;
  counters.edits = edits;
  counters.stateWrites = stateWrites;
  counters.commandsEmitted = actions;

  ws.filter = filter;
  return ws;
}
