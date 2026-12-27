const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// runtime/ holds the embeddable CPython + the light locked deps (built by
// scripts/build_runtime.ps1) and is shipped beside the asar as a REQUIRED
// extraResource: a packaged build has no other guaranteed interpreter
// (main.cjs prefers the bundled python.exe when packaged). Packaging must
// fail loudly without it (see the hooks below) instead of silently shipping
// an installer whose backend cannot start on a clean machine. Run
// scripts/build_runtime.ps1 before `npm run make`.
const bundledPython = path.join(__dirname, 'runtime', 'python', 'python.exe');
const runtimeRootDefault = path.join(__dirname, 'runtime');
const EXPECTED_PYTHON_VERSION = '3.13.15';

function assertBundledRuntime(runtimeRoot = runtimeRootDefault) {
  const pythonExe = path.join(runtimeRoot, 'python', 'python.exe');
  const sitePackages = path.join(runtimeRoot, 'site-packages');
  const required = [
    pythonExe,
    path.join(runtimeRoot, 'python', 'python313._pth'),
    path.join(runtimeRoot, 'llamafactory'),
    path.join(sitePackages, 'fastapi'),
    path.join(sitePackages, 'uvicorn'),
    path.join(sitePackages, 'psutil'),
    path.join(sitePackages, 'openpyxl'),
  ];
  const missing = required.filter((candidate) => !fs.existsSync(candidate));
  if (missing.length) {
    throw new Error(
      `Cannot package TuningSea Studio: bundled runtime is incomplete; missing: ${missing.join(', ')}. ` +
        'Run scripts/build_runtime.ps1 first (from app/: ' +
        'powershell -ExecutionPolicy Bypass -File scripts\\build_runtime.ps1), then retry.'
    );
  }
  let version;
  try {
    version = execFileSync(
      pythonExe,
      ['-I', '-X', 'utf8', '-c', 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")'],
      { encoding: 'utf8' },
    ).trim();
  } catch (err) {
    throw new Error(`Cannot package TuningSea Studio: bundled Python at ${pythonExe} could not run (${err.message}). Rebuild it with scripts/build_runtime.ps1.`);
  }
  if (version !== EXPECTED_PYTHON_VERSION) {
    throw new Error(`Cannot package TuningSea Studio: bundled Python is ${version}, expected ${EXPECTED_PYTHON_VERSION}. Rebuild it with scripts/build_runtime.ps1.`);
  }
}

const extraResource = ['ts_backend', 'runtime', 'NOTICE.txt', 'licenses'];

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
    icon: path.join(__dirname, 'ui', 'assets', 'images', 'app-icon'),
    // The Python backend cannot run from inside app.asar, so ts_backend/ is
    // shipped beside it as an extraResource (resources/ts_backend) and main
    // spawns `python -m ts_backend` with cwd=resources when packaged.
    // The package bundles the embeddable CPython + light locked deps in
    // runtime/ (built by scripts/build_runtime.ps1; packaging fails loudly
    // without it - see hooks above) and ts_backend/ beside the asar. Heavy
    // pieces (torch, bitsandbytes, training deps) are downloaded on first
    // use into app data (runtime_setup.py). pyproject.toml + uv.lock are
    // build-time references only and ship nowhere (nothing packaged reads
    // them). TS_PYTHON can still override the interpreter (main.cjs).
    extraResource,
    // Never package pinned-dependency checkouts, venvs, scratch, tests, lockfile
    // duplicates, or sources not needed at runtime. (pyproject.toml/uv.lock
    // are ignored here and absent from extraResource: build-time only.)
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
        setupExe: 'TuningSea-Studio-Setup.exe',
        setupIcon: path.join(__dirname, 'ui', 'assets', 'images', 'app-icon.ico'),
        iconUrl: 'file:///' + path.join(__dirname, 'ui', 'assets', 'images', 'app-icon.ico').replace(/\\/g, '/')
      }
    },
    {
      name: '@electron-forge/maker-zip',
      platforms: ['win32']
    }
  ]
};

module.exports.assertBundledRuntime = assertBundledRuntime;
module.exports.bundledPython = bundledPython;
