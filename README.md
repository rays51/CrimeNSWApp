# CRC NSW Recorded Crime Dashboard

A static, client-side dashboard for the **Community Restorative Centre (CRC)**,
built with plain HTML, CSS, and vanilla JavaScript — no build step, no backend.
It loads NSW recorded crime data directly from a published Google Sheet CSV,
unpivots the wide monthly columns in the browser, and renders an interactive,
cross-filtering dashboard with Plotly.js charts.

## Deploy to GitHub Pages

1. Create a GitHub repository and add these files at its root:
   `index.html`, `styles.css`, `script.js`, and this `README.md`.
2. Push to the `main` branch.
3. In the repository, go to **Settings → Pages**.
4. Under **Build and deployment**, choose **Deploy from a branch**,
   select `main` and `/ (root)`, then **Save**.
5. Wait for Pages to build. The dashboard will be live at
   `https://<username>.github.io/<repository>/`.

No build step or package installation is required — GitHub Pages serves the
static files as-is. PapaParse (5.4.1) and Plotly.js (2.35.2) are loaded from a
CDN at pinned versions, so an internet connection is needed when the page loads.

## Run locally

`fetch()` and CSV streaming require an HTTP origin, so do not open the page via
`file://`. Serve the folder with any static server, for example:

```bash
python3 -m http.server 8000
# then visit http://localhost:8000
```

## Swapping the data source

The CSV URL is a single constant at the top of `script.js`:

```js
const CSV_URL = 'https://docs.google.com/spreadsheets/d/e/<ID>/pub?gid=<SHEET_GID>&single=true&output=csv';
```

To publish a replacement sheet: in Google Sheets choose
**File → Share → Publish to web**, select the sheet and format **CSV**, then
copy the resulting link. Notes from verifying the current workbook:

- The `/pubhtml` link in a published sheet is an HTML page and cannot be parsed
  as CSV — use `pub?...&output=csv`.
- For this workbook `gid=0` returns HTTP 400; the real sheet gid is
  `382080638`, or omit `gid` entirely to use the initial sheet.
- The response must start with the CSV header row, not `<html>`.

Expected wide format: a region/state column, `Offence category`, `Subcategory`,
then one column per month. Both `"Jan 1995"` and `"Apr-23"` month headers are
parsed (two-digit years use a 70-year pivot). Blank cells count as 0, counts are
coerced to integers, whitespace is stripped, and malformed rows are skipped.
Non-month columns (such as the current sheet's 2025/2026 population snapshots)
are ignored — historical per-capita rates would need annual population by area
for every year, which this sheet does not contain.

## What it renders

- **KPIs** — Total incidents, Top region (or Peak month when the source has a
  single region), and Top offence category, all for the current filters.
- **Regional Hotspots** — horizontal bar chart of total incidents by SA4,
  Top 15 shown; clicking a bar cross-filters the trends, breakdown, and KPIs,
  clicking again clears. Hover shows that region's top 3 offences.
- **Top Offence Categories** — shown when the source contains only the NSW
  statewide total, occupying the hotspots slot; clicking a bar filters the
  other views by that category.
- **Long-term Trends** — monthly line chart with a yearly toggle.
- **Offence Breakdown** — treemap by `Offence category`; clicking a tile drills
  down to its `Subcategory` split, with a **Back** button to return.

### A note on the current source shape

The published sheet linked in `script.js` currently contains **NSW statewide
totals only**: a `State` column whose single value is `NSW`, 62 source rows
(21 offence categories), and monthly columns from Jan 1995 to Jun 2026. There
is no SA4 breakdown in that sheet, so the dashboard detects a single region and
shows the Top Offence Categories view and Peak Month KPI instead of a
one-bar “hotspots” chart. If SA4 rows are added to the source (a
`NSW Statistical Area` / SA4 column with multiple values), the SA4 multi-select
filter, Regional Hotspots chart, click cross-filtering, and Top Region KPI all
activate automatically with no code changes.

### Interaction model

- The date range, region (SA4), offence category, and subcategory filters apply
  to every view. The subcategory dropdown populates from the selected category.
- Clicking a hotspot bar applies an additional region cross-filter to the
  trends, breakdown, and KPIs (the hotspots chart itself stays as context, with
  the selected bar highlighted). Filter chips under the controls show everything
  active and can be cleared individually; **Reset all filters** restores defaults.
- Treemap drill-down is visual only — use the category/subcategory dropdowns to
  filter the other views.
- Hover details (exact month and count; a region's top offences) are mirrored in
  the Details panel so they remain available on touch devices.

## Caveats

- Figures are **incident counts, not population-adjusted rates**. Larger
  populations naturally record more incidents, so rankings should not be read
  as risk rankings, and trends should not be read as causal.
- Loading state and parser progress are shown while the CSV downloads; a
  friendly inline error with a retry button appears if the fetch fails or the
  CSV returns no usable rows.
