module.exports = {
  packagerConfig: {
    asar: true,
    name: 'TuningSea Studio',
    executableName: 'TuningSea Studio',
    // Never package pinned-dependency checkouts, venvs, scratch, tests, or sources not needed at runtime.
    ignore: [
      /(^|[\\/])another([\\/]|$)/,
      /(^|[\\/])third_party([\\/]|$)/,
      /(^|[\\/])vendor([\\/]|$)/,
      /LlamaFactory/,
      /(^|[\\/])\.venv/,
      /__pycache__/,
      /\.pyc$/,
      /\.egg-info/,
      /(^|[\\/])tests([\\/]|$)/,
      /(^|[\\/])docs([\\/]|$)/,
      /(^|[\\/])out([\\/]|$)/,
      /(^|[\\/])ui\.(tmp|old)([\\/]|$)/,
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
