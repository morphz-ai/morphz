"""Isolated Harbor 0.31.0 adapters for the pinned CPU task packages."""
from __future__ import annotations
import asyncio
import hashlib
import http.client
import http.server
import ipaddress
import json
import os
from pathlib import Path
import secrets
import subprocess
import threading
import time
from harbor.agents.base import BaseAgent
from harbor.environments.docker.docker import _sanitize_docker_compose_project_name
from benchmarks.harbor.benchmark_integrity import append_integrity_policy

ROOT = Path(__file__).resolve().parent
MODEL = "gpt-6.3-astra"
CODEX = ROOT.parent/"tools/reference/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex"


class Relay(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        s = self.server
        if self.client_address[0] != s.client_ip or self.path != '/v1/responses':
            return self.send_error(403)
        if not secrets.compare_digest(self.headers.get('Authorization', ''), 'Bearer '+s.trial_key):
            return self.send_error(401)
        n = int(self.headers.get('Content-Length', '0'))
        if n <= 0 or n > 40_000_000:
            return self.send_error(413)
        data = self.rfile.read(n)
        if self.headers.get("content-encoding") == "zstd":
            import zstandard
            data = zstandard.ZstdDecompressor().decompress(data,max_output_size=40_000_000)
        req = json.loads(data)
        row = dict(t=time.time(),model=req.get('model'),effort=(req.get('reasoning') or {}).get('effort'),
                   sha=hashlib.sha256(data).hexdigest(), tools=[t.get("type") for t in req.get("tools",[])])
        conn = http.client.HTTPConnection('127.0.0.1',19837,timeout=390)
        headers = {'Content-Type':'application/json','Authorization':'Bearer '+Path('/run/mz-27/session').read_text(),
                   'X-Experiment-Trial':s.label}
        for k in ('Accept','OpenAI-Beta','session_id','conversation_id','x-client-request-id'):
            if self.headers.get(k):
                headers[k] = self.headers[k]
        sent = False
        try:
            conn.request('POST','/v1/responses',data,headers)
            response = conn.getresponse()
            row['status'] = response.status
            self.send_response(response.status)
            self.send_header('Content-Type',response.getheader('Content-Type','application/json'))
            self.send_header('Connection','close')
            self.end_headers()
            sent = True
            while buf := response.readline():
                if buf.startswith(b'data:'):
                    try:
                        event = json.loads(buf[5:])
                        msg = event.get('response') or {}
                        if msg.get('usage'):
                            row.update(id=msg.get('id'),usage=msg['usage'],returned=msg.get('model'))
                    except (ValueError,AttributeError):
                        pass
                self.wfile.write(buf)
        except (OSError,http.client.HTTPException) as exc:
            row['error'] = type(exc).__name__
            if not sent:
                self.send_error(502)
        finally:
            conn.close()
            row["elapsed"] = time.time()-row["t"]
            with s.lock:
                s.rows.append(row)
                with s.path.open('a') as file:
                    file.write(json.dumps(row)+'\n')


def host_relay(env, label, path):
    project = _sanitize_docker_compose_project_name(env.session_id)
    ids = subprocess.check_output(['docker','ps','-q','--filter','label=com.docker.compose.project='+project,
                                   '--filter','label=com.docker.compose.service=main'],text=True).split()
    if len(ids)!=1:
        raise ValueError(f"expected one main service for {project} got {len(ids)}")
    info = json.loads(subprocess.check_output(['docker','inspect','-f','{{json .NetworkSettings.Networks}}',ids[0]]))
    if not info:
        mode = subprocess.check_output(['docker','inspect','-f','{{.HostConfig.NetworkMode}}',ids[0]],text=True).strip()
        if mode.startswith('container:'):
            peer=mode.split(':',1)[1]
            owner=subprocess.check_output(['docker','inspect','-f','{{index .Config.Labels "com.docker.compose.project"}}',peer],text=True).strip()
            if owner != project:
                raise RuntimeError("unexpected network owner")
            info=json.loads(subprocess.check_output(['docker','inspect','-f','{{json .NetworkSettings.Networks}}',peer]))
    networks=[n for n in info.values() if n.get("Gateway") and n.get("IPAddress")]
    if len(networks)!=1:
        raise ValueError("need one isolated docker network")
    net=networks[0]
    for ip in [net["Gateway"],net["IPAddress"]]:
        if not ipaddress.ip_address(ip).is_private:
            raise ValueError("unexpected docker address")
    server = http.server.ThreadingHTTPServer((net["Gateway"],0),Relay)
    server.client_ip = net["IPAddress"]
    server.label = label
    server.trial_key = secrets.token_urlsafe(26)
    server.rows, server.path, server.lock = [], path, threading.Lock()
    threading.Thread(target=server.serve_forever,daemon=True).start()
    return server, f"http://{net['Gateway']}:{server.server_port}/v1"


def runtime_toml(base):
    return f"""[llm]
model="{MODEL}"
reasoning_effort="high"
max_retries=0
[services.evaluation]
adapter="protocol-compatible"
protocol="openai-responses"
base_url="{base}"
accounts=["bench"]
[services.evaluation.models."{MODEL}"]
[accounts.bench]
provider="evaluation"
auth_adapter="credential"
credential_ref="bench"
[credentials.bench]
source="env"
name="MORPHZ_PROVIDER_API_KEY"
[models."{MODEL}"]
service="evaluation"
physical_model="{MODEL}"
account="bench"
capabilities=["native-json-schema"]
[orchestrator]
context_hard_token_limit=262144
[orchestrator.session_posture]
enabled=false
[storage]
backend="sqlite"
cognitive_store="context_db"
[permissions]
mode="full_access"
shell_environment_policy="remove_sensitive"
"""


def codex_toml(base):
    return f"""model="{MODEL}"
model_provider="paper"
model_reasoning_effort="high"
model_context_window=262144
approval_policy="never"
sandbox_mode="danger-full-access"
web_search="disabled"
[model_providers.paper]
name="paper"
base_url="{base}"
env_key="R2_EVAL_API_KEY"
wire_api="responses"
supports_websockets=false
"""


class Native(BaseAgent):
    async def setup(self, environment):
        local = ROOT/'bin'
        files = ([(local/'morphz','morphz'),(ROOT/'watcher-v2/morphz-harbor-wait','morphz-harbor-wait'),
                  (ROOT/'src/benchmarks/harbor/run_morphz_harbor.sh','run-morphz-harbor.sh')]
                 if self.name()=='morphz-native' else [(CODEX,'codex'), (CODEX.parent/'codex-code-mode-host','codex-code-mode-host'),
                                  (CODEX.parent.parent/'codex-path/rg','rg')])
        for src,dst in files:
            await environment.upload_file(src,'/tmp/'+dst)
        check = 'set -e; mkdir -p /logs/agent/r2-codex /logs/agent; chmod +x ' + ' '.join('/tmp/'+dest for src,dest in files)
        check += '; /tmp/morphz version' if self.name()=='morphz-native' else '; /tmp/codex --version'
        result = await environment.exec(command=check)
        (self.logs_dir/'launch-check.json').write_text(json.dumps(dict(version=result.stdout,stderr=result.stderr,rc=result.return_code)))
        if result.return_code or (self.name()=='codex-native' and "0.180.0" not in result.stdout):
            raise RuntimeError("executable failed in the task container")

    async def run(self, instruction, environment, context):
        label=os.environ['R2_LABEL']
        relay, base=host_relay(environment,label,ROOT/'receipts'/(label+'.jsonl'))
        native = self.name()=='morphz-native'
        try:
            policy=append_integrity_policy(instruction)
            path=self.logs_dir/'instruction.md'
            path.write_text(policy)
            await environment.upload_file(path,'/tmp/morphz-instruction.md')
            settings=self.logs_dir/'r2.toml'
            settings.write_text(runtime_toml(base) if native else codex_toml(base))
            await environment.upload_file(settings,'/tmp/morphz-harbor.toml' if native else '/logs/agent/r2-codex/config.toml')
            cwd=(await environment.exec(command='pwd')).stdout.strip()
            if not cwd.startswith('/') or '\n' in cwd:
                raise RuntimeError('task workspace not resolved')
            if native:
                env=dict(MORPHZ_PROVIDER_API_KEY=relay.trial_key,MORPHZ_SESSION_ID=str(self.session_id),
                         MORPHZ_CONTEXT_ID=str(self.context_id),MORPHZ_WORKSPACE_ROOT=cwd,
                         MORPHZ_ARTIFACT_DIR='/logs/artifacts',MORPHZ_STORAGE_SQLITE_PATH='/logs/agent/morphz.db',
                         MORPHZ_CODING_EVAL_MODE='true',MORPHZ_PERMISSION_MODE='full_access',
                         MORPHZ_HARNESS_MODE='none',MORPHZ_HARBOR_TIMEOUT_SECS='28800')
                command='/tmp/run-morphz-harbor.sh'
            else:
                env=dict(R2_EVAL_API_KEY=relay.trial_key,CODEX_HOME='/logs/agent/r2-codex')
                command=('PATH=/tmp:$PATH /tmp/codex exec --skip-git-repo-check --json --sandbox danger-full-access '
                         '--ephemeral - < /tmp/morphz-instruction.md > /logs/agent/codex.jsonl 2>/logs/agent/codex.stderr')
            result=await environment.exec(command=command,env=env)
            (self.logs_dir/'exit.json').write_text(json.dumps(dict(rc=result.return_code,out=(result.stdout or "")[-1200:],err=(result.stderr or "")[-1200:])))
            if result.return_code or not relay.rows:
                raise RuntimeError(f"agent returned {result.return_code}; requests={len(relay.rows)}")
        except asyncio.CancelledError:
            if native:
                await asyncio.shield(environment.exec(command='/tmp/run-morphz-harbor.sh --cancel'))
            raise
        finally:
            relay.shutdown()
            relay.server_close()
            usage=[r['usage'] for r in relay.rows if r.get('usage')]
            if usage and len(usage)==len(relay.rows):
                context.n_input_tokens=sum(u['input_tokens'] for u in usage)
                context.n_output_tokens=sum(u['output_tokens'] for u in usage)
                if all('cached_tokens' in (u.get('input_tokens_details') or {}) for u in usage):
                    context.n_cache_tokens=sum(u['input_tokens_details']['cached_tokens'] for u in usage)
            context.metadata=dict(label=label, model=MODEL, effort='high',requests=len(relay.rows),
                                  metered=len(usage),workspace=cwd if 'cwd' in locals() else None)


class Morphz(Native):
    @staticmethod
    def name():
        return 'morphz-native'

    def version(self):
        return 'b613e38c2a366233dda5a47799e9e2d91f0c15db'


class Codex(Native):
    @staticmethod
    def name():
        return 'codex-native'

    def version(self):
        return '0.180.0'
