import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensions = new Set(['.ts', '.css', '.json', '.html', '.js', '.sql', '.txt']);
const excluded = new Set(['inte', 'private', 'branding', 'migrations', 'node_modules', 'dist', 'coverage']);

async function copyRegular(source, destination) {
  const info = await lstat(source);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Not a regular file: ${source}`);
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(source, destination);
}

async function copyProduction(source, destination) {
  const info = await lstat(source);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Not a regular directory: ${source}`);
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`Symlink rejected: ${entry.name}`);
    if (entry.name.startsWith('.') || excluded.has(entry.name) || /\.(orig|rej|bak|log)$/.test(entry.name)) continue;
    const from = path.join(source, entry.name), to = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyProduction(from, to);
    else if (entry.isFile() && extensions.has(path.extname(entry.name))) await copyRegular(from, to);
    else throw new Error(`Unapproved production entry: ${from}`);
  }
}

async function prepare(scope, destination) {
  const source = path.join(root, scope);
  const files = ['Dockerfile', 'package.json', 'package-lock.json', 'tsconfig.json'];
  if (scope === 'app') files.push('public/index.html', 'public/app.js');
  else files.push('public-basics.test.mjs');
  for (const file of files) await copyRegular(path.join(source, file), path.join(destination, file));
  await copyProduction(path.join(source, 'prod/src'), path.join(destination, 'prod/src'));
}

const measurements = [];

async function build(context, target, label) {
  console.log(`Checking ${label}: isolated context, no additional contexts, no cache`);
  const iidfile = path.join(context, `${target}.iid`);
  const result = spawnSync('docker', ['build', '--no-cache', '--progress=plain', '--iidfile', iidfile, '--target', target, context], {
    stdio: 'inherit', env: { ...process.env, DOCKER_BUILDKIT: '1' }
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed: exit=${result.status}, signal=${result.signal}`);
  const imageId = (await readFile(iidfile, 'utf8')).trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error('Invalid built image ID');
  const inspection = spawnSync('docker', ['image', 'inspect', '--format', '{{.Size}}', imageId], {
    encoding: 'utf8', timeout: 30000
  });
  if (inspection.error) throw inspection.error;
  if (inspection.status !== 0) throw new Error(`Image size inspection failed for ${label}`);
  const rawSize = inspection.stdout.trim();
  const bytes = Number(rawSize);
  if (!/^\d+$/.test(rawSize) || !Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error(`Invalid image size for ${label}`);
  }
  const measurement = { label, imageId, bytes, MB: Number((bytes / 1000000).toFixed(2)), MiB: Number((bytes / 1048576).toFixed(2)) };
  measurements.push(measurement);
  if (target === 'runtime') {
    const history = spawnSync('docker', ['image', 'history', '--no-trunc', '--human=false', '--format', '{"instruction":{{json .CreatedBy}},"size":{{json .Size}}}', imageId], { encoding: 'utf8', timeout: 30000 });
    if (history.error || history.status !== 0) throw new Error(`Image history inspection failed for ${label}`);
    measurement.history = history.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const dockerfile = await readFile(path.join(context, 'Dockerfile'), 'utf8');
    const baseReference = /^FROM\s+(\S+)\s+AS\s+runtime\s*$/im.exec(dockerfile)?.[1];
    if (!baseReference) throw new Error(`Runtime base reference not found for ${label}`);
    const base = spawnSync('docker', ['image', 'inspect', '--format', '{"imageId":{{json .Id}},"bytes":{{.Size}},"layers":{{json .RootFS.Layers}}}', baseReference], {
      encoding: 'utf8', timeout: 30000
    });
    if (base.error || base.status !== 0) {
      measurement.base = { reference: baseReference, status: 'unavailable_locally', note: 'No image was pulled; runtime history remains available.' };
    } else {
      const baseData = JSON.parse(base.stdout);
      const runtime = spawnSync('docker', ['image', 'inspect', '--format', '{{json .RootFS.Layers}}', imageId], { encoding: 'utf8', timeout: 30000 });
      if (runtime.error || runtime.status !== 0) throw new Error(`Runtime layer inspection failed for ${label}`);
      const runtimeLayers = JSON.parse(runtime.stdout);
      const baseLayers = baseData.layers;
      const matches = Array.isArray(baseLayers) && baseLayers.length > 0 && Array.isArray(runtimeLayers) && baseLayers.every((layer, index) => runtimeLayers[index] === layer);
      measurement.base = matches ? { reference: baseReference, status: 'verified_layer_prefix', imageId: baseData.imageId, bytes: baseData.bytes, addedLayerBytes: bytes - baseData.bytes } : { reference: baseReference, status: 'layer_prefix_mismatch', note: 'Local base tag does not match runtime layers; its size is not used.' };
    }
  }
}

const temporary = await mkdtemp(path.join(tmpdir(), 'guest-portal-public-check-'));
try {
  const app = path.join(temporary, 'app'), admin = path.join(temporary, 'admin');
  await prepare('app', app);
  await prepare('admin', admin);
  await build(app, 'runtime', 'App runtime');
  await build(admin, 'public-test', 'Admin public tests');
  await build(admin, 'runtime', 'Admin runtime');
  console.log('IMAGE_SIZE_REPORT ' + JSON.stringify({ metric: 'Docker image inspect Size; local uncompressed image size, not registry download size', images: measurements }));
  console.log('PASS: all three isolated builds completed. No containers were started.');
  console.log('This does not verify a fresh installation, secret-free source, registry download size or licensing.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
