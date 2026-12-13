# Build app\runtime: the embeddable CPython 3.13.15 plus the light locked deps.
#
# The installer ships this folder as an extraResource; heavy pieces (torch,
# bitsandbytes) are downloaded on first use into app data (runtime_setup.py).
# Light deps (direct AND transitive) are exported from uv.lock at build time
# with the heavy stack pruned, so the shipped light stack cannot drift from
# the lock. Run `uv sync --locked` first so .venv has the pinned LlamaFactory.
# transformers is pruned too (a direct pin since the 5.15.1 fix, but it still
# ships via the first-run downloaded runtime, never as a bundled light dep).
#
# Usage: cd app; powershell -ExecutionPolicy Bypass -File scripts\build_runtime.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $root 'runtime'
$pythonDir = Join-Path $runtime 'python'
$pythonExe = Join-Path $pythonDir 'python.exe'
$embedZipSha256 = 'D1F04D990AEE1253D8569E8E5104E30FA9F5FA830899F14843448872D936A2CF'

$zip = Join-Path $env:TEMP 'python-3.13.15-embed-amd64.zip'
$needPython = -not (Test-Path $pythonExe)
if ($needPython -or -not (Test-Path $zip)) {
    curl.exe -fsL --max-time 600 -o $zip 'https://www.python.org/ftp/python/3.13.15/python-3.13.15-embed-amd64.zip'
    if ($LASTEXITCODE -ne 0) { throw "failed to download the embeddable CPython zip (curl exit $LASTEXITCODE)" }
}
$actualZipSha256 = (Get-FileHash $zip -Algorithm SHA256).Hash
if ($actualZipSha256 -ne $embedZipSha256) {
    throw "embeddable CPython zip sha256 mismatch: expected $embedZipSha256, got $actualZipSha256"
}
if ($needPython) {
    New-Item -ItemType Directory -Force -Path $pythonDir | Out-Null
    Expand-Archive -Path $zip -DestinationPath $pythonDir -Force
}

# Search paths are relative to python.exe: bundled deps, the runtime dir
# itself (the bundled llamafactory package), then the app root (so
# `import ts_backend` works next to the asar). import site enables .pth files.
@('python313.zip', '.', '..', '..\site-packages', '..\..', 'import site') |
    Set-Content -Encoding ascii (Join-Path $pythonDir 'python313._pth')

# LlamaFactory is pure Python (~2 MB) at a pinned git commit: bundle the
# package itself; its heavier dependencies arrive with the first-run runtime.
$lfSource = Join-Path $root '.venv\Lib\site-packages\llamafactory'
if (Test-Path $lfSource) {
    Copy-Item -Recurse -Force $lfSource (Join-Path $runtime 'llamafactory')
} else {
    throw "llamafactory not found in .venv at $lfSource - run 'uv sync --locked' first"
}

# Export the light closure (direct + transitive) from uv.lock with the heavy
# stack pruned, then install exactly those pins into runtime/site-packages.
$constraints = Join-Path $env:TEMP 'tuningsea-light-constraints.txt'
Push-Location $root
try {
    uv export --locked --no-dev --no-hashes --no-emit-project `
        --prune llamafactory --prune torch --prune torchvision --prune torchaudio --prune bitsandbytes --prune transformers `
        --output-file $constraints
    if ($LASTEXITCODE -ne 0) { throw "uv export of the light deps failed (exit $LASTEXITCODE)" }
    Write-Host "light deps exported from uv.lock (heavy stack pruned)"
    uv pip install --python (Join-Path $root '.venv\Scripts\python.exe') `
        --target (Join-Path $runtime 'site-packages') `
        -r $constraints
    if ($LASTEXITCODE -ne 0) { throw "installing the light deps failed (exit $LASTEXITCODE)" }
} finally {
    Pop-Location
}

# Bytecode caches are not shipped.
Get-ChildItem -Path $runtime -Recurse -Directory -Filter '__pycache__' -ErrorAction SilentlyContinue |
    Remove-Item -Recurse -Force
Write-Host "runtime ready: $pythonExe"
$smoke = & $pythonExe -I -X utf8 -c "import fastapi, openpyxl, psutil, uvicorn; print('fastapi', fastapi.__version__, 'uvicorn', uvicorn.__version__, 'psutil', psutil.__version__, 'openpyxl', openpyxl.__version__)"
if ($LASTEXITCODE -ne 0) { throw 'bundled runtime smoke import failed' }
$smoke
