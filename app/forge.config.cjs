const fs = require('node:fs');
const path = require('node:path');

// runtime/ holds the embeddable CPython + the light locked deps (built by
// scripts/build_runtime.ps1). Ship it beside the asar when present, so a
// fresh checkout can still package without it.
const extraResource = ['ts_backend', 'pyproject.toml', 'uv.lock'];
if (fs.existsSync(path.join(__dirname, 'runtime', 'python', 'python.exe'))) {
  extraResource.push('runtime');
}

module.exports = {
  packagerConfig: {
    asar: true,
    name: 'TuningSea Studio',
    executableName: 'TuningSea Studio',
    // The Python backend cannot run from inside app.asar, so ts_backend/ is
    // shipped beside it as an extraResource (resources/ts_backend) and main
    // spawns `python -m ts_backend` with cwd=resources when packaged.
    // LIMITATION (DESIGN slice 8 packaging spike, not yet done): the package
    // does not bundle a Python interpreter or its dependencies. A packaged
    // build on a clean machine needs TS_PYTHON/a system Python with the
    // locked deps installed (pyproject.toml + uv.lock ship alongside for
    // `uv sync`), or the planned first-run download of the pinned stack.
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
