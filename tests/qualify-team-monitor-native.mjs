/** Opt-in real Pi CLI + local OpenAI-compatible SSE fixture. No external provider/credentials. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchNativeSubagent, monitorNativeRuntimes } from '../team-runner.ts';
import { readMonitorSnapshot } from '../team-monitor.ts';
const root=mkdtempSync(join(tmpdir(),'team-monitor-native-'));const previous=process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR=root; delete process.env.PI_TEAMS_DISABLE_NATIVE_SPAWN;
let requests=0;
const server=createServer((req,res)=>{let body='';req.on('data',b=>body+=b);req.on('end',()=>{
 requests++; const data=JSON.parse(body); assert.equal(data.model,'fixture-model');
 res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
 for(const delta of [{role:'assistant',content:''},{content:'Monitor native fixture completed.'}])res.write(`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),model:'fixture-model',choices:[{index:0,delta,finish_reason:null}]})}\n\n`);
 res.write(`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',model:'fixture-model',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}})}\n\n`);res.end('data: [DONE]\n\n');
 });});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
try{
 const address=server.address();mkdirSync(join(root,'agents'));
 writeFileSync(join(root,'agents','bridges.md'),'---\ntools: read\nmcp: off\nskills: false\nextensions: false\ncontext_files: false\n---\nReturn the requested short report.\n');
 writeFileSync(join(root,'models.json'),JSON.stringify({providers:{'monitor-fixture':{baseUrl:`http://127.0.0.1:${address.port}/v1`,api:'openai-completions',apiKey:'fixture-no-secret',models:[{id:'fixture-model',reasoning:false,input:['text'],contextWindow:32000,maxTokens:1000}]}}}));
 const parentId='native-monitor-parent',runId='native-monitor-run';
 const result=await launchNativeSubagent({subagent_type:'bridges',prompt:'TEAM_TASK: W-monitor\nReturn a short report.',run_in_background:false,model:'monitor-fixture/fixture-model',thinking:'off',run_id:runId,scope:{id:'W-monitor',writePaths:[],isReadOnly:true,runId}},
 {agentDir:root,cwd:root,parentSessionId:parentId,teamExtensionPath:resolve(process.argv[2] ?? resolve(import.meta.dirname,'../extensions/team.ts')),getModelOverride:()=>undefined});
 assert.equal(result.status,'completed',JSON.stringify(result));
 const snapshot=readMonitorSnapshot(root,{parentId,sessionId:result.sessionId,runId});
 assert.ok(snapshot,'real child telemetry must exist');assert.equal(snapshot.selectedModel,'monitor-fixture/fixture-model');assert.equal(snapshot.responseModel,'monitor-fixture/fixture-model');assert.equal(snapshot.phase,'shutdown');assert.equal(snapshot.nativeExit?.code,0,'parent exit evidence must remain after runtime eviction');
 const runtime=monitorNativeRuntimes(parentId).find(x=>x.sessionId===result.sessionId);assert.equal(runtime.model,'monitor-fixture/fixture-model');assert.equal(runtime.completed,true);
 assert.equal(requests,1);
 console.log(JSON.stringify({realNativeCli:true,localProviderRequests:requests,selectedModel:snapshot.selectedModel,responseModel:snapshot.responseModel,phase:snapshot.phase,exitCode:runtime.exitCode}));
}finally{await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true});if(previous===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=previous;}
