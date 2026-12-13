/*
 * CRC NSW Recorded Crime Dashboard
 * ---------------------------------
 * To swap the data source, change CSV_URL below to any published-sheet CSV URL:
 *   https://docs.google.com/spreadsheets/d/e/<ID>/pub?gid=<SHEET_GID>&single=true&output=csv
 * (Note: gid=0 fails for this workbook — use the real sheet gid, or omit gid
 * entirely to use the workbook's initial sheet.)
 *
 * Expected wide format: a region/state column, "Offence category",
 * "Subcategory", optional non-month columns (ignored), then one column per
 * month headed either "Jan 1995" or "Apr-23". If the region column contains
 * SA4 values, the SA4 filter and Regional Hotspots chart activate automatically.
 */
'use strict';

const CSV_URL =
  'https://docs.google.com/spreadsheets/d/e/2PACX-1vQt--K3B7VsycoQ7f_uKoKqjjDmW_mRJkEtD3ou733jd8nJMyOdJBVPQt0X6KVDgncFUqoFKLUnHbzb/pub?gid=382080638&single=true&output=csv';

const ACCENT = '#0f766e';
const ACCENT_DARK = '#115e59';
const NEUTRAL_BAR = '#9db3ac';
const TOP_N_REGIONS = 15;
const TOP_N_CATEGORIES = 10;

const CATEGORY_PALETTE = [
  '#0f766e', '#2563eb', '#d97706', '#7c3aed', '#db2777',
  '#65a30d', '#0891b2', '#ea580c', '#4f46e5', '#059669',
  '#b45309', '#9333ea', '#0284c7', '#16a34a', '#dc2626',
  '#64748b', '#a16207', '#0d9488', '#6366f1', '#c026d3',
  '#15803d', '#b91c1c', '#0369a1', '#854d0e'
];

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_LOOKUP = {};
MONTH_NAMES.forEach((name, idx) => { MONTH_LOOKUP[name.toLowerCase()] = idx; });

const fmtInt = new Intl.NumberFormat('en-AU');
const fmtPct = new Intl.NumberFormat('en-AU', { maximumFractionDigits: 1 });

const byId = (id) => document.getElementById(id);
const els = {};

/* ---------------- Dataset (wide rows with prefix sums) ---------------- */
let months = [];              // [{key, year, month, label, dateMs}] sorted
let rows = [];                // [{r, c, s, prefix: Int32Array(months+1)}]
let regions = [];             // region names, sorted
let categories = [];          // category names, order of first appearance
let subcats = [];             // [{name, displayName, catIdx}]
let categoryColors = [];
let regionFieldIsSA4 = false;
let isMultiRegion = false;
let sourceRowCount = 0;

const regionIdxByName = new Map();
const categoryIdxByName = new Map();
const subcatIdxByKey = new Map();

const state = {
  crossRegion: null,      // clicked SA4 (multi-region mode only)
  drillCategory: null,    // treemap visual drill-down only
  granularity: 'monthly'
};

let lastAgg = null;
let lastHotspotNames = [];
let lastTopCatNames = [];
let lastBreakdownLabels = [];
let updateQueued = false;

