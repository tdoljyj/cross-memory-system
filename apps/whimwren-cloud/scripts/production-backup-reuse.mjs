// Task e21f1d74 (Owner Decision 8c817a8c): a release that changes or deletes no existing data reuses a verified full backup
// taken within the last 24 hours instead of downloading the database again. Anything this script cannot prove makes the
// release take a fresh backup.
import {execFileSync,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFileSync,createReadStream,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';

export const HISTORY_CONTRACT='whimwren.production-backup-history.v1';
export const REUSE_CONTRACT='whimwren.production-backup-reuse.v1';
export const MAX_AGE_MS=24*60*60*1000;
const ARTIFACT_PREFIX='whimwren-cloud-production-release-';
const BACKUP_WORKFLOWS=['.github/workflows/whimwren-cloud-production-release.yml','.github/workflows/whimwren-migrate-on-main.yml'];
const DUMP='whimwren-production-pre-migration.dump.enc';
const MANIFEST='production-backup-manifest.json';
const HISTORY='production-backup-history.json';
const RECORD='production-backup-reuse.json';
const VERSION=/^[0-9]{14}$/;
const MIGRATION=/^[0-9]{14}_[a-z0-9_]+\.sql$/;

// Statements with comments removed, every string replaced by 'S', quoted identifiers by "Q" and dollar-quoted text by $B;
// the dollar bodies are kept beside the statement that holds them. The result is marked declared when a top-level comment
// line is exactly the declaration below. Returns null when the text does not close.
export function statements(sql) {
  const out=[];let text='',bodies=[],i=0;
  const flush=()=>{const t=text.replace(/\s+/g,' ').trim().toLowerCase().replace(/ ?\. ?/g,'.').replace(/u&"q"/g,'"q"');if(t)out.push({text:t,bodies});text='';bodies=[];};
  while(i<sql.length) {
    const c=sql[i],two=sql.slice(i,i+2);
    if(two==='--') {
      let end=i;
      while(end<sql.length&&sql[end]!=='\n'&&sql[end]!=='\r')end++;
      if(DECLARATION.test(sql.slice(i,end))&&/(^|[\r\n])[ \t]*$/.test(sql.slice(0,i)))out.declared=true;
      i=end;text+=' ';continue;
    }
    if(two==='/*') {
      let depth=1;i+=2;
      while(i<sql.length&&depth) {
        if(sql.startsWith('/*',i)) {depth++;i+=2;} else if(sql.startsWith('*/',i)) {depth--;i+=2;} else i++;
      }
      if(depth)return null;
      text+=' ';continue;
    }
    if(c==="'"||c==='"') {
      const escapes=c==="'"&&/(^|[^a-z0-9_$])e$/i.test(text);
      let j=i+1,closed=false;
      while(j<sql.length) {
        if(escapes&&sql[j]==='\\') {j+=2;continue;}
        if(sql[j]===c) {if(sql[j+1]===c) {j+=2;continue;}closed=true;break;}
        j++;
      }
      if(!closed)return null;
      // A later piece of an E string keeps its backslash escapes, which this scan would read as a plain string.
      if(escapes&&sql.slice(j+1).replace(/^(?:\s|--[^\n\r]*|\/\*[\s\S]*?\*\/)*/,'').startsWith("'"))return null;
      text+=c==="'"?"'S'":'"Q"';i=j+1;continue;
    }
    if(c==='$'&&!/[a-z0-9_$]$/i.test(text)) {
      const tag=/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0];
      if(tag) {
        const end=sql.indexOf(tag,i+tag.length);
        if(end<0)return null;
        bodies.push(sql.slice(i+tag.length,end));text+=' $b ';i=end+tag.length;continue;
      }
    }
    if(c===';') {flush();i++;continue;}
    // Postgres accepts non-ASCII letters in dollar tags and names; outside comments and quotes this scan does not guess.
    if(c.charCodeAt(0)>127)return null;
    text+=c;i++;
  }
  flush();
  return out;
}

function topLevelParts(text) {
  const parts=[];let depth=0,from=0;
  for(let i=0;i<text.length;i++) {
    if(text[i]==='(')depth++;else if(text[i]===')')depth--;
    else if(text[i]===','&&!depth) {parts.push(text.slice(from,i).trim());from=i+1;}
  }
  parts.push(text.slice(from).trim());
  return parts;
}
const NAME='(?:(?:[a-z_][a-z0-9_$]*|"q")\\.)?(?:[a-z_][a-z0-9_$]*|"q")';
const ALTER_TABLE=new RegExp(`^alter table (?:if exists )?(?:only )?${NAME} (.+)$`);
const TABLE_ACTIONS=[/^add (column|constraint) /,/^add (check|unique|primary key|foreign key)\b/,/^drop constraint (?!.*\bcascade\b)/,
  /^(enable|force|no force|disable) row level security$/,/^(enable|disable) (always |replica )?trigger /,/^owner to /,
  /^alter (column )?(?:[a-z_][a-z0-9_$]*|"q") (set default |drop default$|set not null$|drop not null$)/,/^validate constraint /];
