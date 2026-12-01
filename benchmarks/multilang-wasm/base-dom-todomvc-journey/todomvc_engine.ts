// todomvc_engine.ts — AssemblyScript multilang compute core for
// dom.todomvc-journey.v1.
//
// Exact mirror of todomvc_engine.c / benchmarks/base/dom-todomvc-journey/engine.js:
// processes the 150-action trace over 100 todo items, validates each action,
// mutates flags[100] + versions[100] + filter[1] (201 bytes at state_ptr),
// emits 4 i32 words per action at command_ptr, and records all 8 counters.
//
// Raw linear-memory access only (zero static data segments, zero heap
// allocations) because the adapter places input_ptr at offset 0.

const TODO_COUNT: u32 = 100;

let g_actions: u32 = 0;
let g_adds: u32 = 0;
let g_toggles: u32 = 0;
let g_filters: u32 = 0;
let g_removes: u32 = 0;
let g_edits: u32 = 0;
let g_state_writes: u32 = 0;
let g_commands_emitted: u32 = 0;

@inline
function alive(state_ptr: usize, id: u32): bool {
  return (load<u8>(state_ptr + <usize>id) & 1) != 0;
}

function apply(
  state_ptr: usize,
  opcode: u32,
  id: u32,
  value: u32,
  focus: u32,
  out_ptr: usize,
): bool {
  if (id >= TODO_COUNT || focus > 1) return false;
  if (opcode == 1) {
    // ADD
    if (alive(state_ptr, id)) return false;
    store<u8>(state_ptr + <usize>id, 1);
    store<u8>(state_ptr + 100 + <usize>id, 0);
    g_adds++;
    g_state_writes += 2;
  } else if (opcode == 2) {
    // TOGGLE
    if (!alive(state_ptr, id)) return false;
    const prev: u8 = load<u8>(state_ptr + <usize>id);
    store<u8>(state_ptr + <usize>id, prev ^ 2);
    g_toggles++;
    g_state_writes++;
  } else if (opcode == 3) {
    // FILTER
    if (value > 2) return false;
    store<u8>(state_ptr + 200, <u8>value);
    g_filters++;
    g_state_writes++;
  } else if (opcode == 4) {
    // EDIT
    if (!alive(state_ptr, id) || value != 1) return false;
    store<u8>(state_ptr + 100 + <usize>id, <u8>value);
    g_edits++;
    g_state_writes++;
  } else if (opcode == 5) {
    // REMOVE
    if (!alive(state_ptr, id)) return false;
    store<u8>(state_ptr + <usize>id, 0);
    g_removes++;
    g_state_writes++;
  } else {
    return false;
  }
  store<u32>(out_ptr, opcode);
  store<u32>(out_ptr + 4, id);
  store<u32>(out_ptr + 8, value);
  store<u32>(out_ptr + 12, focus);
  g_actions++;
  g_commands_emitted++;
  return true;
}

export function run(
  count: u32,
  input_ptr: u32,
  command_ptr: u32,
  state_ptr: u32,
): i32 {
  if (count > 150) return -1;
  const inBase: usize = <usize>input_ptr;
  const cmdBase: usize = <usize>command_ptr;
  const stBase: usize = <usize>state_ptr;
  for (let i: u32 = 0; i < 201; i++) {
    store<u8>(stBase + <usize>i, 0);
  }
  g_actions = 0;
  g_adds = 0;
  g_toggles = 0;
  g_filters = 0;
  g_removes = 0;
  g_edits = 0;
  g_state_writes = 0;
  g_commands_emitted = 0;
  for (let i: u32 = 0; i < count; i++) {
    const off: usize = (<usize>i) * 16;
    const opcode: u32 = load<u32>(inBase + off);
    const id: u32 = load<u32>(inBase + off + 4);
    const value: u32 = load<u32>(inBase + off + 8);
    const focus: u32 = load<u32>(inBase + off + 12);
    if (!apply(stBase, opcode, id, value, focus, cmdBase + off)) {
      return -1;
    }
  }
  return <i32>count;
}

export function counter_actions(): u32 { return g_actions; }
export function counter_adds(): u32 { return g_adds; }
export function counter_toggles(): u32 { return g_toggles; }
export function counter_filters(): u32 { return g_filters; }
export function counter_removes(): u32 { return g_removes; }
export function counter_edits(): u32 { return g_edits; }
export function counter_state_writes(): u32 { return g_state_writes; }
export function counter_commands_emitted(): u32 { return g_commands_emitted; }
