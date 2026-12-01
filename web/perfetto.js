// Perfetto view for CMSSW resource utilisation
//
// Reads the same datasets as the pie and bar charts (data/*.json, or an uploaded file) and the same groups and
// colour schemes (groups/*.json, colours/*.json). Any FastTimerService resources.json works (module table and
// groups); the files written by perfetto_metrics.py (CMSSW Profiling tools) add a "perfetto" section with the
// trace analysis: per-module steady-state statistics, GPU kernels, copies, allocations, throughput and memory vs time.
//
// Conventions, as in the other circles pages: the module metrics are totals over the job, shown per event, i.e.
// divided by total.events. The "perfetto" tables (kernels, copies, allocations) are totals over all the events too.
// The per-module steady-state statistics (mean, p50, p90, ...) are per event already.
//
// The data handling functions are pure (no DOM) and exported for node, see the end of the file.

"use strict";

// ---------------------------------------------------------------------------------------------------------------
// groups: the same matching rules as common.js (a key "type|label" or "label", with glob patterns, first match wins)

function compilePattern(pattern) {
  if (pattern === "") return null;
  if (pattern.includes("?") || pattern.includes("*"))
    return new RegExp("^" + pattern.replace(/\?/g, ".").replace(/\*/g, ".*") + "$");  // as common.js: no escaping
  return pattern;
}

function matchPattern(pattern, text) {
  if (pattern === null) return true;
  if (pattern instanceof RegExp) return pattern.test(text);
  return pattern === text;
}

function compileGroups(definition) {
  const compiled = [];
  for (const key in definition) {
    let t = null, l;
    if (key.includes("|")) {
      const [type, label] = key.split("|");
      t = compilePattern(type);
      l = compilePattern(label);
    } else {
      l = compilePattern(key);
    }
    compiled.push([t, l, definition[key]]);
  }
  if (definition["other"] === undefined) compiled.push([/.*/, /^other$/, "other"]);  // as common.js
  return compiled;
}

function findGroup(compiled, type, label) {
  for (const [t, l, g] of compiled)
    if (matchPattern(t, type) && matchPattern(l, label)) return g.split("|");
  return ["Unassigned"];
}

// ---------------------------------------------------------------------------------------------------------------
// metrics

// the metrics of a dataset: [{name, title, description, unit, scale}], scale converts the stored total to the unit
// shown (kB -> MiB for the memory of the FastTimerService)
function datasetMetrics(dataset) {
  return (dataset.resources || []).map(function (r) {
    let m;
    if ("name" in r) m = { name: r.name, title: r.title || "", description: r.description || r.name, unit: r.unit || "" };
    else {
      const name = Object.keys(r)[0];
      m = { name: name, title: "", description: r[name], unit: name.startsWith("time_") ? "ms" : name.startsWith("mem_") ? "kB" : "" };
    }
    m.scale = 1;
    if (m.unit === "kB") { m.unit = "MiB"; m.scale = 1 / 1024; }
    return m;
  });
}

// one row per module: per-event values of every metric, group path, and the steady-state statistics if any
function moduleRows(dataset, compiled) {
  const events = dataset.total.events || 1;
  const metrics = datasetMetrics(dataset);
  const steady = {};
  if (dataset.perfetto) for (const m of dataset.perfetto.modules) steady[m.label] = m;
  return dataset.modules.map(function (m) {
    const row = { label: m.label, type: m.type, events: m.events, group: findGroup(compiled, m.type, m.label) };
    for (const k of metrics) row[k.name] = (m[k.name] || 0) * k.scale / events;
    const s = steady[m.label];
    if (s) for (const k of ["mean_ms", "p50_ms", "p90_ms", "p99_ms", "max_ms", "first_event_ms", "events_run"]) row[k] = s[k];
    return row;
  });
}

