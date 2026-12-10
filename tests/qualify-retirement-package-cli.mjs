/** Opt-in installed-SDK + real CLI package loading check. No model calls or live-session changes. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
const cli=realpathSync(execFileSync('which',['pi'],{encoding:'utf8'}).trim());
const sdk=process.env.PI_TEAMS_SDK_ENTRY ?? [join(dirname(dirname(cli)),'index.js'),join(dirname(cli),'index.js')].find(existsSync);
assert.ok(sdk,'Set PI_TEAMS_SDK_ENTRY to installed public SDK index.js');
const {DefaultPackageManager}=await import(pathToFileURL(join(dirname(sdk),'core/package-manager.js')).href);
const {SettingsManager}=await import(pathToFileURL(join(dirname(sdk),'core/settings-manager.js')).href);
const target=resolve(process.argv[2] ?? join(import.meta.dirname,'../pi-web-retirement'));
const root=mkdtempSync(join(tmpdir(),'team-package-load-'));
try{
 const pm=new DefaultPackageManager({cwd:root,agentDir:root,settingsManager:SettingsManager.inMemory()});
 const resources=await pm.resolveExtensionSources([target],{temporary:true});
 assert.deepEqual(resources.extensions,[]);assert.deepEqual(resources.installFailures,[]);
 const child=spawn('pi',['--mode','rpc','--no-extensions','--no-mcp','--no-skills','-e',target],{cwd:root,env:{...process.env,PI_CODING_AGENT_DIR:root},stdio:['pipe','pipe','pipe']});
 let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
 try{
  const response=await new Promise((resolve,reject)=>{
   const deadline=setTimeout(()=>{cleanup();reject(new Error(`RPC startup timeout: ${stderr}`));},15000);
   const onData=()=>{if(stdout.split('\n').some(line=>{try{const value=JSON.parse(line);return value.id==='package-load-check'&&value.success===true;}catch{return false;}})){cleanup();resolve(true);}};
   const onExit=()=>{cleanup();reject(new Error(`CLI exited before state: ${stderr}`));};
   function cleanup(){clearTimeout(deadline);child.stdout.off('data',onData);child.off('exit',onExit);}
   child.stdout.on('data',onData);child.once('exit',onExit);
   child.stdin.write(JSON.stringify({id:'package-load-check',type:'get_state'})+'\n');
  });
  assert.equal(response,true);assert.doesNotMatch(stderr,/Failed to load extension|Cannot find module/);
  console.log(JSON.stringify({target,sdkPackageResolution:true,cliStarted:true,rpcGetState:true,cliExtensions:resources.extensions.length}));
 }finally{
  child.stdin.end();
  if(child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>{const timer=setTimeout(()=>{child.kill('SIGKILL');resolve();},3000);child.once('exit',()=>{clearTimeout(timer);resolve();});});}
  child.stdin.destroy();child.stdout.destroy();child.stderr.destroy();child.unref();
 }
}finally{rmSync(root,{recursive:true,force:true});}
