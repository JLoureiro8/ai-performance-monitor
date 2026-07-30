/**
 * scan-endpoints.js
 *
 * Scans the repository for API endpoints across multiple frameworks:
 *   - .NET C# (ASP.NET Core controllers, minimal APIs)
 *   - TypeScript/Node (Express, Fastify, NestJS)
 *   - Python (FastAPI, Flask, Django)
 *   - Go (net/http, gin, echo)
 *   - Java (Spring Boot)
 *   - Ruby (Rails, Sinatra)
 *
 * Outputs a structured payload used to generate k6 test scripts.
 */

const fs = require("fs");
const path = require("path");

const WORKSPACE = process.env.GITHUB_WORKSPACE || process.cwd();

const IGNORED_DIRS = new Set([
  "node_modules", ".git", ".github", "dist", "build", "out",
  "bin", "obj", ".next", "coverage", "__pycache__", "vendor",
  "target", "packages", ".venv", "venv", "migrations", "wwwroot",
  "static", "public", "assets", "test", "tests", "spec", "__tests__",
]);

const CODE_EXTENSIONS = new Set([
  ".cs", ".ts", ".tsx", ".js", ".jsx",
  ".py", ".go", ".java", ".rb",
]);

// ─── Endpoint extractors per framework ───────────────────────────────────────