// Adding a column or constraint evaluates its default or check on every existing row, so a function there may write.
const SAFE_CALLS=new Set(('check in any all array and or not as identity unique key exclude varchar char numeric decimal '+
  'references timestamp timestamptz now clock_timestamp statement_timestamp transaction_timestamp gen_random_uuid coalesce nullif '+
  'char_length length octet_length lower upper btrim trim cardinality array_length jsonb_typeof json_typeof').split(' '));
function addsOnly(action) {
  const rest=action.replace(/\breferences [^ (]+ ?\(/g,'references (');
  return [...rest.matchAll(/([a-z_"][a-z0-9_$."]*) ?\(/g)].every(([,name])=>SAFE_CALLS.has(name.replace(/^pg_catalog\./,'')));
}
const ALLOWED=[
  /^create (unlogged )?table (?!.*(\)|"q"|[a-z0-9_]) as\b)/,
  /^create (unique )?index /,/^create (or replace )?(function|procedure|view|(constraint )?trigger) /,
  /^create (type|schema|sequence|policy) /,/^drop (trigger|function|view|policy|index) (?!.*\bcascade\b)/,
  /^alter (function|policy) /,/^alter type .+ add value /,/^alter default privileges /,
  /^(grant|revoke) /,/^comment on /,/^(set|reset|notify) /,/^(begin|commit)$/,/^lock table /,
];
function additive({text}) {
  const table=ALTER_TABLE.exec(text);
  if(table)return topLevelParts(table[1]).every(action=>
    TABLE_ACTIONS.some(pattern=>pattern.test(action))&&(!/^add\b/.test(action)||addsOnly(action)));
  return ALLOWED.some(pattern=>pattern.test(text));
}
// A migration the scan cannot prove (most patch a function through a DO block) may declare, on its own comment line, that
// it changes no existing data; the independent review of its pull request checks that. These stay refused anyway, wherever
// they stand in a statement, a DO block or any dollar text inside one. SQL assembled from quoted strings is left to review.
export const DECLARATION=/^-- backup-reuse: keeps-existing-data[ \t]*$/;
const NEVER=[
  /\bdelete from\b/,/\btruncate\b(?! on\b| or\b| ?,)/,/\bmerge into\b/,/\bdo update set\b/,
  new RegExp(`\\bupdate (?:only )?${NAME}(?: \\*)?(?: (?:as )?(?!set\\b)[a-z_"][a-z0-9_$"]*)? set\\b`),
  /\bdrop (table|column|schema|type|sequence|owned|database|materialized view|attribute|extension)\b/,/\bdetach partition\b/,/\bdrop\b.*\bcascade\b/,
  /\balter table\b.*\b(drop (?!constraint|default|not null)|rename|type)\b/,/\balter sequence\b.*\brestart\b/,/\bsetval ?\(/,
];
function destroysWithin({text,bodies}) {
  if(NEVER.some(pattern=>pattern.test(text)))return true;
  return bodies.some(body=>{
    const parts=statements(body);
    return !parts||parts.some(destroysWithin);
  });
}
function plainlyDestructive({text,bodies}) {
  // Only what runs while the migration applies: the statement itself and a DO block. A function body is stored, not run.
  if(!/^do\b/.test(text))return NEVER.some(pattern=>pattern.test(text));
  return !bodies.length||destroysWithin({text,bodies});
}
// null when the migration leaves existing rows and columns alone, else the first statement that may not.
export function destructiveStatement(sql) {
  const parts=statements(sql);
  if(!parts)return 'unreadable SQL';
  const found=parts.declared?parts.find(plainlyDestructive):parts.find(part=>!additive(part));
  return found?found.text.slice(0,120):null;
}

// The reasons a candidate backup cannot stand in for a new one; null when it can (the dump bytes are checked separately).
export function backupProblem({manifest,history,identity,now}) {
  if(manifest?.contract!=='whimwren.production-pre-migration-backup.v1'||manifest.database_project!=='whimwren-prod')return 'not a production backup manifest';
  if(!identity||manifest.database_identity!==identity)return 'another database identity';
  if(manifest.scope_verification?.verified!==true)return 'scope not verified';
  const age=now-Date.parse(manifest.created_at);
  if(!(age>=0&&age<=MAX_AGE_MS))return 'older than 24 hours';
  if(!Number.isSafeInteger(manifest.dump_bytes)||manifest.dump_bytes<1||!/^[a-f0-9]{64}$/.test(manifest.dump_sha256||'')||
    !/^[a-f0-9]{64}$/.test(manifest.encrypted_sha256||''))return 'incomplete dump digests';
  if(history?.contract!==HISTORY_CONTRACT||history.source_commit!==manifest.source_commit||!Array.isArray(history.versions)||
    !history.versions.length||!history.versions.every(v=>VERSION.test(v)))return 'no migration history recorded with it';
  return null;
}

// Throws the reason a fresh backup is needed; returns what was checked.
export function changesSince({history,current,pending}) {
  const now=new Set(current.map(row=>row.version)),before=new Set(history.versions);
  if(history.versions.some(v=>!now.has(v)))throw Error('a migration in the backup history is gone from production');
  const applied=current.filter(row=>!before.has(row.version));
  for(const row of applied) {
    if(!Array.isArray(row.statements)||!row.statements.length)throw Error(`migration ${row.version} has no recorded SQL`);
    const found=destructiveStatement(row.statements.join('\n;\n'));
    if(found)throw Error(`migration ${row.version} applied since the backup may change data: ${found}`);
  }
  for(const {name,sql} of pending) {
    const found=destructiveStatement(sql);
    if(found)throw Error(`${name} may change existing data: ${found}`);
  }
  return {applied_since_backup:applied.map(row=>row.version),pending:pending.map(file=>file.name)};
}

// The connection string carries the password: it travels in the environment, never in an argument, and a failure reports
// only the exit code, because a child process error repeats the whole command.
export function query(sql,run=execFileSync) {
  let answer;
  try {
    const url=new URL(process.env.WHIMWREN_MIGRATION_DATABASE_URL);
    url.searchParams.delete('uselibpqcompat');
    if(url.searchParams.get('sslmode')==='no-verify')url.searchParams.set('sslmode','require');
    answer=run('docker',['run','--rm','-i','-e','WHIMWREN_PSQL_URL','--user',`${process.getuid?.()??0}:${process.getgid?.()??0}`,
      'postgres:17-alpine','sh','-c','exec psql "$WHIMWREN_PSQL_URL" -v ON_ERROR_STOP=1 -X -tA -c "$1"','psql',sql],
    {encoding:'utf8',timeout:60000,maxBuffer:64*1024*1024,stdio:['ignore','pipe','pipe'],env:{...process.env,WHIMWREN_PSQL_URL:url.toString()}});
  } catch(error) {
    throw Error(`the production database query failed (exit ${Number.isInteger(error.status)?error.status:'unknown'})`);
  }
  return JSON.parse(answer);
}
const versionsSql="select coalesce(json_agg(version order by version),'[]') from supabase_migrations.schema_migrations";
function currentRows(known) {
  const versions=query(versionsSql);
  const added=versions.filter(v=>!known.includes(v));
  if(!added.every(v=>VERSION.test(v)))throw Error('unexpected migration version in production history');
  const rows=added.length?query("select coalesce(json_agg(json_build_object('version',version,'statements',statements) order by version),'[]') "+
    `from supabase_migrations.schema_migrations where version in (${added.map(v=>`'${v}'`).join(',')})`):[];
  return versions.map(version=>rows.find(row=>row.version===version)||{version});
}

async function github(path) {
  const response=await fetch(`${process.env.GITHUB_API_URL||'https://api.github.com'}/repos/${process.env.GITHUB_REPOSITORY}/${path}`,
    {signal:AbortSignal.timeout(120000),
      headers:{authorization:`Bearer ${process.env.GH_TOKEN}`,accept:'application/vnd.github+json'}});
  if(!response.ok)throw Error(`GitHub answered ${response.status} for ${path.split('?')[0]}`);
  return response;
}
async function candidates(now) {
  const found=[];
  for(let page=1;page<=20;page++) {
    const {artifacts}=await (await github(`actions/artifacts?per_page=100&page=${page}`)).json();
    for(const a of artifacts) {
      if(a.expired||a.name!==ARTIFACT_PREFIX+a.workflow_run?.id||a.workflow_run.head_branch!=='main')continue;
      if(now-Date.parse(a.created_at)<=MAX_AGE_MS)found.push(a);
    }
    if(artifacts.length<100||now-Date.parse(artifacts.at(-1).created_at)>MAX_AGE_MS)break;
  }
  return found;
}
async function trustedRun(id) {
  const run=await (await github(`actions/runs/${id}`)).json();
  return run.head_branch==='main'&&['push','workflow_dispatch'].includes(run.event)&&BACKUP_WORKFLOWS.includes(run.path)&&
    run.head_repository?.full_name===process.env.GITHUB_REPOSITORY;
}
async function sha256(stream) {
  const hash=createHash('sha256');
  for await(const chunk of stream)hash.update(chunk);
  return hash.digest('hex');
}
// The plaintext only ever passes through this process's memory into the digest.
async function decryptedDigest(path) {
  const child=spawn('openssl',['enc','-d','-aes-256-cbc','-pbkdf2','-iter','200000','-pass','env:WHIMWREN_PRODUCTION_BACKUP_KEY','-in',path],
    {stdio:['ignore','pipe','ignore']});
  const closed=new Promise((done,fail)=>{child.on('error',fail);child.on('close',done);});
  const [digest,code]=await Promise.all([sha256(child.stdout),closed]);
  if(code!==0)throw Error('the backup does not decrypt');
  return digest;
}
function download(zip,name,target) {
  const entries=execFileSync('unzip',['-Z1',zip],{encoding:'utf8'}).split('\n').filter(e=>e===name||e.endsWith('/'+name));
  if(entries.length!==1)throw Error(`the artifact has no single ${name}`);
  execFileSync('unzip',['-qq','-o','-j',zip,entries[0],'-d',target],{stdio:'ignore'});
  return join(target,name);
}

async function findReusable({identity,pending,now}) {
  const reasons=[],deadline=Date.now()+4*60*1000;
  for(const artifact of await candidates(now)) {
    // Give up inside the step's time limit, so a slow search still ends in a fresh backup instead of a failed release.
    if(Date.now()>deadline) {reasons.push('the search took too long');break;}
    const runId=artifact.workflow_run.id,dir=mkdtempSync(join(process.env.RUNNER_TEMP,'backup-reuse.'));
    try {
      if(!await trustedRun(runId))continue;
      const zip=join(dir,'artifact.zip');
      writeFileSync(zip,Buffer.from(await (await github(`actions/artifacts/${artifact.id}/zip`)).arrayBuffer()));
      const manifest=JSON.parse(readFileSync(download(zip,MANIFEST,dir),'utf8'));
      const history=JSON.parse(readFileSync(download(zip,HISTORY,dir),'utf8'));
      const problem=backupProblem({manifest,history,identity,now});
      if(problem)throw Error(problem);
      const dump=download(zip,DUMP,dir);
      if(await sha256(createReadStream(dump))!==manifest.encrypted_sha256)throw Error('encrypted digest mismatch');
      if(await decryptedDigest(dump)!==manifest.dump_sha256)throw Error('dump digest mismatch');
      const changes=changesSince({history,current:currentRows(history.versions),pending});
      return {run_id:runId,artifact_id:artifact.id,manifest,...changes};
    } catch(error) {
      reasons.push(`run ${runId}: ${error.message}`);
    } finally {
      rmSync(dir,{recursive:true,force:true});
    }
  }
  throw Error(reasons.join('; ')||'no backup from the last 24 hours');
}

const output=(name,value)=>appendFileSync(process.env.GITHUB_OUTPUT,`${name}=${value}\n`);
async function main(command) {
  const evidence=resolve('.sites-runtime/release-evidence');
  mkdirSync(evidence,{recursive:true});
  if(command==='history') {
    writeFileSync(join(evidence,HISTORY),`${JSON.stringify({contract:HISTORY_CONTRACT,source_commit:process.env.GITHUB_SHA,
      recorded_at:new Date().toISOString(),versions:query(versionsSql)},null,2)}\n`);
    return;
  }
  if(command!=='find')throw Error('usage: production-backup-reuse.mjs history|find');
  try {
    const names=(process.env.MIGRATIONS||'').split(',').map(s=>s.trim()).filter(Boolean);
    if(!names.length||!names.every(n=>MIGRATION.test(n)))throw Error('no readable list of migrations to apply');
    const pending=names.map(name=>({name,sql:readFileSync(join('supabase/migrations',name),'utf8')}));
    const identity=process.env.WHIMWREN_PRODUCTION_DATABASE_IDENTITY;
    const found=await findReusable({identity,pending,now:Date.now()});
    writeFileSync(join(evidence,RECORD),`${JSON.stringify({contract:REUSE_CONTRACT,source_commit:process.env.GITHUB_SHA,
      database_identity:identity,checked_at:new Date().toISOString(),backup_run_id:found.run_id,backup_artifact_id:found.artifact_id,
      backup_created_at:found.manifest.created_at,encrypted_sha256:found.manifest.encrypted_sha256,
      applied_since_backup:found.applied_since_backup,pending:found.pending},null,2)}\n`);
    output('reuse','true');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `Reusing the verified backup of run ${found.run_id} (${found.manifest.created_at}); no new database download.\n`);
  } catch(error) {
    output('reuse','false');
    console.log(`A fresh backup is needed: ${error.message}`);
  }
}
if(import.meta.main)await main(process.argv[2]);
