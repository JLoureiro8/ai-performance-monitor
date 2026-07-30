/**
 * generate-perf-report.js
 *
 * Sends to Claude:
 *   1. The git diff of the PR
 *   2. The discovered endpoints
 *   3. The k6 performance results + regression analysis
 *
 * Claude returns:
 *   - Prediction: which endpoints the diff likely impacts and why
 *   - Results interpretation: what the numbers mean
 *   - Regression verdict: confirmed / false alarm / new bottleneck
 *   - Actionable recommendations
 *
 * Output is a formatted markdown PR comment.
 */

const Anthropic = require("@anthropic-ai/sdk");

const client = new Anthropic.default({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const REPO_NAME     = process.env.REPO_NAME || "unknown-repo";
const PR_NUMBER     = process.env.PR_NUMBER || "?";
const GIT_DIFF      = process.env.GIT_DIFF || "";
const ENDPOINTS_RAW = process.env.ENDPOINTS_PAYLOAD || "{}";
const PERF_RESULTS  = process.env.PERF_RESULTS || "";
const BASELINE_EXISTS = process.env.BASELINE_EXISTS === "true";
const TESTS_RAN     = process.env.TESTS_RAN === "true";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function setOutput(name, value) {
  const escaped = String(value)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
  console.log(`::set-output name=${name}::${escaped}`);
}

function formatMs(ms) {
  if (ms === null || ms === undefined) return "N/A";
  return `${Number(ms).toFixed(1)}ms`;
}

function formatPct(rate) {
  if (rate === null || rate === undefined) return "N/A";
  return `${(Number(rate) * 100).toFixed(2)}%`;
}

function buildResultsSummaryText(results) {
  if (!results || results.error) return "Performance tests did not run or encountered an error.";

  const { current, regressions, improvements, baselineExists } = results;
  const s = current?.summary;
  if (!s) return "No summary data available.";

  const lines = [
    `**Global metrics (this run):**`,
    `| Metric | Value |`,
    `|--------|-------|`,
    `| avg latency | ${formatMs(s.http_req_duration?.avg)} |`,
    `| p50 latency | ${formatMs(s.http_req_duration?.p50)} |`,
    `| p95 latency | ${formatMs(s.http_req_duration?.p95)} |`,
    `| p99 latency | ${formatMs(s.http_req_duration?.p99)} |`,
    `| max latency | ${formatMs(s.http_req_duration?.max)} |`,
    `| error rate  | ${formatPct(s.http_req_failed?.rate)} |`,
    `| total requests | ${s.http_reqs?.count ?? "N/A"} |`,
    `| throughput  | ${s.http_reqs?.rate?.toFixed(1) ?? "N/A"} req/s |`,
  ];

  if (Object.keys(current.perEndpoint || {}).length > 0) {
    lines.push(`\n**Per-endpoint results:**`);
    lines.push(`| Endpoint | avg | p95 | max | requests |`);
    lines.push(`|----------|-----|-----|-----|----------|`);
    for (const [ep, stats] of Object.entries(current.perEndpoint)) {
      lines.push(`| \`${ep}\` | ${formatMs(stats.avg)} | ${formatMs(stats.p95)} | ${formatMs(stats.max)} | ${stats.count} |`);
    }
  }

  if (!baselineExists) {
    lines.push(`\n> ⚠️ No baseline available — this is the first run. Results will be saved as the new baseline.`);
  } else {
    if (regressions?.length > 0) {
      lines.push(`\n**Regressions detected:**`);
      for (const r of regressions) {
        const label = r.type === "endpoint" ? `\`${r.endpoint}\`` : "global";
        lines.push(`- 🔴 ${label} — ${r.metric}: ${r.baseline}ms → ${r.current}ms (+${r.changePct}%) [${r.severity}]`);
      }
    }
    if (improvements?.length > 0) {
      lines.push(`\n**Improvements detected:**`);
      for (const i of improvements) {
        const label = i.type === "endpoint" ? `\`${i.endpoint}\`` : "global";
        lines.push(`- 🟢 ${label} — ${i.metric}: ${i.baseline}ms → ${i.current}ms (-${i.changePct}%)`);
      }
    }
    if (!regressions?.length && !improvements?.length) {
      lines.push(`\n✅ No significant regressions or improvements vs baseline.`);
    }
  }

  return lines.join("\n");
}

// ─── Build Claude prompt ──────────────────────────────────────────────────────

function buildPrompt(endpointData, perfResults, resultsSummaryText) {
  const endpointList = (endpointData.endpoints || [])
    .map((ep) => `- ${ep.method} ${ep.path} (${ep.framework}, ${ep.file})`)
    .join("\n") || "No endpoints detected.";

  const testsSection = TESTS_RAN
    ? `## Performance Test Results\n${resultsSummaryText}`
    : `## Performance Tests\nTests did not run (service could not start or no target URL configured).\nProvide prediction-only analysis based on the diff.`;

  const baselineNote = BASELINE_EXISTS
    ? "A baseline exists from a previous run on main."
    : "No baseline exists yet — this is the first performance run.";

  return `You are a senior performance engineer reviewing a pull request for **${REPO_NAME}**.

Your job is to produce a performance analysis PR comment. Be specific, direct, and actionable.
Reference actual endpoint paths, class names, and line changes from the diff where relevant.
Never invent numbers or behavior not visible in the data provided.

---

## Git Diff (what changed in this PR)
\`\`\`diff
${GIT_DIFF || "No diff available."}
\`\`\`

## Discovered Endpoints
${endpointList}

${testsSection}

## Baseline Status
${baselineNote}

---

Generate a PR comment in this exact format:

## ⚡ AI Performance Monitor

### 🔮 Impact Prediction
Based on the diff, identify which endpoints are likely affected and why.
Be specific — reference actual changed code (class names, methods, queries, middleware).
If the diff touches shared infrastructure (auth, logging, DB context), flag all endpoints as potentially affected.
If no endpoints are likely affected, say so clearly.

### 📊 Load Test Results
${TESTS_RAN ? "Summarize and interpret the results. Explain what the numbers mean in practical terms — is p95 of Xms acceptable? Is the error rate concerning? Put the numbers in context." : "Tests did not run. Explain briefly why (no target URL or service failed to start) and what the developer should do to get test results."}

### 🔍 Regression Analysis
${TESTS_RAN && BASELINE_EXISTS ? "Confirm or dismiss each detected regression. Explain whether a regression is likely caused by this PR's changes or could be noise/environment. Connect regressions back to specific changes in the diff where possible." : TESTS_RAN && !BASELINE_EXISTS ? "No baseline to compare against. Note that this run's results will become the new baseline." : "No results to analyze. Skip this section."}

### ✅ Verdict
One of:
- 🟢 **No performance concerns** — brief explanation
- 🟡 **Monitor closely** — what to watch and why
- 🔴 **Performance regression detected** — what regressed, by how much, and recommended action before merge

### 💡 Recommendations
2-4 specific, actionable recommendations. Reference actual endpoints or code patterns.
Prioritize: fix regressions first, then optimization opportunities, then general advice.

---
Keep the tone professional and concise. A developer should be able to act on this comment immediately.`;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

(async function main() {
  console.log("🤖 Generating AI performance report...");

  let endpointData = { endpoints: [], total: 0, frameworks: {} };
  let perfResults = null;
  let resultsSummaryText = "";

  try {
    endpointData = JSON.parse(ENDPOINTS_RAW);
  } catch { /* use defaults */ }

  try {
    if (PERF_RESULTS) {
      perfResults = JSON.parse(PERF_RESULTS);
      resultsSummaryText = buildResultsSummaryText(perfResults);
    }
  } catch { /* use defaults */ }

  const prompt = buildPrompt(endpointData, perfResults, resultsSummaryText);

  try {
    const message = await client.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      system: "You are a senior performance engineer. Write clear, specific, actionable PR comments. Use markdown formatting. Never invent data.",
      messages: [{ role: "user", content: prompt }],
    });

    const aiAnalysis = message.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");

    // Build the final PR comment
    const now = new Date().toUTCString();
    const endpointCount = endpointData.total || 0;
    const regressionCount = perfResults?.regressions?.length || 0;

    const badges = [
      TESTS_RAN ? "![tests](https://img.shields.io/badge/load%20tests-ran-brightgreen)" : "![tests](https://img.shields.io/badge/load%20tests-skipped-yellow)",
      BASELINE_EXISTS ? "![baseline](https://img.shields.io/badge/baseline-available-brightgreen)" : "![baseline](https://img.shields.io/badge/baseline-first%20run-blue)",
      regressionCount > 0 ? `![regressions](https://img.shields.io/badge/regressions-${regressionCount}-red)` : "![regressions](https://img.shields.io/badge/regressions-none-brightgreen)",
    ].join(" ");

    const comment = `${badges}
> 🤖 Generated by AI Performance Monitor | ${endpointCount} endpoints scanned | ${now}

---

${aiAnalysis}

---
<details>
<summary>📋 Raw metrics</summary>

${resultsSummaryText || "_No test results available._"}

</details>`;

    console.log("✅ Report generated.");
    setOutput("report", comment);

  } catch (error) {
    console.error("❌ Failed to generate report:", error.message);

    // Fallback: post raw results without AI analysis
    const fallback = `## ⚡ AI Performance Monitor

> ⚠️ AI analysis failed: ${error.message}

${resultsSummaryText || "No performance data available."}`;

    setOutput("report", fallback);
    process.exit(0);
  }
})();