const EXTRACTORS = [
  // .NET ASP.NET Core — [HttpGet("path")] / [Route("path")]
  {
    name: "ASP.NET Core",
    match: (content) => /\[ApiController\]|\[HttpGet|\[HttpPost|\[HttpPut|\[HttpDelete|\[HttpPatch/.test(content),
    extract: (content, filePath) => {
      const endpoints = [];
      const routePrefix = (content.match(/\[Route\("([^"]+)"\)\]/) || [])[1] || "";

      const methodRegex = /\[(HttpGet|HttpPost|HttpPut|HttpDelete|HttpPatch)(?:\("([^"]*)"\))?\]/g;
      let match;
      while ((match = methodRegex.exec(content)) !== null) {
        const method = match[1].replace("Http", "").toUpperCase();
        const subPath = match[2] || "";
        const fullPath = `/${routePrefix}/${subPath}`.replace(/\/+/g, "/").replace(/\/$/, "") || "/";

        // Try to grab the method name that follows
        const afterAttr = content.slice(match.index + match[0].length);
        const methodName = (afterAttr.match(/(?:public|private|protected)\s+\S+\s+(\w+)\s*\(/) || [])[1] || "unknown";

        endpoints.push({ method, path: fullPath, handler: methodName, file: filePath, framework: "ASP.NET Core" });
      }

      // Minimal API: app.MapGet / app.MapPost etc.
      const minimalRegex = /app\.Map(Get|Post|Put|Delete|Patch)\s*\(\s*"([^"]+)"/g;
      while ((match = minimalRegex.exec(content)) !== null) {
        endpoints.push({
          method: match[1].toUpperCase(),
          path: match[2],
          handler: match[2],
          file: filePath,
          framework: "ASP.NET Minimal API",
        });
      }

      return endpoints;
    },
  },

  // Express / Fastify / NestJS (TypeScript/Node)
  {
    name: "Express/Fastify",
    match: (content) => /(?:app|router|server)\.(get|post|put|delete|patch)\s*\(|@(Get|Post|Put|Delete|Patch)\s*\(/.test(content),
    extract: (content, filePath) => {
      const endpoints = [];

      // Express/Fastify style: app.get('/path', ...)
      const expressRegex = /(?:app|router|server|fastify)\.(get|post|put|delete|patch)\s*\(\s*['"`]([^'"`]+)['"`]/gi;
      let match;
      while ((match = expressRegex.exec(content)) !== null) {
        endpoints.push({
          method: match[1].toUpperCase(),
          path: match[2],
          handler: match[2],
          file: filePath,
          framework: "Express/Fastify",
        });
      }

      // NestJS decorators: @Get('/path')
      const nestRegex = /@(Get|Post|Put|Delete|Patch)\s*\(\s*['"`]?([^'"`\)]+)?['"`]?\s*\)/g;
      while ((match = nestRegex.exec(content)) !== null) {
        endpoints.push({
          method: match[1].toUpperCase(),
          path: match[2]?.trim() || "/",
          handler: match[2] || "/",
          file: filePath,
          framework: "NestJS",
        });
      }

      return endpoints;
    },
  },

  // FastAPI / Flask (Python)
  {
    name: "FastAPI/Flask",
    match: (content) => /@app\.(get|post|put|delete|patch)|@router\.(get|post|put|delete|patch)/.test(content),
    extract: (content, filePath) => {
      const endpoints = [];
      const regex = /@(?:app|router|blueprint)\.(get|post|put|delete|patch)\s*\(\s*['"]([^'"]+)['"]/g;
      let match;
      while ((match = regex.exec(content)) !== null) {
        endpoints.push({
          method: match[1].toUpperCase(),
          path: match[2],
          handler: match[2],
          file: filePath,
          framework: "FastAPI/Flask",
        });
      }
      return endpoints;
    },
  },

  // Go (gin, echo, net/http)
  {
    name: "Go",
    match: (content) => /r\.(GET|POST|PUT|DELETE|PATCH)|e\.(GET|POST|PUT|DELETE|PATCH)|http\.HandleFunc/.test(content),
    extract: (content, filePath) => {
      const endpoints = [];

      // Gin/Echo: r.GET("/path", handler)
      const ginRegex = /(?:r|e|g|router|engine)\.(GET|POST|PUT|DELETE|PATCH)\s*\(\s*"([^"]+)"/g;
      let match;
      while ((match = ginRegex.exec(content)) !== null) {
        endpoints.push({
          method: match[1],
          path: match[2],
          handler: match[2],
          file: filePath,
          framework: "Gin/Echo",
        });
      }

      // net/http: http.HandleFunc("/path", handler)
      const httpRegex = /http\.HandleFunc\s*\(\s*"([^"]+)"/g;
      while ((match = httpRegex.exec(content)) !== null) {
        endpoints.push({
          method: "GET",
          path: match[1],
          handler: match[1],
          file: filePath,
          framework: "net/http",
        });
      }

      return endpoints;
    },
  },

  // Spring Boot (Java)
  {
    name: "Spring Boot",
    match: (content) => /@(GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping)/.test(content),
    extract: (content, filePath) => {
      const endpoints = [];
      const regex = /@(GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping)\s*\(\s*(?:value\s*=\s*)?['"]([^'"]+)['"]/g;
      const methodMap = { GetMapping: "GET", PostMapping: "POST", PutMapping: "PUT", DeleteMapping: "DELETE", PatchMapping: "PATCH" };
      let match;
      while ((match = regex.exec(content)) !== null) {
        endpoints.push({
          method: methodMap[match[1]] || "GET",
          path: match[2],
          handler: match[2],
          file: filePath,
          framework: "Spring Boot",
        });
      }
      return endpoints;
    },
  },

  // Rails / Sinatra (Ruby)
  {
    name: "Rails/Sinatra",
    match: (content) => /^\s*(get|post|put|delete|patch)\s+['"]/.test(content),
    extract: (content, filePath) => {
      const endpoints = [];
      const regex = /^\s*(get|post|put|delete|patch)\s+['"]([^'"]+)['"]/gm;
      let match;
      while ((match = regex.exec(content)) !== null) {
        endpoints.push({
          method: match[1].toUpperCase(),
          path: match[2],
          handler: match[2],
          file: filePath,
          framework: "Rails/Sinatra",
        });
      }
      return endpoints;
    },
  },
];

// ─── Walker ───────────────────────────────────────────────────────────────────

function walkAndExtract(dirPath, endpoints = [], depth = 0) {
  if (depth > 8) return endpoints;

  let entries;
  try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return endpoints; }

  for (const entry of entries) {
    if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dirPath, entry.name);

    if (entry.isDirectory()) {
      walkAndExtract(fullPath, endpoints, depth + 1);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      try {
        const stats = fs.statSync(fullPath);
        if (stats.size / 1024 > 100) continue;

        const content = fs.readFileSync(fullPath, "utf8");
        const relativePath = path.relative(WORKSPACE, fullPath);

        for (const extractor of EXTRACTORS) {
          if (extractor.match(content)) {
            const found = extractor.extract(content, relativePath);
            endpoints.push(...found);
          }
        }
      } catch { /* skip */ }
    }
  }

  return endpoints;
}

// ─── k6 script generator ──────────────────────────────────────────────────────

function generateK6Script(endpoints, targetUrl) {
  const scenarios = endpoints.slice(0, 20).map((ep, i) => {
    const safePath = ep.path.replace(/:[^/]+/g, "1").replace(/\{[^}]+\}/g, "1");
    const fullUrl = `${targetUrl}${safePath}`;
    const method = ep.method.toLowerCase();

    return `
  // ${ep.framework}: ${ep.method} ${ep.path} (${ep.file})
  const res${i} = http.${method === "get" || method === "delete" ? method : "post"}(
    '${fullUrl}',
    ${method !== "get" && method !== "delete" ? "JSON.stringify({}), { headers: { 'Content-Type': 'application/json' } }" : "null"}
  );
  check(res${i}, {
    '${ep.method} ${ep.path} status < 500': (r) => r.status < 500,
    '${ep.method} ${ep.path} duration < 2000ms': (r) => r.timings.duration < 2000,
  });
  endpointDuration.add(res${i}.timings.duration, { endpoint: '${ep.method} ${ep.path}' });`;
  }).join("\n");

  return `import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend } from 'k6/metrics';

const endpointDuration = new Trend('endpoint_duration', true);

export const options = {
  stages: [
    { duration: '15s', target: 5  },  // ramp up
    { duration: '30s', target: 10 },  // sustained load
    { duration: '10s', target: 0  },  // ramp down
  ],
  thresholds: {
    http_req_duration: ['p(95)<2000'],
    http_req_failed:   ['rate<0.1'],
  },
};

export default function () {
${scenarios}
  sleep(0.5);
}
`;
}

// ─── Output ───────────────────────────────────────────────────────────────────

function setOutput(name, value) {
  const escaped = String(value)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
  console.log(`::set-output name=${name}::${escaped}`);
}

(function main() {
  console.log("🔍 Scanning for API endpoints...");

  const endpoints = walkAndExtract(WORKSPACE);

  // Deduplicate by method+path
  const seen = new Set();
  const unique = endpoints.filter((ep) => {
    const key = `${ep.method}:${ep.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  console.log(`✅ Found ${unique.length} unique endpoints`);

  const frameworkCounts = {};
  for (const ep of unique) {
    frameworkCounts[ep.framework] = (frameworkCounts[ep.framework] || 0) + 1;
  }
  for (const [fw, count] of Object.entries(frameworkCounts)) {
    console.log(`   ${fw}: ${count} endpoints`);
  }

  const k6Script = generateK6Script(unique, "__TARGET_URL__");

  // Write k6 script to disk for the next step to use
  fs.writeFileSync("/tmp/k6-tests.js", k6Script);
  console.log("✅ k6 test script written to /tmp/k6-tests.js");

  const payload = JSON.stringify({ endpoints: unique, total: unique.length, frameworks: frameworkCounts });

  setOutput("endpoints_payload", payload);
  console.log("✅ Endpoint scan complete.");
})();
