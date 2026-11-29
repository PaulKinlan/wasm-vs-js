// dom_table_sort.c — real linear-memory kernel for dom.table-sort-filter-pagination.v1.
//
// Mirrors runTableSortFilterJS exactly: 5,000 rows, 120 frozen actions
// (sort/filter/paginate/edit_cell). The kernel maintains the rows + filtered
// index list + page state in linear memory and writes, per order-changing
// action, the resulting page-slice row ids; the JS host renders the page
// slice as a REAL <table> (tbody rebuilt / one cell updated per action).
//
// Memory layout (little-endian):
//   rows_ptr   : i32[5000*4]  per row: (cat, status, score, nameHash) — name
//                              is "User <i>" and compares lexicographically.
//   filt_ptr   : i32[5000]    filtered row ids (index list)
//   actions_ptr: u32[120]     packed: op(3b) | a(13b) | b(13b) | c(3b)
//                              sort:(col, asc) filter:(qIdx) paginate:(page) edit:(rowId, newScore)
//   slices_ptr : u32[120*50]  per order-changing action, the page-slice row ids
//   steps_ptr  : u32[4*120]   (op, a, b, c) — same fields as the action
//   results    : u32[5]       [0] filteredCount [1] totalSorts [2] totalFilters
//                             [3] pageSliceCount [4] pageScoreSum
// Exports: i32 run_trace(...) -> number of steps (order-changing actions)

#define ROWS 5000
#define PAGE 50
#define MAX_ACTIONS 120

// ops: 0 sort, 1 filter, 2 paginate, 3 edit_cell
// cols: 0 id, 1 name, 2 category, 3 score, 4 status
static int less(const int *rows, int a_id, int b_id, unsigned int col, unsigned int asc);
static unsigned int emit_slice(int *filt, int filtered_count, unsigned int page,
                               unsigned int page_size, unsigned int *slices,
                               unsigned int step_count);
static int cmp_name(int a, int b);
static int cat_rank(int c);
static int stat_rank(int s);

static int merge_tmp[ROWS];

static void stable_merge_sort(const int *rows, int *arr, int n, unsigned int col,
                              unsigned int asc) {
  if (n <= 1) return;
  int *src = arr;
  int *dst = merge_tmp;
  for (int width = 1; width < n; width <<= 1) {
    for (int left = 0; left < n; left += width << 1) {
      int mid = left + width;
      if (mid > n) mid = n;
      int right = left + (width << 1);
      if (right > n) right = n;
      int i = left, j = mid, k = left;
      while (i < mid && j < right) {
        // Stable: preserve left element when src[j] is NOT strictly less than src[i]
        if (less(rows, src[j], src[i], col, asc)) {
          dst[k++] = src[j++];
        } else {
          dst[k++] = src[i++];
        }
      }
      while (i < mid) dst[k++] = src[i++];
      while (j < right) dst[k++] = src[j++];
    }
    int *swap = src;
    src = dst;
    dst = swap;
  }
  if (src != arr) {
    for (int i = 0; i < n; i++) arr[i] = src[i];
  }
}

