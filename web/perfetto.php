<!DOCTYPE html>
<!--
Perfetto view for CMSSW resource utilisation

Server-side (PHP), as piechart.php and barchart.php:
  - sanitises the ?data_name= query parameter
  - lists the dataset, group and colour JSON files

Client-side (perfetto.js):
  - any FastTimerService resources.json: all the modules in one table (sort, search, filter by group), group totals
  - the files written by perfetto_metrics.py (CMSSW Profiling tools), with their "perfetto" section: per-module
    steady-state statistics, GPU kernels, copies (pageable ones flagged), caching-allocator and CUDA allocations,
    memory vs time, throughput vs time, event latency, busy threads
  - same groups and colour schemes as the other views; the dataset can be opened in them with the links on top
-->
<html lang="en">
<head>
  <title>CMSSW resource utilisation - perfetto view</title>
  <meta charset="utf-8"/>
  <link rel="icon" href="favicon.ico"/>
  <!-- Chart.js -->
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
  <!-- jQuery, DataTables -->
  <link rel="stylesheet" type="text/css" href="DataTables/datatables.min.css"/>
  <script type="text/javascript" src="DataTables/datatables.min.js"></script>
  <script type="text/javascript">
  <?php
    $data_name = "data";
    if (isset($_GET["data_name"]) && preg_match('/^[a-z0-9_-]*$/', $_GET["data_name"])) {
      $data_name = $_GET["data_name"];
    }
    function preformat($file) {
      $file = explode('/', $file);
      unset($file[0]);
      $file = implode('/', $file);
      if (dirname($file) == '.')
        return "'" . basename($file, ".json") . "'";
      else
        return "'" . dirname($file) . "/" . basename($file, ".json") . "'";
    }
    function rglob($pattern, $flags = 0) {
      $files = glob($pattern, $flags);
      foreach (glob(dirname($pattern).'/*', GLOB_ONLYDIR) as $dir) {
        $files = array_merge($files, rglob($dir.'/'.basename($pattern), $flags));
      }
      return $files;
    }
    print("var data_name = \"$data_name\";\n");
    print("var datasets = [ " . join(", ", array_map("preformat", rglob($data_name.'/*.json'))) . " ];\n");
    print("var groups = [ " . join(", ", array_map("preformat", glob('groups/*.json'))) . " ];\n");
    print("var colours = [ " . join(", ", array_map("preformat", glob('colours/*.json'))) . " ];\n");
  ?>
  </script>
  <script type="text/javascript" src="perfetto.js"></script>
  <style>
    body { font-family: sans-serif; margin: 0 16px 24px; font-size: 14px; color: #222; }
    header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; padding: 10px 0; border-bottom: 1px solid #ddd; }
    header h1 { font-size: 18px; margin: 0 12px 0 0; }
    header label { white-space: nowrap; }
    header .links a { margin-right: 10px; }
    #status { color: #555; margin: 8px 0; font-style: italic; }
    #summary { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0 12px; }
    .card { border: 1px solid #ddd; border-radius: 6px; padding: 6px 10px; min-width: 120px; }
    .card_label { font-size: 11px; color: #666; }
    .card_value { font-size: 16px; font-weight: bold; }
    nav { display: flex; gap: 4px; border-bottom: 1px solid #ccc; margin-bottom: 10px; flex-wrap: wrap; }
    .tab { border: 1px solid #ccc; border-bottom: none; background: #f4f4f4; padding: 6px 14px; cursor: pointer; border-radius: 6px 6px 0 0; font-size: 14px; }
    .tab.active { background: white; font-weight: bold; position: relative; top: 1px; }
    .tab:disabled { color: #aaa; cursor: default; }
    .controls { margin: 6px 0 10px; display: flex; gap: 16px; align-items: center; flex-wrap: wrap; }
    table.dataTable { font-size: 13px; }
    table.dataTable td { max-width: 420px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    td.pageable { color: #b42318; font-weight: bold; }
    .chip { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 6px; vertical-align: middle; border: 1px solid #0002; }
    #module_detail { margin-top: 14px; padding: 8px 12px; border: 1px solid #ddd; border-radius: 6px; min-height: 2em; }
    table.detail { border-collapse: collapse; margin-bottom: 8px; }
    table.detail th, table.detail td { padding: 2px 10px; border-bottom: 1px solid #eee; text-align: left; }
    table.detail td.num { text-align: right; font-variant-numeric: tabular-nums; }
    .chart_box { position: relative; height: 320px; margin-bottom: 16px; }
    .charts_row { display: flex; gap: 16px; flex-wrap: wrap; }
    .charts_row .chart_box { flex: 1 1 420px; }
    .note { color: #666; font-size: 12px; }
  </style>
</head>
<body>
  <header>
    <h1>CMSSW resource utilisation — perfetto view</h1>
    <label>Dataset <select id="dataset_menu"><option value="">select a dataset</option></select></label>
    <label>or upload <input type="file" id="upload" accept=".json,application/json"/></label>
    <label>Groups <select id="groups_menu"></select></label>
    <label>Colours <select id="colours_menu"></select></label>
    <span class="links">Same dataset in: <a id="link_piechart" href="piechart.php">pie chart</a><a id="link_barchart" href="barchart.php">bar chart</a></span>
  </header>
  <div id="status"></div>
  <div id="summary"></div>
  <nav>
    <button class="tab" id="tab_modules">Modules</button>
    <button class="tab" id="tab_groups">Groups</button>
    <button class="tab" id="tab_kernels">GPU kernels</button>
    <button class="tab" id="tab_transfers">Copies</button>
    <button class="tab" id="tab_memory">Memory</button>
    <button class="tab" id="tab_timeline">Throughput and latency</button>
  </nav>

  <section class="view" id="view_modules">
    <div class="controls">
      <label>Group <select id="group_filter"><option value="">all groups</option></select></label>
      <span class="note">per event: totals of the job divided by its events, as in the other views. p50 / p90: steady state, from the trace.</span>
    </div>
    <table id="modules_table" class="display compact" style="width:100%"></table>
    <div id="module_detail"></div>
  </section>

  <section class="view" id="view_groups">
    <div class="controls">
      <label>Depth <select id="group_depth"><option value="1">top level</option><option value="2">2 levels</option><option value="0">full path</option></select></label>
      <span class="note">click a group to see its modules</span>
    </div>
    <table id="groups_table" class="display compact" style="width:100%"></table>
  </section>

  <section class="view" id="view_kernels">
    <p class="note">every kernel, with the module that launched it (CUPTI): per event over all the events. Occupancy: estimate from the launch configuration and the resources of the kernel.</p>
    <table id="kernels_table" class="display compact" style="width:100%"></table>
  </section>

  <section class="view" id="view_transfers">
    <div class="chart_box" style="height:260px"><canvas id="copies_chart"></canvas></div>
    <p class="note">copies and memsets by issuing module and direction, per event over all the events. A copy from or to pageable host memory is synchronous for the host thread that issues it.</p>
    <table id="copies_table" class="display compact" style="width:100%"></table>
  </section>

  <section class="view" id="view_memory">
    <div id="memory_charts"></div>
    <h3>Caching allocator: allocations per module</h3>
    <table id="alloc_table" class="display compact" style="width:100%"></table>
    <h3>All CUDA allocations per module (cudaMalloc, cudaHostAlloc, cudaMallocAsync, ...)</h3>
    <table id="cuda_table" class="display compact" style="width:100%"></table>
  </section>

  <section class="view" id="view_timeline">
    <div class="controls"><label>Window <input id="window_s" type="number" value="5" min="0.1" step="any" style="width:5em"/> s</label></div>
    <div class="chart_box"><canvas id="throughput_chart"></canvas></div>
    <div class="charts_row">
      <div class="chart_box"><canvas id="latency_chart"></canvas></div>
      <div class="chart_box"><canvas id="threads_chart"></canvas></div>
    </div>
  </section>

  <p class="note">Data: FastTimerService resources.json, and the trace analysis of <a href="https://perfetto.dev">Perfetto</a> traces of the CMSSW PerfettoTraceService. Source: <a href="https://github.com/fwyzard/circles">circles</a>.</p>
</body>
</html>