/* ---------------- Small helpers ---------------- */
function cleanStr(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function cleanField(field) {
  return String(field || '').replace(/^\uFEFF/, '').trim();
}

function parseCount(value) {
  if (value === null || value === undefined) return 0;
  const text = String(value).replace(/,/g, '').replace(/\s+/g, '');
  if (text === '') return 0;
  const num = Number(text);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.trunc(num);
}

function parseMonthHeader(rawField) {
  const field = cleanField(rawField);
  let match = field.match(/^([A-Za-z]{3,9})\.?\s+(\d{4})$/);
  let yearPart;
  if (match) {
    yearPart = Number(match[2]);
  } else {
    match = field.match(/^([A-Za-z]{3,9})\.?[-/](\d{2}|\d{4})$/);
    if (!match) return null;
    yearPart = Number(match[2]);
    if (match[2].length === 2) yearPart += yearPart >= 70 ? 1900 : 2000;
  }
  const month = MONTH_LOOKUP[match[1].slice(0, 3).toLowerCase()];
  if (month === undefined) return null;
  return {
    key: yearPart * 12 + month,
    year: yearPart,
    month,
    label: `${MONTH_NAMES[month]} ${yearPart}`,
    dateMs: Date.UTC(yearPart, month, 1)
  };
}

function monthKey(year, month) { return year * 12 + month; }

function idxAtOrAfter(key) {
  const idx = months.findIndex((m) => m.key >= key);
  return idx === -1 ? months.length - 1 : idx;
}

function idxAtOrBefore(key) {
  let found = 0;
  for (let i = 0; i < months.length; i++) {
    if (months[i].key <= key) found = i; else break;
  }
  return found;
}

function shareText(part, total) {
  if (!total) return '0%';
  return `${fmtPct.format((part / total) * 100)}%`;
}

function topEntries(pairs, n) {
  return pairs.filter((p) => p.value > 0).sort((a, b) => b.value - a.value).slice(0, n);
}

function top3Hover(entries) {
  if (!entries.length) return '—';
  return entries.map((e) => `${e.name} (${fmtInt.format(e.value)})`).join('<br>');
}

function mixWithWhite(hex, amount) {
  const n = parseInt(hex.slice(1), 16);
  let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  r = Math.round(r + (255 - r) * amount);
  g = Math.round(g + (255 - g) * amount);
  b = Math.round(b + (255 - b) * amount);
  return `rgb(${r},${g},${b})`;
}

function optionEl(value, label) {
  const opt = document.createElement('option');
  opt.value = value;
  opt.textContent = label;
  return opt;
}

/* ---------------- Loading & unpivoting ---------------- */
let headerInfo = null;
let loadError = null;
let parsedWideRows = 0;
let skippedRows = 0;

function internRegion(name) {
  if (!regionIdxByName.has(name)) {
    regionIdxByName.set(name, regions.length);
    regions.push(name);
  }
  return regionIdxByName.get(name);
}

function internCategory(name) {
  if (!categoryIdxByName.has(name)) {
    categoryIdxByName.set(name, categories.length);
    categories.push(name);
    categoryColors.push(CATEGORY_PALETTE[(categories.length - 1) % CATEGORY_PALETTE.length]);
  }
  return categoryIdxByName.get(name);
}

function internSubcat(catIdx, subName) {
  const displayName = subName || categories[catIdx];
  const key = `${catIdx}\u0000${subName}`;
  if (!subcatIdxByKey.has(key)) {
    subcatIdxByKey.set(key, subcats.length);
    subcats.push({ name: subName, displayName, catIdx });
  }
  return subcatIdxByKey.get(key);
}

function detectHeader(fields) {
  const raws = fields.slice();
  const norm = (f) => cleanField(f).toLowerCase();

  let regionRaw = raws.find((f) => { const n = norm(f); return n.includes('statistical') || n.includes('sa4'); });
  if (regionRaw) regionFieldIsSA4 = true;
  if (!regionRaw) regionRaw = raws.find((f) => norm(f) === 'state');
  if (!regionRaw) regionRaw = raws.find((f) => norm(f).includes('region'));
  if (!regionRaw) regionRaw = raws[0];

  const offenceRaw = raws.find((f) => norm(f).includes('offence') || norm(f).includes('offense'));
  const subRaw = raws.find((f) => norm(f).includes('subcat'));

  const monthCols = [];
  const seenKeys = new Set();
  raws.forEach((f) => {
    if (f === regionRaw || f === offenceRaw || f === subRaw) return;
    const parsed = parseMonthHeader(f);
    if (parsed && !seenKeys.has(parsed.key)) {
      seenKeys.add(parsed.key);
      monthCols.push({ raw: f, parsed });
    }
  });
  monthCols.sort((a, b) => a.parsed.key - b.parsed.key);

  return { regionRaw, offenceRaw, subRaw, monthCols };
}

function processChunk(results, parser) {
  if (loadError) return;
  try {
    if (!headerInfo) {
      const fields = (results.meta && results.meta.fields) || [];
      headerInfo = detectHeader(fields);
      if (!headerInfo.offenceRaw || !headerInfo.subRaw || headerInfo.monthCols.length === 0) {
        loadError = new Error(
          'The CSV header does not match the expected shape (region/state, Offence category, ' +
          'Subcategory, then monthly columns such as “Jan 1995” or “Apr-23”). ' +
          `Found columns: ${fields.map(cleanField).slice(0, 8).join(', ')}…`
        );
        if (parser && typeof parser.abort === 'function') parser.abort();
        return;
      }
      months = headerInfo.monthCols.map((c) => c.parsed);
    }

    const { regionRaw, offenceRaw, subRaw, monthCols } = headerInfo;
    const data = results.data || [];
    for (let i = 0; i < data.length; i++) {
      const row = data[i];
      if (!row) continue;
      const regionName = cleanStr(row[regionRaw]);
      const catName = cleanStr(row[offenceRaw]);
      const subName = cleanStr(row[subRaw]);
      if (!regionName || !catName) { skippedRows++; continue; }

      const prefix = new Int32Array(monthCols.length + 1);
      let running = 0;
      for (let m = 0; m < monthCols.length; m++) {
        running += parseCount(row[monthCols[m].raw]);
        prefix[m + 1] = running;
      }
      rows.push({
        r: internRegion(regionName),
        c: internCategory(catName),
        s: internSubcat(internCategory(catName), subName),
        prefix
      });
      parsedWideRows++;
    }

    const cursor = results.meta && Number(results.meta.cursor);
    const downloaded = Number.isFinite(cursor) && cursor > 0
      ? ` · ${(cursor / 1048576).toFixed(1)} MB downloaded`
      : '';
    els.loadStatus.textContent =
      `Parsing wide monthly columns into long format… ${fmtInt.format(parsedWideRows)} source rows read${downloaded}.`;
  } catch (err) {
    loadError = err;
    if (parser && typeof parser.abort === 'function') parser.abort();
  }
}

function sortRegionsAlphabetically() {
  const sorted = regions.slice().sort((a, b) => a.localeCompare(b, 'en-AU'));
  const remap = regions.map((name) => sorted.indexOf(name));
  rows.forEach((row) => { row.r = remap[row.r]; });
  regions = sorted;
  regionIdxByName.clear();
  regions.forEach((name, idx) => regionIdxByName.set(name, idx));
}

function loadData() {
  els.loadingState.hidden = false;
  els.errorState.hidden = true;
  els.app.hidden = true;
  els.loadStatus.textContent = 'Connecting to the published Google Sheet…';
  els.loadProgressFill.style.width = '35%';

  months = []; rows = []; regions = []; categories = []; subcats = [];
  categoryColors = []; regionFieldIsSA4 = false;
  regionIdxByName.clear(); categoryIdxByName.clear(); subcatIdxByKey.clear();
  headerInfo = null; loadError = null; parsedWideRows = 0; skippedRows = 0;
  state.crossRegion = null; state.drillCategory = null; state.granularity = 'monthly';

  if (!window.Papa || !window.Plotly) {
    showError(
      'The chart libraries (PapaParse / Plotly) failed to load from their CDN.',
      'Check your internet connection, then try again. The libraries are pinned in index.html.'
    );
    return;
  }

  Papa.parse(CSV_URL, {
    download: true,
    header: true,
    skipEmptyLines: 'greedy',
    chunkSize: 1024 * 1024,
    chunk: processChunk,
    complete: finishLoad,
    error: (err) => {
      showError(
        'The CSV could not be downloaded from Google Sheets.',
        (err && err.message) || 'Network or CORS error.'
      );
    }
  });
}

function finishLoad() {
  els.loadProgressFill.style.width = '90%';
  if (loadError) {
    showError('The data could not be read in the expected format.', loadError.message || String(loadError));
    return;
  }
  if (!rows.length) {
    showError(
      'The CSV loaded but returned no usable rows.',
      `Parsed 0 data rows (${fmtInt.format(skippedRows)} skipped as malformed). Check the CSV URL in script.js.`
    );
    return;
  }

  sortRegionsAlphabetically();
  sourceRowCount = rows.length;
  isMultiRegion = regions.length > 1;

  els.loadStatus.textContent = 'Building filters and charts…';
  buildFilters();
  configureRegionMode();
  els.loadingState.hidden = true;
  els.app.hidden = false;
  els.loadProgressFill.style.width = '100%';
  updateDashboard();
}

function showError(message, detail) {
  els.loadingState.hidden = true;
  els.app.hidden = true;
  els.errorState.hidden = false;
  els.errorMessage.textContent = message;
  els.errorDetail.textContent = detail || '';
}

/* ---------------- Filter construction ---------------- */
function buildFilters() {
  const fromSel = els.dateFrom, toSel = els.dateTo;
  fromSel.innerHTML = ''; toSel.innerHTML = '';
  months.forEach((m, idx) => {
    fromSel.appendChild(optionEl(String(idx), m.label));
    toSel.appendChild(optionEl(String(idx), m.label));
  });
  fromSel.value = '0';
  toSel.value = String(months.length - 1);
  els.datePreset.value = 'all';

  const regionList = els.regionList;
  regionList.innerHTML = '';
  regions.forEach((name) => {
    const label = document.createElement('label');
    label.className = 'region-option';
    label.dataset.name = name.toLowerCase();
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = name;
    box.checked = true;
    box.addEventListener('change', () => { updateRegionButtonLabel(); queueUpdate(); });
    const span = document.createElement('span');
    span.textContent = name;
    label.appendChild(box);
    label.appendChild(span);
    regionList.appendChild(label);
  });
  els.regionSearch.value = '';
  updateRegionButtonLabel();

  const catSel = els.categorySelect;
  catSel.innerHTML = '';
  catSel.appendChild(optionEl('', 'All offence categories'));
  categories.slice().sort((a, b) => a.localeCompare(b, 'en-AU')).forEach((name) => {
    catSel.appendChild(optionEl(name, name));
  });
  catSel.value = '';
  populateSubcategories('');
  els.subcategorySelect.value = '';
}

function configureRegionMode() {
  const firstLabel = months[0] ? months[0].label : '';
  const lastLabel = months.length ? months[months.length - 1].label : '';
  els.sourceMeta.textContent =
    `${isMultiRegion ? `${regions.length} regions` : 'NSW statewide totals'} · ${categories.length} offence categories · ${firstLabel} – ${lastLabel}`;
  els.coverageNote.textContent =
    `Coverage: ${firstLabel} – ${lastLabel} (${months.length} monthly columns, ${fmtInt.format(sourceRowCount)} source rows unpivoted in-browser).`;

  els.regionFilterWrap.hidden = !isMultiRegion;
  els.hotspotsCard.hidden = !isMultiRegion;
  els.topCatsCard.hidden = isMultiRegion;
  els.regionFilterLabel.textContent = regionFieldIsSA4 ? 'Region (SA4)' : 'Region';
  els.hotspotsTitle.textContent = 'Regional Hotspots';

  if (!isMultiRegion) {
    els.dataNotice.hidden = false;
    els.dataNoticeText.textContent =
      `this workspace’s published sheet contains NSW statewide totals only (one “${regions[0] || 'NSW'}” row group, ${fmtInt.format(sourceRowCount)} rows) — there is no SA4 breakdown in the source. ` +
      'The SA4 filter and Regional Hotspots chart will activate automatically if regional rows are added to the sheet; until then the largest-category chart mirrors that slot.';
  } else {
    els.dataNotice.hidden = true;
  }
  els.kpiSecondLabel.textContent = isMultiRegion ? 'Top region' : 'Peak month';
}

function populateSubcategories(categoryName) {
  const subSel = els.subcategorySelect;
  const previous = subSel.value;
  const names = new Set();
  subcats.forEach((s) => {
    if (!s.name) return;
    if (categoryName && categories[s.catIdx] !== categoryName) return;
    names.add(s.name);
  });
  subSel.innerHTML = '';
  subSel.appendChild(optionEl('', 'All subcategories'));
  Array.from(names).sort((a, b) => a.localeCompare(b, 'en-AU')).forEach((name) => {
    subSel.appendChild(optionEl(name, name));
  });
  subSel.value = names.has(previous) ? previous : '';
}

function updateRegionButtonLabel() {
  const boxes = Array.from(els.regionList.querySelectorAll('input[type="checkbox"]'));
  const checked = boxes.filter((b) => b.checked).map((b) => b.value);
  const labelWord = regionFieldIsSA4 ? 'SA4 regions' : 'regions';
  if (checked.length === boxes.length) {
    els.regionBtnLabel.textContent = boxes.length ? `All ${labelWord} (${checked.length})` : `All ${labelWord}`;
  } else if (checked.length === 1) {
    els.regionBtnLabel.textContent = checked[0];
  } else if (checked.length === 0) {
    els.regionBtnLabel.textContent = 'None selected';
  } else {
    els.regionBtnLabel.textContent = `${checked.length} ${labelWord} selected`;
  }
}

function selectedRegionSet() {
  const boxes = Array.from(els.regionList.querySelectorAll('input[type="checkbox"]:checked'));
  if (boxes.length === regions.length) return null;
  return new Set(boxes.map((b) => b.value));
}

function setAllRegionCheckboxes(checked) {
  els.regionList.querySelectorAll('input[type="checkbox"]').forEach((b) => { b.checked = checked; });
  updateRegionButtonLabel();
}

/* ---------------- Filtering & aggregation ---------------- */
function readFilters() {
  let fromIdx = parseInt(els.dateFrom.value, 10);
  let toIdx = parseInt(els.dateTo.value, 10);
  if (Number.isNaN(fromIdx)) fromIdx = 0;
  if (Number.isNaN(toIdx)) toIdx = months.length - 1;
  if (fromIdx > toIdx) {
    const tmp = fromIdx; fromIdx = toIdx; toIdx = tmp;
    els.dateFrom.value = String(fromIdx);
    els.dateTo.value = String(toIdx);
  }
  const regionSet = isMultiRegion ? selectedRegionSet() : null;
  if (state.crossRegion && regionSet && !regionSet.has(state.crossRegion)) state.crossRegion = null;

  const category = els.categorySelect.value || '';
  if (state.drillCategory && category && state.drillCategory !== category) state.drillCategory = null;

  return {
    fromIdx, toIdx, regionSet, category,
    subcategory: els.subcategorySelect.value || ''
  };
}

function rangeSum(row, fromIdx, toIdx) {
  return row.prefix[toIdx + 1] - row.prefix[fromIdx];
}

function computeAggregates(f) {
  const numRegions = regions.length;
  const numCats = categories.length;
  const numSubs = subcats.length;
  const numMonths = months.length;

  const agg = {
    filters: f,
    baseTotal: 0,
    total: 0,
    byRegion: new Float64Array(numRegions),
    regionCat: new Float64Array(numRegions * numCats),
    monthly: new Float64Array(numMonths),
    byCat: new Float64Array(numCats),
    bySub: new Float64Array(numSubs),
    topCardByCat: new Float64Array(numCats),
    topCardBySub: new Float64Array(numSubs)
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const sum = rangeSum(row, f.fromIdx, f.toIdx);
    if (sum === 0) continue;

    const passRegionDrop = !f.regionSet || f.regionSet.has(regions[row.r]);
    if (!passRegionDrop) continue;

    if (!isMultiRegion) {
      agg.topCardByCat[row.c] += sum;
      agg.topCardBySub[row.s] += sum;
    }

    const passCat = !f.category || categories[row.c] === f.category;
    const passSub = !f.subcategory || subcats[row.s].name === f.subcategory;
    if (!passCat || !passSub) continue;

    agg.baseTotal += sum;
    agg.byRegion[row.r] += sum;
    agg.regionCat[row.r * numCats + row.c] += sum;

    const passCross = !state.crossRegion || regions[row.r] === state.crossRegion;
    if (!passCross) continue;

    agg.total += sum;
    agg.byCat[row.c] += sum;
    agg.bySub[row.s] += sum;
    const prefix = row.prefix;
    for (let m = f.fromIdx; m <= f.toIdx; m++) {
      agg.monthly[m] += prefix[m + 1] - prefix[m];
    }
  }
  return agg;
}

/* ---------------- Chart rendering ---------------- */
const PLOT_CONFIG = { responsive: true, displayModeBar: false };

function baseLayout(margin, extra) {
  return Object.assign({
    autosize: true,
    margin,
    paper_bgcolor: 'rgba(0,0,0,0)',
    plot_bgcolor: 'rgba(0,0,0,0)',
    font: { family: 'Inter, -apple-system, "Segoe UI", Roboto, sans-serif', color: '#1c2521', size: 12 }
  }, extra || {});
}

function bindClick(el, handler) {
  if (typeof el.on !== 'function') return;
  try {
    if (el._crcClickHandler) {
      if (typeof el.removeListener === 'function') el.removeListener('plotly_click', el._crcClickHandler);
      else if (typeof el.off === 'function') el.off('plotly_click', el._crcClickHandler);
    }
  } catch (e) { /* Plotly may have purged the emitter; attaching again below is safe. */ }
  el.on('plotly_click', handler);
  el._crcClickHandler = handler;
}

function setChartEmpty(chartEl, emptyEl, isEmpty) {
  chartEl.hidden = isEmpty;
  emptyEl.hidden = !isEmpty;
}

function renderHotspots(agg) {
  const entries = regions
    .map((name, idx) => ({ name, value: agg.byRegion[idx] || 0 }))
    .filter((e) => e.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, TOP_N_REGIONS);
  const plotted = entries.slice().reverse();
  lastHotspotNames = plotted.map((e) => e.name);

  const numCats = categories.length;
  const custom = plotted.map((e) => {
    const rIdx = regionIdxByName.get(e.name);
    const catEntries = categories
      .map((name, cIdx) => ({ name, value: agg.regionCat[rIdx * numCats + cIdx] || 0 }))
      .filter((x) => x.value > 0)
      .sort((a, b) => b.value - a.value)
      .slice(0, 3);
    return top3Hover(catEntries);
  });

  setChartEmpty(els.hotspotsChart, els.hotspotsEmpty, entries.length === 0);
  if (!entries.length) return;

  const colors = plotted.map((e) => (state.crossRegion === e.name ? ACCENT_DARK : NEUTRAL_BAR));
  Plotly.react(els.hotspotsChart, [{
    type: 'bar',
    orientation: 'h',
    x: plotted.map((e) => e.value),
    y: plotted.map((e) => e.name),
    marker: { color: colors, line: { width: 0 } },
    customdata: custom,
    hovertemplate: '<b>%{y}</b><br>%{x:,} incidents<br><span style="color:#5d6b64">Top offences:</span><br>%{customdata}<extra></extra>'
  }], baseLayout({ l: 12, r: 16, t: 10, b: 42 }, {
    xaxis: { title: 'Incidents', tickformat: ',d', automargin: true, gridcolor: '#ecefec', zerolinecolor: '#d8ddd8' },
    yaxis: { automargin: true, tickfont: { size: 11 } },
    bargap: 0.28
  }), PLOT_CONFIG);

  const top = entries[0];
  els.hotspotsChart.setAttribute('aria-label',
    `Horizontal bar chart of total incidents by region. Highest: ${top.name} with ${fmtInt.format(top.value)} incidents.`);
  bindClick(els.hotspotsChart, (event) => {
    const point = event && event.points && event.points[0];
    if (!point || typeof point.pointNumber !== 'number') return;
    const name = lastHotspotNames[point.pointNumber];
    if (!name) return;
    state.crossRegion = state.crossRegion === name ? null : name;
    updateDashboard();
  });
}

function renderTopCategories(agg) {
  const selected = agg.filters.category;
  const entries = categories
    .map((name, idx) => ({ name, value: agg.topCardByCat[idx] || 0 }))
    .filter((e) => e.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, TOP_N_CATEGORIES);
  const plotted = entries.slice().reverse();
  lastTopCatNames = plotted.map((e) => e.name);

  const custom = plotted.map((e) => {
    const cIdx = categoryIdxByName.get(e.name);
    const subEntries = subcats
      .map((s, sIdx) => ({ name: s.displayName, value: (s.catIdx === cIdx ? agg.topCardBySub[sIdx] || 0 : 0) }))
      .filter((x) => x.value > 0)
      .sort((a, b) => b.value - a.value)
      .slice(0, 3);
    return top3Hover(subEntries);
  });

  setChartEmpty(els.topCatsChart, els.topCatsEmpty, entries.length === 0);
  if (!entries.length) return;

  const colors = plotted.map((e) => {
    const base = categoryColors[categoryIdxByName.get(e.name)] || NEUTRAL_BAR;
    return selected && selected !== e.name ? mixWithWhite(base, 0.55) : base;
  });

  Plotly.react(els.topCatsChart, [{
    type: 'bar',
    orientation: 'h',
    x: plotted.map((e) => e.value),
    y: plotted.map((e) => e.name),
    marker: { color: colors, line: { width: 0 } },
    customdata: custom,
    hovertemplate: '<b>%{y}</b><br>%{x:,} incidents<br><span style="color:#5d6b64">Top subcategories:</span><br>%{customdata}<extra></extra>'
  }], baseLayout({ l: 12, r: 16, t: 10, b: 42 }, {
    xaxis: { title: 'Incidents', tickformat: ',d', automargin: true, gridcolor: '#ecefec', zerolinecolor: '#d8ddd8' },
    yaxis: { automargin: true, tickfont: { size: 11 } },
    bargap: 0.28
  }), PLOT_CONFIG);

  const top = entries[0];
  els.topCatsChart.setAttribute('aria-label',
    `Horizontal bar chart of the largest offence categories. Highest: ${top.name} with ${fmtInt.format(top.value)} incidents.`);
  bindClick(els.topCatsChart, (event) => {
    const point = event && event.points && event.points[0];
    if (!point || typeof point.pointNumber !== 'number') return;
    const name = lastTopCatNames[point.pointNumber];
    if (!name) return;
    setCategoryFilter(selected === name ? '' : name);
  });
}

function yearlySeries(agg, f) {
  const byYear = new Map();
  for (let i = f.fromIdx; i <= f.toIdx; i++) {
    const y = months[i].year;
    byYear.set(y, (byYear.get(y) || 0) + agg.monthly[i]);
  }
  const years = Array.from(byYear.keys()).sort((a, b) => a - b);
  return {
    x: years.map((y) => Date.UTC(y, 0, 1)),
    y: years.map((y) => byYear.get(y)),
    labels: years.map(String)
  };
}

function renderTrend(agg) {
  const f = agg.filters;
  const isEmpty = agg.total === 0;
  setChartEmpty(els.trendChart, els.trendEmpty, isEmpty);
  if (isEmpty) return;

  let xs, ys, labels;
  if (state.granularity === 'yearly') {
    const y = yearlySeries(agg, f);
    xs = y.x; ys = y.y; labels = y.labels;
  } else {
    xs = []; ys = []; labels = [];
    for (let i = f.fromIdx; i <= f.toIdx; i++) {
      xs.push(months[i].dateMs);
      ys.push(agg.monthly[i]);
      labels.push(months[i].label);
    }
  }

  Plotly.react(els.trendChart, [{
    type: 'scatter',
    mode: 'lines',
    x: xs,
    y: ys,
    customdata: labels,
    line: { color: ACCENT, width: 2.5, shape: 'linear' },
    fill: 'tozeroy',
    fillcolor: 'rgba(15,118,110,0.09)',
    hovertemplate: '<b>%{customdata}</b><br>%{y:,} incidents<extra></extra>'
  }], baseLayout({ l: 12, r: 16, t: 12, b: 46 }, {
    xaxis: {
      tickformat: state.granularity === 'yearly' ? '%Y' : '%b<br>%Y',
      automargin: true,
      gridcolor: '#ecefec'
    },
    yaxis: { title: 'Incidents', tickformat: ',d', rangemode: 'tozero', gridcolor: '#ecefec', zerolinecolor: '#d8ddd8' },
    hovermode: 'x unified'
  }), PLOT_CONFIG);

  const maxIdx = ys.indexOf(Math.max.apply(null, ys));
  els.trendChart.setAttribute('aria-label',
    `Line chart of incident counts over time (${state.granularity}). Peak: ${labels[maxIdx]} with ${fmtInt.format(ys[maxIdx])} incidents.`);
}

function renderBreakdown(agg) {
  const f = agg.filters;
  const drilling = Boolean(state.drillCategory);
  els.breakdownBackBtn.hidden = !drilling;
  if (drilling) {
    els.breakdownTitle.textContent = `Offence Breakdown — ${state.drillCategory}`;
    els.breakdownSub.textContent = 'Subcategory split for the current filters · use Back to return to all categories';
  } else {
    els.breakdownTitle.textContent = 'Offence Breakdown';
    els.breakdownSub.textContent = f.category
      ? `${f.category} in the current filters · click the tile to expand subcategories`
      : 'Total incidents by offence category · click a category to see its subcategory split';
  }

  let labels, values, colors, childNames;
  if (drilling) {
    const cIdx = categoryIdxByName.get(state.drillCategory);
    const entries = subcats
      .map((s, sIdx) => ({ name: s.displayName, catIdx: s.catIdx, value: agg.bySub[sIdx] || 0 }))
      .filter((e) => e.catIdx === cIdx && e.value > 0)
      .sort((a, b) => b.value - a.value);
    const base = categoryColors[cIdx] || ACCENT;
    labels = [state.drillCategory].concat(entries.map((e) => e.name));
    values = [entries.reduce((sum, e) => sum + e.value, 0)].concat(entries.map((e) => e.value));
    colors = ['#e8ece9'].concat(entries.map((e, i) => mixWithWhite(base, entries.length <= 1 ? 0 : Math.min(0.72, i * 0.09))));
    childNames = entries.map((e) => e.name);
  } else {
    const entries = categories
      .map((name, idx) => ({ name, value: agg.byCat[idx] || 0 }))
      .filter((e) => e.value > 0)
      .sort((a, b) => b.value - a.value);
    labels = ['All offences'].concat(entries.map((e) => e.name));
    values = [entries.reduce((sum, e) => sum + e.value, 0)].concat(entries.map((e) => e.value));
    colors = ['#e8ece9'].concat(entries.map((e) => categoryColors[categoryIdxByName.get(e.name)] || NEUTRAL_BAR));
    childNames = entries.map((e) => e.name);
  }
  lastBreakdownLabels = labels;

  const isEmpty = values.length <= 1 || values[0] === 0;
  setChartEmpty(els.breakdownChart, els.breakdownEmpty, isEmpty);
  if (isEmpty) return;

  const shares = values.map((v) => shareText(v, values[0]));
  Plotly.react(els.breakdownChart, [{
    type: 'treemap',
    labels,
    parents: labels.map((_, i) => (i === 0 ? '' : '__root__')),
    ids: labels.map((l, i) => (i === 0 ? '__root__' : `__cat_${i}`)),
    values,
    branchvalues: 'total',
    marker: { colors, line: { color: '#ffffff', width: 1.5 } },
    textinfo: 'label+value',
    texttemplate: '%{label}<br>%{value:,d}',
    hovertemplate: '<b>%{label}</b><br>%{value:,} incidents (%{customdata} of filtered total)<extra></extra>',
    customdata: shares,
    pathbar: { visible: false }
  }], baseLayout({ l: 4, r: 4, t: 4, b: 4 }), PLOT_CONFIG);

  els.breakdownChart.setAttribute('aria-label',
    drilling
      ? `Treemap of subcategory split for ${state.drillCategory}. Largest: ${childNames[0] || 'none'}.`
      : `Treemap of incidents by offence category. Largest: ${childNames[0] || 'none'}.`);
  bindClick(els.breakdownChart, (event) => {
    if (state.drillCategory) return;
    const point = event && event.points && event.points[0];
    if (!point || typeof point.pointNumber !== 'number') return;
    const label = lastBreakdownLabels[point.pointNumber];
    if (!label || label === 'All offences' || !categoryIdxByName.has(label)) return;
    state.drillCategory = label;
    updateDashboard();
  });
}

/* ---------------- KPIs, insight, detail, chips ---------------- */
function peakMonth(agg, f) {
  let bestIdx = f.fromIdx, bestVal = -1;
  for (let i = f.fromIdx; i <= f.toIdx; i++) {
    if (agg.monthly[i] > bestVal) { bestVal = agg.monthly[i]; bestIdx = i; }
  }
  return { label: months[bestIdx] ? months[bestIdx].label : '—', value: Math.max(0, bestVal) };
}

function topCategory(agg) {
  let bestIdx = -1, bestVal = 0;
  for (let i = 0; i < categories.length; i++) {
    if ((agg.byCat[i] || 0) > bestVal) { bestVal = agg.byCat[i]; bestIdx = i; }
  }
  return { name: bestIdx >= 0 ? categories[bestIdx] : 'No data', value: bestVal };
}

function topRegionBase(agg) {
  let bestIdx = -1, bestVal = 0;
  for (let i = 0; i < regions.length; i++) {
    if ((agg.byRegion[i] || 0) > bestVal) { bestVal = agg.byRegion[i]; bestIdx = i; }
  }
  return { name: bestIdx >= 0 ? regions[bestIdx] : 'No data', value: bestVal };
}

function detailRowsHtml(entries, total) {
  if (!entries.length) return '<p class="card-sub">No incidents match the current filters.</p>';
  const max = entries[0].value || 1;
  return entries.map((e) =>
    `<div class="detail-row">
       <div class="detail-row-top">
         <span class="detail-name">${escapeHtml(e.name)}</span>
         <span class="detail-count">${fmtInt.format(e.value)}</span>
       </div>
       <div class="detail-bar-track"><div class="detail-bar-fill" style="width:${Math.max(2, (e.value / max) * 100)}%"></div></div>
       <span class="detail-share">${shareText(e.value, total)} of filtered total</span>
     </div>`
  ).join('');
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = String(text);
  return div.innerHTML;
}

function renderSummary(agg) {
  const f = agg.filters;
  const topCat = topCategory(agg);
  const dateLabel = `${months[f.fromIdx].label} – ${months[f.toIdx].label}`;

  els.kpiTotal.textContent = agg.total ? fmtInt.format(agg.total) : '—';
  els.kpiTotalSub.textContent = agg.total
    ? (state.crossRegion ? `Filtered to ${state.crossRegion} · ${dateLabel}` : dateLabel)
    : 'No matching incidents';

  if (isMultiRegion) {
    const topReg = topRegionBase(agg);
    els.kpiSecondValue.textContent = agg.baseTotal ? topReg.name : '—';
    els.kpiSecondSub.textContent = agg.baseTotal
      ? `${fmtInt.format(topReg.value)} incidents (${shareText(topReg.value, agg.baseTotal)})${state.crossRegion ? ' · before clicked-region filter' : ''}`
      : 'No matching incidents';
  } else {
    const peak = peakMonth(agg, f);
    els.kpiSecondValue.textContent = agg.total ? peak.label : '—';
    els.kpiSecondSub.textContent = agg.total
      ? `${fmtInt.format(peak.value)} incidents in that single month`
      : 'No matching incidents';
  }

  els.kpiTopOffence.textContent = agg.total ? topCat.name : '—';
  els.kpiTopOffenceSub.textContent = agg.total
    ? `${fmtInt.format(topCat.value)} incidents (${shareText(topCat.value, agg.total)})`
    : 'No matching incidents';

  const contextBits = [];
  if (isMultiRegion && state.crossRegion) contextBits.push(`focused on ${state.crossRegion}`);
  if (f.category) contextBits.push(f.category);
  if (f.subcategory) contextBits.push(f.subcategory);
  const context = contextBits.length ? ` (${contextBits.join(' · ')})` : '';

  if (!agg.total) {
    els.insightText.textContent = `No incidents match the current filters for ${dateLabel}${context}. Try widening the date range or clearing a filter.`;
  } else {
    const peak = peakMonth(agg, f);
    els.insightText.textContent =
      `Between ${dateLabel}${context}, ${fmtInt.format(agg.total)} incidents were recorded; ` +
      `${topCat.name} is the largest category (${shareText(topCat.value, agg.total)}), and the busiest month was ${peak.label} (${fmtInt.format(peak.value)}).`;
  }
  els.trendSub.textContent =
    `${isMultiRegion && state.crossRegion ? `${state.crossRegion} · ` : ''}` +
    `${f.category ? `${f.category} · ` : ''}${f.subcategory ? `${f.subcategory} · ` : ''}` +
    `${state.granularity === 'yearly' ? 'Yearly totals' : 'Monthly counts'} · ${dateLabel}`;

  renderDetail(agg);
  renderChips(agg);
}

function renderDetail(agg) {
  const f = agg.filters;
  const numCats = categories.length;

  build:
  {
    if (isMultiRegion && state.crossRegion) {
      const rIdx = regionIdxByName.get(state.crossRegion);
      const entries = categories
        .map((name, cIdx) => ({ name, value: agg.regionCat[rIdx * numCats + cIdx] || 0 }))
        .filter((e) => e.value > 0)
        .sort((a, b) => b.value - a.value)
        .slice(0, 3);
      const regionTotal = agg.byRegion[rIdx] || 0;
      els.detailTitle.textContent = state.crossRegion;
      els.detailSub.textContent = `Top offences in this region (${fmtInt.format(regionTotal)} incidents in view)`;
      els.detailContent.innerHTML = detailRowsHtml(entries, regionTotal);
      break build;
    }

    if (state.drillCategory) {
      const cIdx = categoryIdxByName.get(state.drillCategory);
      const entries = subcats
        .map((s, sIdx) => ({ name: s.displayName, value: agg.bySub[sIdx] || 0 }))
        .filter((e) => e.catIdx === cIdx && e.value > 0)
        .sort((a, b) => b.value - a.value)
        .slice(0, 5);
      els.detailTitle.textContent = state.drillCategory;
      els.detailSub.textContent = 'Largest subcategory contributions in the current view';
      els.detailContent.innerHTML = detailRowsHtml(entries, agg.total);
      break build;
    }

    const entries = subcats
      .map((s, sIdx) => ({ name: s.displayName, value: agg.bySub[sIdx] || 0 }))
      .filter((e) => e.value > 0)
      .sort((a, b) => b.value - a.value)
      .slice(0, 5);
    els.detailTitle.textContent = 'Top subcategories';
    els.detailSub.textContent = f.category || f.subcategory
      ? 'Largest subcategory contributions in the current view'
      : 'Largest subcategory contributions across the current filters';
    els.detailContent.innerHTML = detailRowsHtml(entries, agg.total);
  }
}

function renderChips(agg) {
  const f = agg.filters;
  const chips = [];

  if (f.fromIdx !== 0 || f.toIdx !== months.length - 1) {
    chips.push({ action: 'date', label: `${months[f.fromIdx].label} – ${months[f.toIdx].label}` });
  }
  if (f.regionSet) {
    chips.push({ action: 'regions', label: `${f.regionSet.size} region${f.regionSet.size === 1 ? '' : 's'} selected` });
  }
  if (f.category) chips.push({ action: 'category', label: `Offence: ${f.category}` });
  if (f.subcategory) chips.push({ action: 'subcategory', label: `Subcategory: ${f.subcategory}` });
  if (state.crossRegion) chips.push({ action: 'crossRegion', label: `Clicked region: ${state.crossRegion}` });
  if (state.drillCategory) chips.push({ action: 'drill', label: `Breakdown drill: ${state.drillCategory}` });

  els.filterChips.innerHTML = '';
  chips.forEach((chip) => {
    const span = document.createElement('span');
    span.className = 'chip';
    span.textContent = chip.label;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.clear = chip.action;
    btn.setAttribute('aria-label', `Clear filter: ${chip.label}`);
    btn.textContent = '×';
    span.appendChild(btn);
    els.filterChips.appendChild(span);
  });
}

/* ---------------- Update orchestration ---------------- */
function queueUpdate() {
  if (updateQueued) return;
  updateQueued = true;
  requestAnimationFrame(() => {
    updateQueued = false;
    updateDashboard();
  });
}

function updateDashboard() {
  if (!months.length || !rows.length) return;
  const filters = readFilters();
  lastAgg = computeAggregates(filters);

  if (isMultiRegion) renderHotspots(lastAgg); else renderTopCategories(lastAgg);
  renderTrend(lastAgg);
  renderBreakdown(lastAgg);
  renderSummary(lastAgg);

  if (window.Plotly && typeof Plotly.Plots === 'object' && Plotly.Plots.resize) {
    ['hotspotsChart', 'topCatsChart', 'trendChart', 'breakdownChart'].forEach((id) => {
      const el = document.getElementById(id);
      if (el && !el.hidden) { try { Plotly.Plots.resize(el); } catch (e) { /* hidden or not yet plotted */ } }
    });
  }
}

function setCategoryFilter(name) {
  els.categorySelect.value = name || '';
  populateSubcategories(name || '');
  els.subcategorySelect.value = '';
  state.drillCategory = name || null;
  updateDashboard();
}

function applyDatePreset(preset) {
  const lastIdx = months.length - 1;
  const lastKey = months[lastIdx].key;
  let fromIdx = 0, toIdx = lastIdx;

  if (preset === 'last5') fromIdx = idxAtOrAfter(lastKey - 59);
  else if (preset === 'last10') fromIdx = idxAtOrAfter(lastKey - 119);
  else if (preset === 'preCovid') {
    fromIdx = idxAtOrAfter(monthKey(2015, 0));
    toIdx = idxAtOrBefore(monthKey(2020, 1));
  } else if (preset === 'postCovid') {
    fromIdx = idxAtOrAfter(monthKey(2020, 2));
  }

  els.dateFrom.value = String(fromIdx);
  els.dateTo.value = String(toIdx);
}

function resetAllFilters() {
  els.datePreset.value = 'all';
  applyDatePreset('all');
  els.regionSearch.value = '';
  Array.from(els.regionList.children).forEach((label) => { label.hidden = false; });
  setAllRegionCheckboxes(true);
  els.categorySelect.value = '';
  populateSubcategories('');
  els.subcategorySelect.value = '';
  state.crossRegion = null;
  state.drillCategory = null;
  state.granularity = 'monthly';
  syncGranularityButtons();
  updateDashboard();
}

function syncGranularityButtons() {
  const monthly = state.granularity === 'monthly';
  els.trendMonthlyBtn.classList.toggle('active', monthly);
  els.trendYearlyBtn.classList.toggle('active', !monthly);
  els.trendMonthlyBtn.setAttribute('aria-pressed', String(monthly));
  els.trendYearlyBtn.setAttribute('aria-pressed', String(!monthly));
}

/* ---------------- Wire up controls ---------------- */
function cacheEls() {
  ['loadingState', 'errorState', 'app', 'loadStatus', 'loadProgressFill', 'errorMessage', 'errorDetail', 'retryBtn',
   'sourceMeta', 'coverageNote', 'dataNotice', 'dataNoticeText', 'dateFrom', 'dateTo', 'datePreset',
   'regionFilterWrap', 'regionFilterLabel', 'regionBtn', 'regionBtnLabel', 'regionPanel', 'regionSearch',
   'regionSelectAll', 'regionSelectNone', 'regionList', 'categorySelect', 'subcategorySelect', 'resetBtn',
   'filterChips', 'kpiTotal', 'kpiTotalSub', 'kpiSecondLabel', 'kpiSecondValue', 'kpiSecondSub',
   'kpiTopOffence', 'kpiTopOffenceSub', 'insightText', 'hotspotsCard', 'hotspotsTitle', 'hotspotsSub',
   'hotspotsChart', 'hotspotsEmpty', 'topCatsCard', 'topCatsChart', 'topCatsEmpty', 'trendSub',
   'trendMonthlyBtn', 'trendYearlyBtn', 'trendChart', 'trendEmpty', 'breakdownTitle', 'breakdownSub',
   'breakdownBackBtn', 'breakdownChart', 'breakdownEmpty', 'detailTitle', 'detailSub', 'detailContent'
  ].forEach((id) => { els[id] = byId(id); });
}

function toggleRegionPanel(open) {
  const willOpen = typeof open === 'boolean' ? open : els.regionPanel.hidden;
  els.regionPanel.hidden = !willOpen;
  els.regionBtn.setAttribute('aria-expanded', String(willOpen));
  if (willOpen) els.regionSearch.focus();
}

function wireControls() {
  els.retryBtn.addEventListener('click', loadData);
  els.resetBtn.addEventListener('click', resetAllFilters);

  els.dateFrom.addEventListener('change', () => { els.datePreset.value = 'custom'; queueUpdate(); });
  els.dateTo.addEventListener('change', () => { els.datePreset.value = 'custom'; queueUpdate(); });
  els.datePreset.addEventListener('change', () => {
    if (els.datePreset.value !== 'custom') applyDatePreset(els.datePreset.value);
    queueUpdate();
  });

  els.categorySelect.addEventListener('change', () => setCategoryFilter(els.categorySelect.value));
  els.subcategorySelect.addEventListener('change', queueUpdate);

  els.trendMonthlyBtn.addEventListener('click', () => {
    state.granularity = 'monthly'; syncGranularityButtons(); updateDashboard();
  });
  els.trendYearlyBtn.addEventListener('click', () => {
    state.granularity = 'yearly'; syncGranularityButtons(); updateDashboard();
  });

  els.breakdownBackBtn.addEventListener('click', () => {
    state.drillCategory = null;
    updateDashboard();
  });

  els.regionBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleRegionPanel();
  });
  els.regionPanel.addEventListener('click', (event) => event.stopPropagation());
  document.addEventListener('click', (event) => {
    const wrap = document.getElementById('regionMultiSelect');
    if (!els.regionPanel.hidden && !(wrap && event.target && wrap.contains(event.target))) toggleRegionPanel(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !els.regionPanel.hidden) {
      toggleRegionPanel(false);
      els.regionBtn.focus();
    }
  });

  els.regionSearch.addEventListener('input', () => {
    const query = els.regionSearch.value.trim().toLowerCase();
    Array.from(els.regionList.children).forEach((label) => {
      label.hidden = query !== '' && !(label.dataset.name || '').includes(query);
    });
  });
  els.regionSelectAll.addEventListener('click', () => { setAllRegionCheckboxes(true); queueUpdate(); });
  els.regionSelectNone.addEventListener('click', () => { setAllRegionCheckboxes(false); queueUpdate(); });

  els.filterChips.addEventListener('click', (event) => {
    const btn = event.target.closest ? event.target.closest('button[data-clear]') : null;
    if (!btn) return;
    const action = btn.dataset.clear;
    if (action === 'date') { els.datePreset.value = 'all'; applyDatePreset('all'); }
    else if (action === 'regions') setAllRegionCheckboxes(true);
    else if (action === 'category') { setCategoryFilter(''); return; }
    else if (action === 'subcategory') els.subcategorySelect.value = '';
    else if (action === 'crossRegion') state.crossRegion = null;
    else if (action === 'drill') state.drillCategory = null;
    updateDashboard();
  });
}

/* ---------------- Boot ---------------- */
cacheEls();
wireControls();
loadData();
