// packs the plugin, installs the tarball with npm into an empty directory and imports it with
// node. this is how homebridge installs and loads a plugin, so it catches a package that is
// missing files or that fails to load on the running node version.
import { execFileSync, execSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string };
const name = pkg.name;

const work = mkdtempSync(join(tmpdir(), 'pack-smoke-'));
try {
  execFileSync('bun', ['pm', 'pack', '--destination', work], { cwd: root, stdio: 'inherit' });
  const tarball = readdirSync(work).find((file) => file.endsWith('.tgz'));
  if (tarball === undefined) {
    throw new Error('bun pm pack did not produce a tarball');
  }

  writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'pack-smoke', private: true }));
  // run by npm, as in prepublishOnly, the settings of that npm reach this one as npm_config_*
  // variables, as if they were given on its command line. the install is to be one of a user, so
  // they are left out.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toLowerCase().startsWith('npm_config_')));
  const install = ['install', '--no-audit', '--no-fund', '--loglevel=error'];
  const options = { cwd: work, stdio: 'inherit', env } as const;
  if (process.platform === 'win32') {
    // npm is npm.cmd on windows, which node starts only through a shell. the shell gets one line,
    // with the path of the tarball quoted in case it holds a space
    execSync(['npm', ...install, JSON.stringify(join(work, tarball))].join(' '), options);
  } else {
    execFileSync('npm', [...install, join(work, tarball)], options);
  }

  // the plugin has to export the function homebridge calls to register it
  const check = `
    const plugin = await import(${JSON.stringify(name)});
    const initializer = typeof plugin.default === 'function' ? plugin.default : plugin.default?.default;
    if (typeof initializer !== 'function') {
      console.error('the plugin does not export an initializer function');
      process.exit(1);
    }
    process.exit(0);
  `;
  execFileSync('node', ['--input-type=module', '-e', check], { cwd: work, stdio: 'inherit' });
  console.log(`pack-smoke: ${name} installs and loads on node ${process.version}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
