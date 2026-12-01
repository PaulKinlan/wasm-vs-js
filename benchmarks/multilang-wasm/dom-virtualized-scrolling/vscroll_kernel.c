/* Virtualized DOM Scrolling kernel — C / Linear-Memory Wasm
 *
 * Bit-identical mirror of public/benchmarks/dom-virtualized-scrolling/engine.js
 * and benchmarks/dom-virtualized-scrolling/dom_vscroll.c:
 *   1,800 frozen scroll/viewport actions over 100,000 variable-height rows
 *   (Float64 prefix sums -> binary search startIndex -> linear forward scan
 *   for endIndex -> visibleCount = max(1, endIndex - startIndex)).
 */

typedef unsigned int u32;
typedef int i32;

#define ROW_COUNT 100000u
#define MAX_ACTIONS 2048u

static double prefix_buf[ROW_COUNT + 1u];
static u32 actions_buf[MAX_ACTIONS * 2u];
static u32 results_buf[MAX_ACTIONS * 3u];

__attribute__((export_name("get_prefix_ptr")))
u32 get_prefix_ptr(void) {
  return (u32)(unsigned long)prefix_buf;
}

__attribute__((export_name("get_actions_ptr")))
u32 get_actions_ptr(void) {
  return (u32)(unsigned long)actions_buf;
}

__attribute__((export_name("get_results_ptr")))
u32 get_results_ptr(void) {
  return (u32)(unsigned long)results_buf;
}

__attribute__((export_name("vscroll_trace")))
u32 vscroll_trace(u32 actions_len) {
  if (actions_len > MAX_ACTIONS) actions_len = MAX_ACTIONS;
  u32 total_visible = 0u;
  for (u32 a = 0u; a < actions_len; a++) {
    const double scroll_top = (double)actions_buf[a * 2u];
    const double viewport_height = (double)actions_buf[a * 2u + 1u];

    i32 lo = 0;
    i32 hi = (i32)ROW_COUNT - 1;
    u32 start_index = 0u;
    while (lo <= hi) {
      const i32 mid = (lo + hi) >> 1;
      if (prefix_buf[mid] <= scroll_top) {
        start_index = (u32)mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    u32 end_index = start_index;
    const double scroll_bottom = scroll_top + viewport_height;
    while (end_index < ROW_COUNT && prefix_buf[end_index] < scroll_bottom) {
      end_index++;
    }

    u32 visible_count = end_index - start_index;
    if (visible_count < 1u) visible_count = 1u;

    const u32 out_base = a * 3u;
    results_buf[out_base] = start_index;
    results_buf[out_base + 1u] = end_index;
    results_buf[out_base + 2u] = visible_count;
    total_visible += visible_count;
  }
  return total_visible;
}