// sum of the per-event metrics over the groups, at the given depth of the group path (0: full path)
function groupRows(rows, metrics, depth) {
  const groups = new Map();
  for (const r of rows) {
    const path = depth > 0 ? r.group.slice(0, depth) : r.group;
    const key = path.join(" | ");
    if (!groups.has(key)) {
      const g = { group: key, top: path[0], modules: 0 };
      for (const m of metrics) g[m.name] = 0;
      groups.set(key, g);
    }
    const g = groups.get(key);
    g.modules += 1;
    for (const m of metrics) g[m.name] += r[m.name] || 0;
  }
  return Array.from(groups.values());
}

// per-event rows of a "perfetto" table (kernels, copies, allocations), with the group of the issuing module
function perfettoRows(dataset, table, compiled, perEvent) {
  if (!dataset.perfetto || !dataset.perfetto[table]) return [];
  const events = dataset.perfetto.events || dataset.total.events || 1;
  const types = {};
  for (const m of dataset.modules) types[m.label] = m.type;
  return dataset.perfetto[table].map(function (x) {
    const row = Object.assign({}, x);
    for (const k of perEvent) if (k in row && row[k] !== null) row[k] = row[k] / events;
    row.group = row.module ? findGroup(compiled, types[row.module] || "", row.module) : ["(outside modules)"];
    return row;
  });
}

// event-time series. Each trace (a repetition, or a job of a benchmark step: series.repetitions[i] = [start, warm-up
// end, end, step]) has its own warm-up cut; the throughput is computed per step, in windows of `window` s over the
// time when all the jobs of the step are past their warm-up and still running, from the completions of the
// steady-state events of all its jobs. Latency: the steady-state events.
function eventSeries(dataset, window) {
  const series = dataset.perfetto.series;
  const reps = series.repetitions;
  const steady = series.events.filter(function (e) {
    const r = reps[e.length > 2 ? e[2] : 0];
    return e[0] >= r[1];
  });
  const steps = new Map();  // step -> [latest warm-up end, earliest end, [traces]]
  reps.forEach(function (r, i) {
    const g = r.length > 3 ? r[3] : i;
    const s = steps.get(g) || [-Infinity, Infinity, []];
    steps.set(g, [Math.max(s[0], r[1]), Math.min(s[1], r[2]), s[2].concat([i])]);
  });
  const throughput = [];
  for (const [from, to, traces] of steps.values()) {
    const ends = steady.filter(function (e) { return traces.includes(e.length > 2 ? e[2] : 0); })
                       .map(function (e) { return e[1]; });
    for (let t = from; t + window <= to + 1e-9; t += window) {
      const n = ends.filter(function (x) { return x >= t && x < t + window; }).length;
      throughput.push({ x: t + window / 2, y: n / window });
    }
    throughput.push({ x: NaN, y: NaN });  // gap between the steps
  }
  const latency = steady.map(function (e) { return 1e3 * (e[1] - e[0]); });
  return { throughput: throughput, latency: latency, steady: steady.length };
}

function histogram(values, nbins) {
  if (!values.length) return { edges: [], counts: [] };
  const lo = Math.min.apply(null, values), hi = Math.max.apply(null, values);
  const width = (hi - lo) / nbins || 1;
  const counts = new Array(nbins).fill(0);
  for (const v of values) counts[Math.min(nbins - 1, Math.floor((v - lo) / width))] += 1;
  const edges = counts.map(function (_, i) { return lo + i * width; });
  return { edges: edges, counts: counts, width: width };
}

// memory counters "[j<k>:]<space> <kind>" grouped by space: { space: { kind: [[s, MiB], ...] } }
function memorySeries(dataset) {
  const out = {};
  const memory = (dataset.perfetto && dataset.perfetto.series.memory) || {};
  for (const name in memory) {
    const i = name.indexOf(" ");
    const space = name.slice(0, i), kind = name.slice(i + 1);
    (out[space] = out[space] || {})[kind] = memory[name];
  }
  return out;
}

function fmt(x) {
  if (x === null || x === undefined || Number.isNaN(x)) return "–";
  const a = Math.abs(x);
  if (a === 0) return "0";
  if (a >= 1000) return x.toFixed(0);
  if (a >= 100) return x.toFixed(1);
  if (a >= 1) return x.toFixed(2);
  if (a >= 0.001) return x.toFixed(3);
  return x.toExponential(1);
}

