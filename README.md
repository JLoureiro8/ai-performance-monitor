# ⚡ AI Performance Monitor

A GitHub Action that runs on every PR and delivers a full performance analysis as a PR comment — combining real load testing with AI-powered impact prediction and regression detection.

Powered by [Claude](https://anthropic.com) (Anthropic) + [k6](https://k6.io). Language-agnostic — works with .NET C#, TypeScript, Node.js, Python, Go, Java, Ruby, and more.

---

## What it does

### 🔮 AI Impact Prediction (before tests run)
Claude reads the git diff and predicts which endpoints are at risk based on what changed — database queries, shared middleware, authentication, serialization, business logic. No other tool does this.

### 📊 Load Testing with k6
Automatically discovers all API endpoints in your codebase and generates a k6 load test script. Runs a staged load test (ramp up → sustained → ramp down) measuring:
- Average, p50, p90, p95, p99 latency per endpoint
- Throughput (requests/second)
- Error rate

### 🔍 Regression Detection
Compares results against a stored baseline from the last clean run on `main`. Flags regressions above 20% degradation in p95 latency or a 5% increase in error rate. Connects regressions back to specific changes in the diff.

### 💬 PR Comment Report
Posts (and updates — never spams) a single structured PR comment with:
- Prediction, results, regression verdict
- ✅ / 🟡 / 🔴 overall verdict
- Actionable recommendations

---

## Setup

### 1. Copy the files into your repo

```
your-repo/
├── .github/
│   ├── workflows/
│   │   └── performance-monitor.yml
│   └── scripts/
│       ├── scan-endpoints.js
│       ├── run-performance-tests.js
│       └── generate-perf-report.js
```

### 2. Add GitHub Secrets

Go to **Settings → Secrets and variables → Actions**:

| Secret | Required | Description |
|--------|----------|-------------|
| `ANTHROPIC_API_KEY` | ✅ Always | Claude API key from [console.anthropic.com](https://console.anthropic.com) |
| `PERF_TARGET_URL` | ⚡ Recommended | Staging/dev URL e.g. `https://staging.myapp.com` |

### 3. How target URL resolution works

The action automatically picks the right mode:

```
PERF_TARGET_URL secret set?
        ├── YES → Option A: hit that URL directly (recommended)
        └── NO  → Option B: try to start the service locally
                      ├── .NET  → dotnet run
                      ├── Node  → npm start
                      └── Python → uvicorn main:app
```

> **Option B caveat:** Local startup works best for simple services.
> If your service needs a database or external APIs, set `PERF_TARGET_URL`
> pointing to a staging environment for reliable results.

---

## PR Comment Example

```
🟢 No performance concerns

🔮 Impact Prediction
This PR modifies UserRepository.cs — specifically the GetByEmail query.
The GET /users/{id} and POST /auth/login endpoints both call this method
and are the highest-risk endpoints for latency impact.

📊 Load Test Results
p95 latency: 143ms — well within acceptable range for a user lookup endpoint.
Error rate: 0.00% — no failures under 10 VU load.
Throughput: 68 req/s sustained.

🔍 Regression Analysis
No regressions vs baseline. The query change in UserRepository.cs
appears to have had no measurable latency impact.

💡 Recommendations
- Consider adding an index on the email column if query volume grows
- The POST /auth/login p99 (890ms) is worth monitoring under higher load
```

---

## Customization

### Change regression sensitivity
In `run-performance-tests.js`:
```js
const REGRESSION_THRESHOLD_PCT = 20; // Flag if p95 degrades by more than 20%
const ERROR_RATE_THRESHOLD = 0.05;   // Flag if error rate exceeds 5%
```

### Change load profile
In `scan-endpoints.js`, edit the k6 `options.stages`:
```js
stages: [
  { duration: '15s', target: 5  },  // ramp up
  { duration: '30s', target: 10 },  // sustained load
  { duration: '10s', target: 0  },  // ramp down
],
```

### Add auth headers
If your endpoints require authentication, add a `PERF_AUTH_TOKEN` secret and inject it in `scan-endpoints.js`:
```js
const headers = { Authorization: `Bearer ${process.env.PERF_AUTH_TOKEN}` };
```

### Override space per repo
Trigger manually from the Actions tab and provide a `target_url` input to override the secret for that run.

---

## Baseline management

- Baseline is saved automatically after every clean run on `main`
- Stored as a GitHub Actions artifact (`performance-baseline`) with 90-day retention
- First run has no baseline — results are saved and used from the next PR onward
- To reset the baseline, delete the `performance-baseline` artifact from the Actions tab

---

## Cost

Each run costs approximately **$0.01–0.03** via the Anthropic API (Claude Sonnet).
k6 is fully open source — no account or license needed.
