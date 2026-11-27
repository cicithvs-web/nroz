const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const {
  SANDBOX_IMAGE,
  FALLBACK_IMAGE,
  SANDBOX_SCHEMA_VERSION,
  SHARED_PACKAGES_DIR,
  ensureSharedDirs,
  getSafeContainerName,
  toSandboxCwd
} = require("../sandboxManager");
const { checkFileSyntax } = require("../tools/files");

const ROOT = path.join(__dirname, "..");

test("Golden Sandbox v2: skema versi, pemisahan tag fallback, dan struktur /opt/shared", () => {
  assert.equal(SANDBOX_SCHEMA_VERSION, "2");
  assert.notEqual(FALLBACK_IMAGE, SANDBOX_IMAGE, "Tag fallback wajib terpisah agar tidak mencemari image utama");
  assert.match(FALLBACK_IMAGE, /:fallback$/);

  ensureSharedDirs();
  for (const sub of [".locks", "bin", "pyuser", "npm", "cache/pip", "cache/npm", "cache/uv", "apt/deb-pool"]) {
    assert.ok(fs.existsSync(path.join(SHARED_PACKAGES_DIR, sub)), `Subfolder shared kurang: ${sub}`);
  }

  assert.equal(getSafeContainerName("12345_t99"), "nroz-sandbox-12345_t99");
  assert.equal(toSandboxCwd(""), "/workspace");
});

test("Dockerfile.sandbox, wrapper sandbox-scripts/*, & starter templates valid tanpa error sintaks", () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile.sandbox"), "utf-8");
  assert.match(dockerfile, /LABEL nroz\.image\.v="2"/);
  assert.match(dockerfile, /PYTHONUSERBASE="\/opt\/shared\/pyuser"/);
  assert.match(dockerfile, /NPM_CONFIG_PREFIX="\/opt\/shared\/npm"/);
  assert.match(dockerfile, /COPY sandbox-templates\/ \/opt\/templates\//);
  assert.match(dockerfile, /python-pptx pdfplumber fpdf2 weasyprint/);

  // Validasi sintaks bash pada seluruh wrapper /opt/shared & setup-vps.sh
  for (const scriptRel of [
    "sandbox-scripts/pip",
    "sandbox-scripts/npm",
    "sandbox-scripts/apt-get",
    "sandbox-scripts/sync-shared-apt",
    "scripts/setup-vps.sh"
  ]) {
    const scriptPath = path.join(ROOT, scriptRel);
    assert.ok(fs.existsSync(scriptPath), `Script tidak ditemukan: ${scriptRel}`);
    execFileSync("bash", ["-n", scriptPath], { stdio: "pipe" });
  }

  // Validasi sintaks seluruh starter templates di sandbox-templates/
  for (const tplRel of [
    "sandbox-templates/fastapi-starter/main.py",
    "sandbox-templates/node-ts-api/server.ts",
    "sandbox-templates/python-data-report/report.py"
  ]) {
    const full = path.join(ROOT, tplRel);
    const warn = checkFileSyntax(full, fs.readFileSync(full, "utf-8"));
    assert.equal(warn, "", `Template ${tplRel} memiliki error sintaks: ${warn}`);
  }
});