if (typeof module !== "undefined") {
  module.exports = { compilePattern, matchPattern, compileGroups, findGroup, datasetMetrics, moduleRows, groupRows,
                     perfettoRows, eventSeries, histogram, memorySeries, fmt };
}

// ---------------------------------------------------------------------------------------------------------------
// page (browser only)

if (typeof document !== "undefined") {
  const state = { dataset: null, groupsDef: null, compiled: null, colours: {}, tables: {}, charts: {},
                  config: readURL() };

  function readURL() {
    const url = new URL(window.location.href);
    const c = {};
    for (const k of ["data_name", "dataset", "groups", "colours", "tab"]) c[k] = url.searchParams.get(k);
    c.data_name = c.data_name || (typeof data_name !== "undefined" ? data_name : "data");
    c.groups = c.groups || "hlt";
    c.colours = c.colours || "default";
    c.tab = c.tab || "modules";
    return c;
  }

  function writeURL() {
    const c = state.config;
    const params = new URLSearchParams();
    for (const k of ["data_name", "dataset", "groups", "colours", "tab"]) if (c[k]) params.set(k, c[k]);
    window.history.replaceState(null, "", "?" + params.toString());
    for (const page of ["piechart", "barchart"]) {
      const a = document.getElementById("link_" + page);
      const p = new URLSearchParams();
      if (c.dataset && !c.local) { p.set("dataset", c.dataset); p.set("data_name", c.data_name); }
      p.set("groups", c.groups);
      p.set("colours", c.colours);
      a.href = page + ".php?" + p.toString();
    }
  }

  function getJSON(url) {
    return fetch(url).then(function (r) { if (!r.ok) throw new Error(url + ": " + r.status); return r.json(); });
  }

  function fillMenu(id, values, selected) {
    const menu = document.getElementById(id);
    for (const v of values) {
      const o = document.createElement("option");
      o.value = o.text = v;
      if (v === selected) o.selected = true;
      menu.add(o);
    }
  }

  function setStatus(text) { document.getElementById("status").textContent = text; }

  function loadGroups() {
    return getJSON("groups/" + state.config.groups + ".json").then(function (g) {
      state.groupsDef = g;
      state.compiled = compileGroups(g);
    });
  }

  function loadColours() {
    return getJSON("colours/" + state.config.colours + ".json").then(function (c) { state.colours = c; })
      .catch(function () { state.colours = {}; });
  }

  function colourOf(group) {
    return state.colours[group] || "#9c9ca1";
  }

  function loadDataset(name) {
    state.config.dataset = name;
    state.config.local = false;
    setStatus("loading " + name + " ...");
    return getJSON(state.config.data_name + "/" + name + ".json").then(showDataset);
  }

  function uploadDataset(file) {
    state.config.dataset = null;
    state.config.local = true;
    document.getElementById("dataset_menu").selectedIndex = 0;
    setStatus("reading " + file.name + " ...");
    file.text().then(function (text) { showDataset(JSON.parse(text), file.name); });
  }

  // ---- rendering helpers

  function table(id, rows, columns, order, onClick) {
    if (state.tables[id]) { state.tables[id].destroy(); document.getElementById(id).innerHTML = ""; }
    const t = new DataTable("#" + id, {
      data: rows,
      columns: columns,
      order: order || [],
      pageLength: 50,
      lengthMenu: [25, 50, 100, 500, { label: "all", value: -1 }],
      deferRender: true,
      autoWidth: false,
    });
    if (onClick) t.on("click", "tbody tr", function () { const d = t.row(this).data(); if (d) onClick(d); });
    state.tables[id] = t;
    return t;
  }

  function num(field, title, cls) {
    return { data: field, title: title, className: "dt-right " + (cls || ""), type: "num",
             render: function (v, kind) { return kind === "display" ? fmt(v) : (v === null || v === undefined ? -1 : v); },
             defaultContent: "–" };
  }

  function text(field, title, width) {
    return { data: field, title: title, defaultContent: "",
             render: function (v, kind) {
               if (Array.isArray(v)) v = v.join(" | ");
               return kind === "display" ? '<span title="' + String(v).replace(/"/g, "&quot;") + '">' + escapeHTML(v) + "</span>" : v;
             } };
  }

  function groupColumn() {
    return { data: "group", title: "group",
             render: function (v, kind) {
               const s = v.join(" | ");
               return kind === "display" ? '<span class="chip" style="background:' + colourOf(v[0]) + '"></span>' + escapeHTML(s) : s;
             } };
  }

  function escapeHTML(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function chart(id, config) {
    if (state.charts[id]) state.charts[id].destroy();
    state.charts[id] = new Chart(document.getElementById(id), config);
    return state.charts[id];
  }

  // ---- views

  function showDataset(dataset, filename) {
    state.dataset = dataset;
    writeURL();
    const name = filename || state.config.dataset;
    document.title = "CMSSW resource utilisation: " + name + " - perfetto view";
    const p = dataset.perfetto;
    setStatus(name + ": " + dataset.modules.length + " modules, " + dataset.total.events + " events" +
              (p ? "" : " (FastTimerService only: no trace analysis in this file)"));
    for (const tab of ["kernels", "transfers", "memory", "timeline"])
      document.getElementById("tab_" + tab).disabled = !p;
    if (!p && ["kernels", "transfers", "memory", "timeline"].includes(state.config.tab)) state.config.tab = "modules";
    render();
  }

  function render() {
    if (!state.dataset || !state.compiled) return;
    renderSummary();
    showTab(state.config.tab);
  }

  function renderSummary() {
    const d = state.dataset, p = d.perfetto, cards = [];
    const ev = d.total.events;
    cards.push(["events", ev]);
    if ("time_real" in d.total) cards.push(["real time / event", fmt(d.total.time_real / ev) + " ms"]);
    if ("time_thread" in d.total) cards.push(["CPU time / event", fmt(d.total.time_thread / ev) + " ms"]);
    if (p) {
      const s = p.summary, t = s.throughput || {};
      cards.push(["throughput", fmt(t.events_per_s) + " ev/s" + (p.concurrent_jobs > 1 ? " (" + p.concurrent_jobs + " jobs)" : "")]);
      if (t.latency_ms) cards.push(["latency p50 / p90", fmt(t.latency_ms.p50) + " / " + fmt(t.latency_ms.p90) + " ms"]);
      if (s.threads) cards.push(["busy threads", fmt(100 * s.threads.busy_fraction_mean) + " %"]);
      if (s.gpu && s.gpu.busy_fraction) {
        const b = Object.values(s.gpu.busy_fraction);
        cards.push(["GPU busy", b.map(function (x) { return fmt(100 * x); }).join(", ") + " %"]);
      }
      for (const [name, label, unit] of [["gpu_kernels", "GPU kernels / event", " ms"], ["gpu_launches", "launches / event", ""],
                                         ["copies_pageable", "pageable copies / event", ""]])
        if (name in d.total) cards.push([label, fmt(d.total[name] / ev) + unit]);
    }
    document.getElementById("summary").innerHTML = cards.map(function (c) {
      return '<div class="card"><div class="card_label">' + c[0] + '</div><div class="card_value">' + c[1] + "</div></div>";
    }).join("");
  }

  function showTab(tab) {
    state.config.tab = tab;
    writeURL();
    for (const el of document.querySelectorAll(".tab")) el.classList.toggle("active", el.id === "tab_" + tab);
    for (const el of document.querySelectorAll(".view")) el.style.display = el.id === "view_" + tab ? "" : "none";
    ({ modules: renderModules, groups: renderGroups, kernels: renderKernels, transfers: renderTransfers,
       memory: renderMemory, timeline: renderTimeline })[tab]();
  }

  function metricColumns(metrics) {
    return metrics.map(function (m) { return num(m.name, m.description + (m.unit ? " [" + m.unit + "]" : "")); });
  }

  function renderModules() {
    const d = state.dataset;
    const metrics = datasetMetrics(d);
    const rows = moduleRows(d, state.compiled);
    const filter = document.getElementById("group_filter");
    const tops = Array.from(new Set(rows.map(function (r) { return r.group[0]; }))).sort();
    const selected = filter.value;
    filter.innerHTML = '<option value="">all groups</option>' +
      tops.map(function (g) { return "<option" + (g === selected ? " selected" : "") + ">" + escapeHTML(g) + "</option>"; }).join("");
    const shown = selected ? rows.filter(function (r) { return r.group[0] === selected; }) : rows;
    const columns = [text("label", "module"), text("type", "type"), groupColumn()].concat(metricColumns(metrics));
    if (d.perfetto) columns.push(num("p50_ms", "p50 [ms] (steady state)"), num("p90_ms", "p90 [ms] (steady state)"),
                                 num("first_event_ms", "first event [ms]"));
    const sortBy = columns.findIndex(function (c) { return c.data === "time_real"; });
    table("modules_table", shown, columns, [[sortBy > 0 ? sortBy : 3, "desc"]], showModuleDetail);
    document.getElementById("module_detail").innerHTML = "<em>click a module for its GPU work, copies and allocations</em>";
  }

  function showModuleDetail(row) {
    const d = state.dataset, p = d.perfetto, el = document.getElementById("module_detail");
    let html = "<h3>" + escapeHTML(row.label) + " <small>" + escapeHTML(row.type) + " — " + escapeHTML(row.group.join(" | ")) + "</small></h3>";
    if (row.mean_ms !== undefined)
      html += "<p>steady state: mean " + fmt(row.mean_ms) + " ms, p50 " + fmt(row.p50_ms) + ", p90 " + fmt(row.p90_ms) +
              ", p99 " + fmt(row.p99_ms) + ", max " + fmt(row.max_ms) + " ms over " + row.events_run + " events; first event " +
              fmt(row.first_event_ms) + " ms</p>";
    if (p) {
      const sections = [
        ["kernels", ["kernel", "launches", "ms", "mean_us", "max_us", "occupancy"], ["launches", "ms"]],
        ["copies", ["direction", "count", "MiB", "ms", "pageable", "GBps"], ["count", "MiB", "ms", "pageable"]],
        ["allocations", ["space", "count", "MiB", "requested_MiB", "cache_hit_rate"], ["count", "MiB", "requested_MiB"]],
        ["cuda_allocations", ["space", "count", "MiB", "async_fraction"], ["count", "MiB"]]];
      for (const [name, cols, perEvent] of sections) {
        const rows = perfettoRows(d, name, state.compiled, perEvent).filter(function (x) { return x.module === row.label; });
        if (!rows.length) continue;
        html += "<h4>" + name.replace("_", " ") + " (per event)</h4><table class='detail'><tr>" +
                cols.map(function (c) { return "<th>" + c + "</th>"; }).join("") + "</tr>" +
                rows.map(function (x) {
                  return "<tr>" + cols.map(function (c) {
                    const v = x[c];
                    return typeof v === "number" ? "<td class='num'>" + fmt(v) + "</td>" : "<td>" + escapeHTML(v === null || v === undefined ? "–" : v) + "</td>";
                  }).join("") + "</tr>";
                }).join("") + "</table>";
      }
    }
    el.innerHTML = html;
    el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function renderGroups() {
    const d = state.dataset;
    const metrics = datasetMetrics(d);
    const depth = parseInt(document.getElementById("group_depth").value, 10);
    const rows = groupRows(moduleRows(d, state.compiled), metrics, depth);
    const columns = [{ data: "group", title: "group", render: function (v, kind, r) {
                       return kind === "display" ? '<span class="chip" style="background:' + colourOf(r.top) + '"></span>' + escapeHTML(v) : v; } },
                     num("modules", "modules")].concat(metricColumns(metrics));
    const sortBy = columns.findIndex(function (c) { return c.data === "time_real"; });
    table("groups_table", rows, columns, [[sortBy > 0 ? sortBy : 1, "desc"]], function (r) {
      document.getElementById("group_filter").value = r.top;
      showTab("modules");
    });
  }

  function renderKernels() {
    const rows = perfettoRows(state.dataset, "kernels", state.compiled, ["launches", "ms"]);
    table("kernels_table", rows, [text("kernel", "kernel"), text("module", "module"), groupColumn(),
                                  num("launches", "launches / event"), num("ms", "GPU time / event [ms]"),
                                  num("mean_us", "mean [us]"), num("max_us", "max [us]"),
                                  num("occupancy", "occupancy (est.)")], [[4, "desc"]]);
  }

  function renderTransfers() {
    const rows = perfettoRows(state.dataset, "copies", state.compiled, ["count", "MiB", "ms", "pageable"]);
    table("copies_table", rows, [text("module", "module"), groupColumn(), text("direction", "direction"),
                                 num("count", "copies / event"), num("MiB", "MiB / event"), num("ms", "GPU time / event [ms]"),
                                 num("GBps", "GB/s"), num("pageable", "pageable / event", "pageable")], [[4, "desc"]]);
    const dirs = state.dataset.perfetto.summary.copies || {};
    const names = Object.keys(dirs);
    chart("copies_chart", {
      type: "bar",
      data: { labels: names, datasets: [
        { label: "MiB / event", data: names.map(function (n) { return dirs[n].MiB_per_event; }), backgroundColor: "#5790fc", yAxisID: "y" },
        { label: "copies / event", data: names.map(function (n) { return dirs[n].copies_per_event; }), backgroundColor: "#f89c20", yAxisID: "y1" },
        { label: "pageable / event", data: names.map(function (n) { return dirs[n].pageable_per_event; }), backgroundColor: "#e42536", yAxisID: "y1" }] },
      options: { responsive: true, maintainAspectRatio: false, plugins: { title: { display: true, text: "steady state, per direction" } },
                 scales: { y: { title: { display: true, text: "MiB / event" } },
                           y1: { position: "right", grid: { drawOnChartArea: false }, title: { display: true, text: "copies / event" } } } }
    });
  }

  function renderMemory() {
    const spaces = memorySeries(state.dataset);
    const container = document.getElementById("memory_charts");
    container.innerHTML = "";
    const colours = { "CUDA allocated": "#964a8b", cached: "#5790fc", live: "#f89c20", requested: "#e42536" };
    for (const space of Object.keys(spaces).sort()) {
      const div = document.createElement("div");
      div.className = "chart_box";
      div.innerHTML = "<canvas id='memory_" + space.replace(/[^a-z0-9]/gi, "_") + "'></canvas>";
      container.appendChild(div);
      const kinds = spaces[space];
      chart("memory_" + space.replace(/[^a-z0-9]/gi, "_"), {
        type: "line",
        data: { datasets: Object.keys(kinds).map(function (k) {
          return { label: k, data: kinds[k].map(function (p) { return { x: p[0], y: p[1] }; }), stepped: true,
                   borderColor: colours[k] || "#9c9ca1", pointRadius: 0, borderWidth: 1.5 };
        }) },
        options: { responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
                   plugins: { title: { display: true, text: (space.endsWith("host") ? "pinned host memory" : "GPU memory") + " (" + space + "), peak per second" } },
                   scales: { x: { type: "linear", title: { display: true, text: "time [s]" } },
                             y: { beginAtZero: true, title: { display: true, text: "MiB" } } } }
      });
    }
    const rows = perfettoRows(state.dataset, "allocations", state.compiled, ["count", "MiB", "requested_MiB"]);
    table("alloc_table", rows, [text("module", "module"), groupColumn(), text("space", "space"), num("count", "allocations / event"),
                                num("MiB", "MiB / event"), num("requested_MiB", "requested MiB / event"),
                                num("cache_hit_rate", "cache hit rate")], [[4, "desc"]]);
    const cuda = perfettoRows(state.dataset, "cuda_allocations", state.compiled, ["count", "MiB"]);
    table("cuda_table", cuda, [text("module", "module"), groupColumn(), text("space", "space"), num("count", "CUDA allocations / event"),
                               num("MiB", "MiB / event"), num("async_fraction", "stream-ordered fraction")], [[4, "desc"]]);
  }

  function renderTimeline() {
    const d = state.dataset, s = d.perfetto.summary;
    const windowInput = document.getElementById("window_s");
    const series = eventSeries(d, Math.max(0.1, parseFloat(windowInput.value) || 5));
    const reps = d.perfetto.series.repetitions;
    chart("throughput_chart", {
      type: "line",
      data: { datasets: [{ label: "throughput in " + windowInput.value + " s windows (steady state)", data: series.throughput,
                           stepped: "middle", borderColor: "#5790fc", pointRadius: 0, spanGaps: false },
                         { label: "mean " + fmt(s.throughput.events_per_s) + " ev/s",
                           data: [{ x: Math.min.apply(null, reps.map(function (r) { return r[1]; })), y: s.throughput.events_per_s },
                                  { x: Math.max.apply(null, reps.map(function (r) { return r[2]; })), y: s.throughput.events_per_s }],
                           borderColor: "#f89c20", borderDash: [6, 4], pointRadius: 0 }] },
      options: { responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
                 scales: { x: { type: "linear", title: { display: true, text: "time [s] (warm-up of each repetition / step excluded)" } },
                           y: { beginAtZero: true, title: { display: true, text: "events / s" } } } }
    });
    const h = histogram(series.latency, 40);
    chart("latency_chart", {
      type: "bar",
      data: { labels: h.edges.map(function (e) { return fmt(e + h.width / 2); }),
              datasets: [{ label: series.steady + " steady-state events", data: h.counts, backgroundColor: "#5790fc", barPercentage: 1, categoryPercentage: 1 }] },
      options: { responsive: true, maintainAspectRatio: false, animation: false,
                 scales: { x: { title: { display: true, text: "event latency [ms]" } }, y: { title: { display: true, text: "events" } } } }
    });
    const k = s.threads ? s.threads.time_fraction_with_k_busy : {};
    chart("threads_chart", {
      type: "bar",
      data: { labels: Object.keys(k), datasets: [{ label: "fraction of the time [%]", data: Object.values(k).map(function (x) { return 100 * x; }), backgroundColor: "#5790fc" }] },
      options: { responsive: true, maintainAspectRatio: false, animation: false,
                 scales: { x: { title: { display: true, text: "busy threads" } }, y: { title: { display: true, text: "% of the time" } } } }
    });
  }

  // ---- start

  window.addEventListener("DOMContentLoaded", function () {
    fillMenu("dataset_menu", typeof datasets !== "undefined" ? datasets : [], state.config.dataset);
    fillMenu("groups_menu", typeof groups !== "undefined" ? groups : [], state.config.groups);
    fillMenu("colours_menu", typeof colours !== "undefined" ? colours : [], state.config.colours);
    document.getElementById("dataset_menu").addEventListener("change", function (e) { if (e.target.value) loadDataset(e.target.value); });
    document.getElementById("upload").addEventListener("change", function (e) { if (e.target.files.length) uploadDataset(e.target.files[0]); });
    document.getElementById("groups_menu").addEventListener("change", function (e) { state.config.groups = e.target.value; loadGroups().then(render); });
    document.getElementById("colours_menu").addEventListener("change", function (e) { state.config.colours = e.target.value; loadColours().then(render); });
    document.getElementById("group_filter").addEventListener("change", renderModules);
    document.getElementById("group_depth").addEventListener("change", renderGroups);
    document.getElementById("window_s").addEventListener("change", renderTimeline);
    for (const el of document.querySelectorAll(".tab")) el.addEventListener("click", function () { showTab(el.id.slice(4)); });
    Promise.all([loadGroups(), loadColours()]).then(function () {
      if (state.config.dataset) loadDataset(state.config.dataset).catch(function (e) { setStatus(String(e)); });
      else setStatus("select a dataset or upload a file (a FastTimerService resources.json, or a *_circles.json from perfetto_metrics.py)");
    }).catch(function (e) { setStatus(String(e)); });
  });
}
