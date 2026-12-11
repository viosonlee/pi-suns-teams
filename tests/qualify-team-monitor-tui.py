import os,pty,subprocess,select,time,json,tempfile,fcntl,termios,struct
from pathlib import Path
fixture=str(Path(__file__).resolve().parent/'fixtures'/'monitor-tui.ts')
root=tempfile.mkdtemp(prefix='pi-monitor-pty-');os.chmod(root,0o700)
master,slave=pty.openpty();fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack('HHHH',36,100,0,0))
# モデルを設定し、初回ログイン画面が TUI 入力を遮らないようにする。
models={'providers':{'monitor-fixture':{'baseUrl':'http://127.0.0.1:9/v1','api':'openai-completions','apiKey':'fixture-no-secret','models':[{'id':'fixture-model','reasoning':False,'input':['text'],'contextWindow':32000,'maxTokens':1000}]}}}
Path(root,'models.json').write_text(json.dumps(models))
env={**os.environ,'PI_CODING_AGENT_DIR':root,'TERM':'xterm-256color','PI_TEAMS_DISABLE_NATIVE_SPAWN':'1'}
proc=subprocess.Popen(['pi','--no-mcp','--no-skills','--no-extensions','-e',fixture],stdin=slave,stdout=slave,stderr=slave,env=env,cwd='/tmp')
os.close(slave);output=bytearray()
def pump(seconds):
 deadline=time.monotonic()+seconds
 while time.monotonic()<deadline:
  if select.select([master],[],[],0.1)[0]:
   try:
    data=os.read(master,65536)
    if not data:return
    output.extend(data)
    if b'\x1b[6n' in data:os.write(master,b'\x1b[1;1R')
    if b'\x1b[c' in data:os.write(master,b'\x1b[?1;2c')
   except OSError:return
try:
 pump(5);os.write(master,b'/team agents');pump(0.4);os.write(master,b'\r');pump(0.4);os.write(master,b'\r');pump(2)
 assert '子代理监控'.encode() in output,'monitor not rendered'
 os.write(master,b'\r');pump(0.4);os.write(master,b'\t');pump(0.4)
 assert '活动'.encode() in output,'activity tab missing'
 fcntl.ioctl(master,termios.TIOCSWINSZ,struct.pack('HHHH',28,42,0,0));os.kill(proc.pid,28);pump(0.5)
 os.write(master,b'\x1b');pump(0.3);os.write(master,b'\x1b');pump(0.5)
 os.write(master,b'/team agents --watch');pump(0.3);os.write(master,b'\r');pump(0.3);os.write(master,b'\r');pump(1)
 assert '子代理 ·'.encode() in output,'widget not rendered'
 os.write(master,b'/team agents --watch off');pump(0.3);os.write(master,b'\r');pump(0.3);os.write(master,b'\r');pump(0.5)
 text=output.decode(errors='replace');assert 'TypeError' not in text and 'exceeds terminal width' not in text,text[-3000:]
 print(json.dumps({'realPiTui':True,'listRendered':True,'detailActivityTab':True,'resizedTo42Columns':True,'widgetRendered':True,'noRenderException':True,'artifact':root+'/terminal.ansi'},ensure_ascii=False))
finally:
 open(root+'/terminal.ansi','wb').write(output)
 # Drain while Pi restores terminal modes; otherwise the PTY output buffer can block exit.
 os.write(master,b'\x03');pump(0.2);os.write(master,b'\x03');pump(1)
 if proc.poll() is None:proc.terminate();pump(1)
 if proc.poll() is None:proc.kill();pump(0.5)
 try:proc.wait(timeout=2)
 except subprocess.TimeoutExpired:pass
 os.close(master)
