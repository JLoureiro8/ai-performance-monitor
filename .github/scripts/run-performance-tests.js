/**
 * run-performance-tests.js
 *
 * 1. Injects the real target URL into the k6 script
 * 2. Runs k6 and captures structured results
 * 3. Compares results against stored baseline
 * 4. Outputs results + regression flags for Claude to analyze
 */

const fs = require("fs");
const { execSync, spawnSync } = require("child_process");

const TARGET_URL = process.env.TARGET_URL || "http://localhost:5000";
const ENDPOINTS_PAYLOAD = process.env.ENDPOINTS_PAYLOAD || "{}";
const BASELINE_PATH = process.env.BASELINE_PATH || "/tmp/baseline/baseline.json";
const RESULTS_PATH = process.env.RESULTS_PATH || "/tmp/perf-results.json";
const K6_SCRIPT_PATH = "/tmp/k6-tests.js";
const K6_RESULTS_PATH = "/tmp/k6-raw-results.json";

const REGRESSION_THRESHOLD_PCT = 20; // Flag if p95 degrades by more than 20%
const ERROR_RATE_THRESHOLD = 0.05;   // Flag if error rate exceeds 5%

// ─── Helpers ──────────────────────────────────────────────────────────────────

function setOutput(name, value) {
  const escaped = String(value)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
  console.log(`::set-output name=${name}::${escaped}`);
}

function loadBaseline() {
  try {
    if (fs.existsSync(BASELINE_PATH)) {
      const raw = fs.readFileSync(BASELINE_PATH, "utf8");
      return JSON.parse(raw);
    }
  } catch (e) {
    console.log(`⚠️  Could not load baseline: ${e.message}`);
  }
  return null;
}

function pct(value, total) {
  return total > 0 ? ((value / total) * 100).toFixed(1) : "0.0";
}

// ─── Inject target URL into k6 script ────────────────────────────────────────

function prepareK6Script() {
  if (!fs.existsSync(K6_SCRIPT_PATH)) {
    throw new Error("k6 script not found at /tmp/k6-tests.js — did scan-endpoints.js run?");
  }
  let script = fs.readFileSync(K6_SCRIPT_PATH, "utf8");
  script = script.replace(/__TARGET_URL__/g, TARGET_URL);
  fs.writeFileSync(K6_SCRIPT_PATH, script);
  console.log(`✅ k6 script ready — targeting ${TARGET_URL}`);
}

// ─── Run k6 ───────────────────────────────────────────────────────────────────

function runK6() {
  console.log("🚀 Running k6 load tests...");

  const result = spawnSync(
    "k6",
    [
      "run",
      "--out", `json=${K6_RESULTS_PATH}`,
      "--summary-export", "/tmp/k6-summary.json",
      K6_SCRIPT_PATH,
    ],
    { stdio: "inherit", timeout: 120_000 }
  );

  if (result.status !== 0 && result.status !== null) {
    // k6 exits non-zero when thresholds fail — that's expected, not a crash
    console.log(`⚠️  k6 exited with status ${result.status} (thresholds may have failed)`);
  }

  console.log("✅ k6 run complete");
}

// ─── Parse k6 summary ─────────────────────────────────────────────────────────

function parseK6Summary() {
  const summaryPath = "/tmp/k6-summary.json";
  if (!fs.existsSync(summaryPath)) {
    throw new Error("k6 summary not found — k6 may have failed to run");
  }

  const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
  const metrics = summary.metrics || {};

  const get = (key, stat) => metrics[key]?.values?.[stat] ?? metrics[key]?.[stat] ?? null;

  return {
    http_req_duration: {
      avg:  get("http_req_duration", "avg"),
      p50:  get("http_req_duration", "p(50)"),
      p90:  get("http_req_duration", "p(90)"),
      p95:  get("http_req_duration", "p(95)"),
      p99:  get("http_req_duration", "p(99)"),
      max:  get("http_req_duration", "max"),
      min:  get("http_req_duration", "min"),
    },
    http_req_failed: {
      rate: get("http_req_failed", "rate"),
      passes: get("http_req_failed", "passes"),
      fails:  get("http_req_failed", "fails"),
    },
    http_reqs: {
      count: get("http_reqs", "count"),
      rate:  get("http_reqs", "rate"),
    },
    vus_max:    get("vus_max", "value") ?? get("vus_max", "max"),
    iterations: get("iterations", "count"),
    // Per-endpoint custom metric
    endpoint_duration: metrics["endpoint_duration"] || null,
  };
}

// ─── Parse per-endpoint results from raw k6 JSON output ──────────────────────

function parsePerEndpointResults() {
  if (!fs.existsSync(K6_RESULTS_PATH)) return {};

  const endpointStats = {};

  try {
    const lines = fs.readFileSync(K6_RESULTS_PATH, "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (
          entry.type === "Point" &&
          entry.metric === "endpoint_duration" &&
          entry.data?.tags?.endpoint
        ) {
          const ep = entry.data.tags.endpoint;
          if (!endpointStats[ep]) endpointStats[ep] = [];
          endpointStats[ep].push(entry.data.value);
        }
      } catch { /* skip malformed lines */ }
    }
  } catch (e) {
    console.log(`⚠️  Could not parse per-endpoint results: ${e.message}`);
  }

  // Compute stats per endpoint
  const result = {};
  for (const [ep, values] of Object.entries(endpointStats)) {
    if (values.length === 0) continue;
    const sorted = [...values].sort((a, b) => a - b);
    const sum = values.reduce((a, b) => a + b, 0);
    result[ep] = {
      count: values.length,
      avg:   +(sum / values.length).toFixed(2),
      p50:   +sorted[Math.floor(sorted.length * 0.50)].toFixed(2),
      p95:   +sorted[Math.floor(sorted.length * 0.95)].toFixed(2),
      max:   +sorted[sorted.length - 1].toFixed(2),
    };
  }

  return result;
}

