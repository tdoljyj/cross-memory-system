"""The upgrader configuration of a fresh install for the record's node (whimwren.independent-ci.resident-upgrader-config/1,
DESIGN section 34.8, build-package --upgrader-config), from the claim-free record of this package. Public values only: the Whimwren project
URL and its publishable key are the ones every page of the service carries (apps/whimwren-cloud/app/supabase-public-config.ts); the Grant
page origin is the service origin; tokenFile is the installer's fixed target (install-resident.ps1 $UpgradeTokenTarget), never a token.
The project URL and publishable key are read from the record's installation.json (the base package's values), not written here.
The written file is validated by the tree's own validateUpgraderConfig before it is used. Create-only.
  python -I upgrader-config.py <record-dir> <out-file> <tree>"""
import json, os, re, subprocess, sys

REC, OUT, TREE = sys.argv[1:4]
inst = json.load(open(os.path.join(REC, 'installation.json'), encoding='utf-8'))
manifest = json.load(open(os.path.join(REC, 'record-manifest.json'), encoding='utf-8'))
node = json.load(open(os.path.join(REC, 'acceptance.json'), encoding='utf-8'))['node']
installer = open(os.path.join(TREE, 'work', 'independent-ci-resident-v1', 'windows', 'install-resident.ps1'), encoding='utf-8').read()
# B7-4b: install-resident.ps1 writes the Whimwren spelling and derives the installed one from the brand of the root it runs
# in ($Root = NodeName 'C:\ProgramData\WhimwrenIndependentCI\resident' $Brand); the old literal form is read as before.
def installed_name(name):
    m = re.search(r"(?m)^\$" + name + r" = (?:NodeName )?'([^']+)'", installer)
    return m and m.group(1).replace('Whimwren', 'Clued').replace('whimwren', 'clued').replace('WHIMWREN', 'CLUED')
target = installed_name('UpgradeTokenTarget')
root = installed_name('Root')
assert target and root, ('INSTALLER_ROOTS_NOT_READABLE', target, root)
cfg = {'contract': 'whimwren.independent-ci.resident-upgrader-config/1', 'node': node['nodeName'], 'nodeProfileSha256': manifest['nodeProfileSha256'],
       'ownerSid': node['ownerSid'], 'root': root, 'supabaseUrl': inst['supabaseUrl'],
       'publishableKey': inst['publishableKey'], 'confirmOrigin': 'https://whimwren.com', 'tokenFile': target,
       'timeouts': {'drainMaxMinutes': 120, 'drainRetryMinutes': 60, 'deferMaxHours': 24, 'pauseConfirmMs': 600000, 'verifyMaxMs': 2700000, 'grantPollMs': [30000, 120000]},
       'keepUpgradeOrdinals': 3}
# B7-delta1 (task 489152fa): the installed root is one of the two CI roots (new, or old); a third root is refused.
UPGRADER_ROOTS = ('C:\\ProgramData\\CluedIndependentCI\\resident', 'C:\\ProgramData\\WhimwrenIndependentCI\\resident')
assert re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?', cfg['node']) and cfg['root'] in UPGRADER_ROOTS, cfg
open(OUT, 'x', encoding='utf-8', newline='\n').write(json.dumps(cfg, indent=2) + '\n')
mod = 'file:///' + os.path.join(TREE, 'work', 'independent-ci-resident-v1', 'upgrader', 'src', 'config.mjs').replace('\\', '/')
check = ("import { validateUpgraderConfig } from " + json.dumps(mod) + "; import fs from 'node:fs';"
         " validateUpgraderConfig(JSON.parse(fs.readFileSync(process.argv[1], 'utf8'))); console.log('UPGRADER_CONFIG_VALID');")
p = subprocess.run(['node', '--input-type=module', '-e', check, OUT], capture_output=True, text=True)
assert p.returncode == 0 and 'UPGRADER_CONFIG_VALID' in p.stdout, ('UPGRADER_CONFIG_REFUSED_BY_THE_TREE', p.stdout, p.stderr[-600:])
print(json.dumps({'upgraderConfig': OUT, 'valid': True, 'nodeProfileSha256': cfg['nodeProfileSha256']}))