__attribute__((export_name("run_trace")))
int run_trace(
    int *rows,          // per row: cat, status, score, nameHash (unused)
    int *filt,          // filtered row ids
    const unsigned int *actions,
    unsigned int actions_len,
    unsigned int *slices,
    unsigned int *steps,
    unsigned int *results) {
  int filtered_count = ROWS;
  for (int i = 0; i < ROWS; i++) filt[i] = i;
  unsigned int current_page = 0;
  unsigned int page_size = PAGE;
  unsigned int total_sorts = 0;
  unsigned int total_filters = 0;
  unsigned int step_count = 0;

  for (unsigned int a = 0; a < actions_len; a++) {
    const unsigned int packed = actions[a];
    const unsigned int op = packed & 0x7;
    const unsigned int pa = (packed >> 3) & 0x1fff;
    const unsigned int pb = (packed >> 16) & 0x1fff;

    if (op == 0) { // sort
      const unsigned int col = pa & 0x7;
      const unsigned int asc = (pa >> 3) & 0x1;
      stable_merge_sort(rows, filt, filtered_count, col, asc);
      total_sorts++;
      unsigned int slen = emit_slice(filt, filtered_count, current_page, page_size, slices, step_count);
      steps[step_count * 4] = 0; steps[step_count * 4 + 1] = pa;
      steps[step_count * 4 + 2] = 0; steps[step_count * 4 + 3] = slen;
      step_count++;
    } else if (op == 1) { // filter: keep rows whose category == qIdx (name never matches)
      const unsigned int q_idx = pa;
      int out = 0;
      if (q_idx == 5) { // empty query -> all rows
        for (int i = 0; i < ROWS; i++) filt[out++] = i;
      } else {
        for (int i = 0; i < ROWS; i++) {
          if ((unsigned int)rows[i * 4] == q_idx) filt[out++] = i;
        }
      }
      filtered_count = out;
      total_filters++;
      unsigned int slen = emit_slice(filt, filtered_count, current_page, page_size, slices, step_count);
      steps[step_count * 4] = 1; steps[step_count * 4 + 1] = q_idx;
      steps[step_count * 4 + 2] = 0; steps[step_count * 4 + 3] = slen;
      step_count++;
    } else if (op == 2) { // paginate
      current_page = pa;
      page_size = PAGE;
      unsigned int slen = emit_slice(filt, filtered_count, current_page, page_size, slices, step_count);
      steps[step_count * 4] = 2; steps[step_count * 4 + 1] = pa;
      steps[step_count * 4 + 2] = 0; steps[step_count * 4 + 3] = slen;
      step_count++;
    } else if (op == 3) { // edit_cell: rows[rowId].score = newScore
      const unsigned int row_id = pa;
      const unsigned int new_score = pb;
      if (row_id < ROWS) rows[row_id * 4 + 2] = (int)new_score;
      steps[step_count * 4] = 3; steps[step_count * 4 + 1] = row_id;
      steps[step_count * 4 + 2] = new_score; steps[step_count * 4 + 3] = 0;
      step_count++;
    }
  }
  results[0] = (unsigned int)filtered_count;
  results[1] = total_sorts;
  results[2] = total_filters;
  // final slice
  const unsigned int start = current_page * page_size;
  unsigned int slice_len = 0;
  unsigned int score_sum = 0;
  for (unsigned int i = start; i < (unsigned int)filtered_count && i < start + page_size; i++) {
    const int id = filt[i];
    score_sum += (unsigned int)rows[id * 4 + 2];
    slice_len++;
  }
  results[3] = slice_len;
  results[4] = score_sum;
  return (int)step_count;
}

static unsigned int emit_slice(int *filt, int filtered_count, unsigned int page,
                               unsigned int page_size, unsigned int *slices,
                               unsigned int step_count) {
  const unsigned int start = page * page_size;
  unsigned int n = 0;
  for (unsigned int i = start; i < (unsigned int)filtered_count && i < start + page_size; i++) {
    slices[step_count * PAGE + n++] = (unsigned int)filt[i];
  }
  return n;
}

static int less(const int *rows, int a_id, int b_id, unsigned int col, unsigned int asc) {
  const int *a = &rows[a_id * 4];
  const int *b = &rows[b_id * 4];
  int cmp = 0;
  switch (col) {
    case 0: cmp = a_id < b_id ? -1 : (a_id > b_id ? 1 : 0); break;
    case 1: cmp = cmp_name(a_id, b_id); break;
    case 2: cmp = cat_rank(a[0]) < cat_rank(b[0]) ? -1 : (cat_rank(a[0]) > cat_rank(b[0]) ? 1 : 0); break;
    case 3: cmp = a[2] < b[2] ? -1 : (a[2] > b[2] ? 1 : 0); break;
    case 4: cmp = stat_rank(a[1]) < stat_rank(b[1]) ? -1 : (stat_rank(a[1]) > stat_rank(b[1]) ? 1 : 0); break;
  }
  if (cmp == 0) return 0;
  return asc ? (cmp < 0) : (cmp > 0);
}

// JS compares category/status as STRINGS (alphabetical):
// categories: ["alpha"(0), "beta"(1), "gamma"(2), "delta"(3), "epsilon"(4)]
// alphabetical rank: alpha=0, beta=1, delta=2, epsilon=3, gamma=4.
// statuses: ["active"(0), "pending"(1), "archived"(2)]
// alphabetical rank: active=0, archived=1, pending=2.
static int cat_rank(int c) {
  if (c == 0) return 0; // alpha
  if (c == 1) return 1; // beta
  if (c == 2) return 4; // gamma
  if (c == 3) return 2; // delta
  return 3;             // epsilon
}
static int stat_rank(int s) {
  if (s == 0) return 0; // active
  if (s == 1) return 2; // pending
  return 1;             // archived
}
static int cmp_name(int a, int b) {
  // plain lexicographic compare of the decimal digit strings (matches JS
  // string comparison: "User 10" < "User 9" because '1' < '9')
  char sa[8], sb[8];
  int na = 0, nb = 0;
  int x = a; do { sa[na++] = '0' + (x % 10); x /= 10; } while (x);
  x = b; do { sb[nb++] = '0' + (x % 10); x /= 10; } while (x);
  int i = 0;
  while (i < na && i < nb) {
    const char ca = sa[na - 1 - i];
    const char cb = sb[nb - 1 - i];
    if (ca != cb) return ca < cb ? -1 : 1;
    i++;
  }
  if (na != nb) return na < nb ? -1 : 1;
  return 0;
}
