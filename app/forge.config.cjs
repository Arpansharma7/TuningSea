const fs = require('node:fs');
const path = require('node:path');

// runtime/ holds the embeddable CPython + the light locked deps (built by
// scripts/build_runtime.ps1) and is shipped beside the asar as a REQUIRED
// extraResource: a packaged build has no other guaranteed interpreter
// (main.cjs prefers the bundled python.exe when packaged). Packaging must
// fail loudly without it (see the hooks below) instead of silently shipping
// an installer whose backend cannot start on a clean machine. Run
// scripts/build_runtime.ps1 before `npm run make`.
const bundledPython = path.join(__dirname, 'runtime', 'python', 'python.exe');

function assertBundledRuntime() {
  if (!fs.existsSync(bundledPython)) {
    throw new Error(
      `Cannot package TuningSea Studio: bundled Python is missing at ${bundledPython}. ` +
        'Run scripts/build_runtime.ps1 first (from app/: ' +
        'powershell -ExecutionPolicy Bypass -File scripts\\build_runtime.ps1), then retry.'
    );
  }
}

const extraResource = ['ts_backend', 'pyproject.toml', 'uv.lock', 'runtime'];

module.exports = {
  // Fail loudly (rather than shipping a Python-less installer) when the
  // bundled runtime was not built. prePackage covers `package` and the
  // packaging phase of `make`; preMake is a second guard for
  // `make --skip-package`. `electron-forge start` (dev, .venv interpreter)
  // is deliberately not gated.
  hooks: {
    prePackage: async () => assertBundledRuntime(),
    preMake: async () => assertBundledRuntime()
  },
  packagerConfig: {
    asar: true,
    name: 'TuningSea Studio',
    executableName: 'TuningSea Studio',
    // The Python backend cannot run from inside app.asar, so ts_backend/ is
    // shipped beside it as an extraResource (resources/ts_backend) and main
    // spawns `python -m ts_backend` with cwd=resources when packaged.
    // The package bundles the embeddable CPython + light locked deps in
    // runtime/ (built by scripts/build_runtime.ps1; packaging fails loudly
    // without it - see hooks above) and ts_backend/ beside the asar. Heavy
    // pieces (torch, bitsandbytes, training deps) are downloaded on first
    // use into app data (runtime_setup.py); pyproject.toml + uv.lock ship
    // alongside as the reference lock for that stack. TS_PYTHON can still
    // override the interpreter (main.cjs).
    extraResource,
    // Never package pinned-dependency checkouts, venvs, scratch, tests, lockfile
    // duplicates, or sources not needed at runtime. (pyproject/uv.lock still
    // ship via extraResource above; ignoring them here only keeps them out of
    // the asar.)
    ignore: [
      /(^|[\\/])another([\\/]|$)/,
      /(^|[\\/])third_party([\\/]|$)/,
      /(^|[\\/])vendor([\\/]|$)/,
      /LlamaFactory/,
      /(^|[\\/])\.venv/,
      /(^|[\\/])\.pytest_cache([\\/]|$)/,
      /(^|[\\/])\.ruff_cache([\\/]|$)/,
      /(^|[\\/])\.mypy_cache([\\/]|$)/,
      /__pycache__/,
      /\.pyc$/,
      /\.egg-info/,
      /(^|[\\/])tests([\\/]|$)/,
      /(^|[\\/])docs([\\/]|$)/,
      /(^|[\\/])out([\\/]|$)/,
      /(^|[\\/])runtime([\\/]|$)/,
      /(^|[\\/])uv\.lock$/,
      /(^|[\\/])pyproject\.toml$/,
      /(^|[\\/])package-lock\.json$/,
      /node_modules[\\/].*[\\/]node_modules/
    ]
  },
  makers: [
    {
      name: '@electron-forge/maker-squirrel',
      config: {
        name: 'tuningsea_studio',
        setupExe: 'TuningSea-Studio-Setup.exe'
      }
    },
    {
      name: '@electron-forge/maker-zip',
      platforms: ['win32']
    }
  ]
};
