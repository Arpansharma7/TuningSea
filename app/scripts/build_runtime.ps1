# Build app\runtime: the embeddable CPython 3.13.15 plus the light locked deps.
#
# The installer ships this folder as an extraResource; heavy pieces (torch,
# bitsandbytes) are downloaded on first use into app data (runtime_setup.py).
# Top-level pins match uv.lock; transitive versions are resolved by uv.
#
# Usage: cd app; powershell -ExecutionPolicy Bypass -File scripts\build_runtime.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $root 'runtime'
$pythonDir = Join-Path $runtime 'python'
$pythonExe = Join-Path $pythonDir 'python.exe'

if (-not (Test-Path $pythonExe)) {
    $zip = Join-Path $env:TEMP 'python-3.13.15-embed-amd64.zip'
    curl.exe -sL --max-time 600 -o $zip 'https://www.python.org/ftp/python/3.13.15/python-3.13.15-embed-amd64.zip'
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
    Write-Warning "llamafactory not found in .venv - run uv sync first"
}

uv pip install --python (Join-Path $root '.venv\Scripts\python.exe') `
    --target (Join-Path $runtime 'site-packages') `
    fastapi==0.165.0 uvicorn==0.55.0 psutil==7.2.2 openpyxl==3.1.5 et-xmlfile==2.0.0

# Bytecode caches are not shipped.
Get-ChildItem -Path $runtime -Recurse -Directory -Filter '__pycache__' -ErrorAction SilentlyContinue |
    Remove-Item -Recurse -Force
Write-Host "runtime ready: $pythonExe"
$(& $pythonExe -I -X utf8 -c "import fastapi, uvicorn, psutil; print('fastapi', fastapi.__version__, 'uvicorn', uvicorn.__version__, 'psutil', psutil.__version__)")
