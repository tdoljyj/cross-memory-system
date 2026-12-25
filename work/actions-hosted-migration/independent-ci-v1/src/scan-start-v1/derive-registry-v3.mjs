// Derives registry-v3.json from the frozen registry.json (B7 rename): the same pins (workflow blobs,
// closures, sha256 values, scan-start script), only the names change to Whimwren — the registry contract
// /3, the relay audience and annotation title, the scan-start gate contract and its endpoint host.
// registry.json itself never changes (it stays the history /2 document). Native scan-start binds every
// permission to the sha256 of registry-v3.json's exact bytes (entry-runtime.mjs).
//   node derive-registry-v3.mjs            write registry-v3.json next to this file
//   node derive-registry-v3.mjs --check    exit 1 when registry-v3.json is not exactly the derived bytes
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateRegistry, REGISTRY_CONTRACT_V2, REGISTRY_CONTRACT_V3, REGISTRY_V3_GENERATED_BY,
  RELAY_AUDIENCE_V3, SCAN_START_WORKFLOW_GATE } from './registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SOURCE_FILE = path.join(HERE, 'registry.json');
export const TARGET_FILE = path.join(HERE, 'registry-v3.json');

// Pure: the v3 document's bytes from the v2 document's bytes. Key order and formatting follow the source.
export function deriveRegistryV3(sourceText) {
  const source = JSON.parse(sourceText);
  validateRegistry(source);
  if (source.contract !== REGISTRY_CONTRACT_V2) throw Object.assign(new Error('REGISTRY_V3_SOURCE_NOT_V2'), { code: 'REGISTRY_V3_SOURCE_NOT_V2' });
  const next = structuredClone(source);
  next.contract = REGISTRY_CONTRACT_V3;
  next.audience = RELAY_AUDIENCE_V3;
  next.annotationTitle = RELAY_AUDIENCE_V3;
  next.generatedBy = REGISTRY_V3_GENERATED_BY;
  next.scanStart = { ...source.scanStart, contract: SCAN_START_WORKFLOW_GATE.contract, endpoint: SCAN_START_WORKFLOW_GATE.endpoint };
  validateRegistry(next);
  return JSON.stringify(next, null, 2) + '\n';
}

export function main(argv = process.argv.slice(2), out = process.stdout) {
  const check = argv.length === 1 && argv[0] === '--check';
  if (argv.length > 0 && !check) { out.write('usage: derive-registry-v3.mjs [--check]\n'); return 2; }
  const derived = deriveRegistryV3(fs.readFileSync(SOURCE_FILE, 'utf8'));
  if (check) {
    const current = fs.existsSync(TARGET_FILE) ? fs.readFileSync(TARGET_FILE, 'utf8') : null;
    if (current === derived) return 0;
    out.write('registry-v3.json is not the derived document; run derive-registry-v3.mjs\n');
    return 1;
  }
  fs.writeFileSync(TARGET_FILE, derived);
  return 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main();
