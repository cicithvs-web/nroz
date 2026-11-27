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
  BROWSER_PROFILES_BASE,
  HOMES_BASE,
  ensureSharedDirs,
  getSafeContainerName,
  getSessionBrowserProfileDir,
  getSessionHomeDir,
  toSandboxCwd
} = require("../sandboxManager");
const {
  getActiveDesktopSession,
  setActiveDesktopSession
} = require("../desktopManager");
const { checkFileSyntax } = require("../tools/files");

const ROOT = path.join(__dirname, "..");

test("Unified Golden Sandbox v3: skema versi, profil browser & home per sesi, dan struktur /opt/shared", () => {
  assert.equal(SANDBOX_SCHEMA_VERSION, "3");
  assert.notEqual(FALLBACK_IMAGE, SANDBOX_IMAGE, "Tag fallback wajib terpisah agar tidak mencemari image utama");
  assert.match(FALLBACK_IMAGE, /:fallback$/);

  ensureSharedDirs();
  for (const sub of [".locks", "bin", "pyuser", "npm", "cache/pip", "cache/npm", "cache/uv", "apt/deb-pool"]) {
    assert.ok(fs.existsSync(path.join(SHARED_PACKAGES_DIR, sub)), `Subfolder shared kurang: ${sub}`);
  }
  assert.ok(fs.existsSync(BROWSER_PROFILES_BASE));
  assert.ok(fs.existsSync(HOMES_BASE));

  const sid = `test_sb_v3_${process.pid}`;
  try {
    const prof = getSessionBrowserProfileDir(sid);
    const home = getSessionHomeDir(sid);
    assert.ok(fs.existsSync(path.join(prof, "Default")));
    assert.ok(fs.existsSync(home));

    const sw1 = setActiveDesktopSession(sid);
    assert.equal(getActiveDesktopSession(), sid);
    assert.equal(sw1.current, sid);
    const sw2 = setActiveDesktopSession(sid);
    assert.equal(sw2.changed, false);
  } finally {
    fs.rmSync(path.join(BROWSER_PROFILES_BASE, sid), { recursive: true, force: true });
    fs.rmSync(path.join(HOMES_BASE, sid), { recursive: true, force: true });
  }

  assert.equal(getSafeContainerName("12345_t99"), "nroz-sandbox-12345_t99");
  assert.equal(toSandboxCwd(""), "/workspace");
});

test("Dockerfile.sandbox v3, wrapper sandbox-scripts/* (termasuk browser-cli & xdg-open), & starter templates valid", () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile.sandbox"), "utf-8");
  assert.match(dockerfile, /LABEL nroz\.image\.v="3"/);
  assert.match(dockerfile, /PYTHONUSERBASE="\/opt\/shared\/pyuser"/);
  assert.match(dockerfile, /NPM_CONFIG_PREFIX="\/opt\/shared\/npm"/);
  assert.match(dockerfile, /BROWSER="\/usr\/local\/bin\/xdg-open"/);
  assert.match(dockerfile, /COPY sandbox-scripts\/browser-cli \/usr\/local\/bin\/browser-cli/);
  assert.match(dockerfile, /COPY sandbox-scripts\/start-sandbox-desktop \/usr\/local\/bin\/start-sandbox-desktop/);
  assert.match(dockerfile, /COPY sandbox-templates\/ \/opt\/templates\//);

  // Validasi sintaks bash pada seluruh script sandbox & setup-vps.sh
  for (const scriptRel of [
    "sandbox-scripts/pip",
    "sandbox-scripts/npm",
    "sandbox-scripts/apt-get",
    "sandbox-scripts/sync-shared-apt",
    "sandbox-scripts/nroz-chromium",
    "sandbox-scripts/start-sandbox-desktop",
    "sandbox-scripts/xdg-open",
    "scripts/setup-vps.sh"
  ]) {
    const scriptPath = path.join(ROOT, scriptRel);
    assert.ok(fs.existsSync(scriptPath), `Script tidak ditemukan: ${scriptRel}`);
    execFileSync("bash", ["-n", scriptPath], { stdio: "pipe" });
  }

  // Validasi sintaks & output --help pada browser-cli (Node.js 22)
  const browserCliPath = path.join(ROOT, "sandbox-scripts/browser-cli");
  execFileSync("node", ["--check", browserCliPath], { stdio: "pipe" });
  const helpOut = execFileSync("node", [browserCliPath, "--help"], { encoding: "utf-8" });
  assert.match(helpOut, /browser-cli auth/);
  assert.match(helpOut, /browser-cli cookies/);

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