// ─── Regression detection ─────────────────────────────────────────────────────

function detectRegressions(current, baseline) {
  if (!baseline) return { regressions: [], improvements: [], noBaseline: true };

  const regressions = [];
  const improvements = [];

  // Global p95 regression
  const currP95 = current.summary.http_req_duration.p95;
  const baseP95 = baseline.summary.http_req_duration.p95;

  if (currP95 && baseP95) {
    const changePct = ((currP95 - baseP95) / baseP95) * 100;
    if (changePct > REGRESSION_THRESHOLD_PCT) {
      regressions.push({
        type: "global",
        metric: "p95 latency",
        baseline: baseP95.toFixed(2),
        current: currP95.toFixed(2),
        changePct: changePct.toFixed(1),
        severity: changePct > 50 ? "critical" : "warning",
      });
    } else if (changePct < -REGRESSION_THRESHOLD_PCT) {
      improvements.push({
        type: "global",
        metric: "p95 latency",
        baseline: baseP95.toFixed(2),
        current: currP95.toFixed(2),
        changePct: Math.abs(changePct).toFixed(1),
      });
    }
  }

  // Error rate regression
  const currErr = current.summary.http_req_failed.rate;
  const baseErr = baseline.summary.http_req_failed.rate;
  if (currErr && baseErr && currErr > baseErr + ERROR_RATE_THRESHOLD) {
    regressions.push({
      type: "global",
      metric: "error rate",
      baseline: `${pct(baseErr, 1)}%`,
      current: `${pct(currErr, 1)}%`,
      changePct: ((currErr - baseErr) * 100).toFixed(1),
      severity: "critical",
    });
  }

  // Per-endpoint regressions
  const currEps = current.perEndpoint || {};
  const baseEps = baseline.perEndpoint || {};

  for (const [ep, stats] of Object.entries(currEps)) {
    if (!baseEps[ep]) continue;
    const changePct = ((stats.p95 - baseEps[ep].p95) / baseEps[ep].p95) * 100;
    if (changePct > REGRESSION_THRESHOLD_PCT) {
      regressions.push({
        type: "endpoint",
        endpoint: ep,
        metric: "p95 latency",
        baseline: baseEps[ep].p95.toFixed(2),
        current: stats.p95.toFixed(2),
        changePct: changePct.toFixed(1),
        severity: changePct > 50 ? "critical" : "warning",
      });
    } else if (changePct < -REGRESSION_THRESHOLD_PCT) {
      improvements.push({
        type: "endpoint",
        endpoint: ep,
        metric: "p95 latency",
        baseline: baseEps[ep].p95.toFixed(2),
        current: stats.p95.toFixed(2),
        changePct: Math.abs(changePct).toFixed(1),
      });
    }
  }

  return { regressions, improvements, noBaseline: false };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

(async function main() {
  try {
    prepareK6Script();
    runK6();

    console.log("📊 Parsing results...");
    const summary = parseK6Summary();
    const perEndpoint = parsePerEndpointResults();
    const baseline = loadBaseline();
    const baselineExists = baseline !== null;

    console.log(`✅ Baseline ${baselineExists ? "loaded" : "not found (first run)"}`);

    const currentResults = { summary, perEndpoint, timestamp: new Date().toISOString() };
    const { regressions, improvements, noBaseline } = detectRegressions(currentResults, baseline);

    console.log(`\n📈 Results summary:`);
    console.log(`   p95 latency:  ${summary.http_req_duration.p95?.toFixed(2)}ms`);
    console.log(`   avg latency:  ${summary.http_req_duration.avg?.toFixed(2)}ms`);
    console.log(`   error rate:   ${((summary.http_req_failed.rate || 0) * 100).toFixed(2)}%`);
    console.log(`   total reqs:   ${summary.http_reqs.count}`);

    if (regressions.length > 0) {
      console.log(`\n⚠️  ${regressions.length} regression(s) detected:`);
      for (const r of regressions) {
        console.log(`   ${r.severity.toUpperCase()}: ${r.metric} ${r.type === "endpoint" ? `(${r.endpoint})` : ""} +${r.changePct}%`);
      }
    } else if (!noBaseline) {
      console.log("\n✅ No regressions detected");
    }

    const output = {
      current: currentResults,
      baseline: baseline || null,
      regressions,
      improvements,
      baselineExists,
    };

    // Save full results for baseline upload
    fs.writeFileSync(RESULTS_PATH, JSON.stringify(currentResults, null, 2));

    // Output to GitHub Actions
    setOutput("results", JSON.stringify(output));
    setOutput("baseline_exists", String(baselineExists));
    setOutput("regression_count", String(regressions.length));

    console.log("\n✅ Performance test complete.");
  } catch (error) {
    console.error("❌ Performance test failed:", error.message);
    // Output empty results so the report step can still run with AI prediction only
    setOutput("results", JSON.stringify({ error: error.message }));
    setOutput("baseline_exists", "false");
    setOutput("regression_count", "0");
    process.exit(0); // Don't block the report step
  }
})();
