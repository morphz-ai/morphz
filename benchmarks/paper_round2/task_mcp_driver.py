"""Build identical CLI integration for the two frozen #51 drivers, leaving their prompts intact."""
from pathlib import Path


def adapt(source):
    setup = '''class Native(BaseAgent):
    from harbor.agents.capabilities import AgentCapabilities
    capabilities = AgentCapabilities(mcp_servers=True)

    async def install_task_mcp(self, environment):
        import tomllib
        import yaml
        from task_mcp import endpoint
        if os.environ["R2_LABEL"] not in ("p1-51-morphz", "p1-51-codex") or len(self.mcp_servers) != 1:
            raise ValueError("Expected one task MCP server")
        server = self.mcp_servers[0]
        cfg = dict(name=server.name, url=server.url, transport=server.transport)
        task = ROOT / "tasks/medical-claims-processing"
        expected = tomllib.loads((task / "task.toml").read_text())["environment"]["mcp_servers"]
        if [cfg] != expected or server.headers or server.name != "playwright" or server.transport != "sse":
            raise ValueError("Unexpected service configuration")
        services = yaml.safe_load((task / "environment/docker-compose.yaml").read_text())["services"]
        if endpoint(server.url).hostname not in services:
            raise ValueError("Only the Compose service is supported")
        self.task_env = dict(MCP_SERVERS=json.dumps({server.name: cfg}), MCP_CLIENT="/tmp/mcp",
                             MCP_PLAYWRIGHT_URL=server.url)
        await environment.upload_file(ROOT / "task_mcp.py", "/tmp/mcp")
        probe = await environment.exec(command="chmod 755 /tmp/mcp && /tmp/mcp check", env=self.task_env)
        count = (probe.stdout or "").strip()
        if probe.return_code or not count.isdecimal() or int(count) < 1:
            raise RuntimeError("MCP tools/list failed during agent setup")
        (self.logs_dir / "mcp-check.json").write_text(json.dumps(dict(
            client=hashlib.sha256((ROOT / "task_mcp.py").read_bytes()).hexdigest(),
            tools=int(count), transport="sse", mode="exec")))
'''
    hooks = [
        ("class Native(BaseAgent):", setup),
        ("    async def setup(self, environment):",
         "    async def setup(self, environment):\n        await self.install_task_mcp(environment)"),
        ("            result=await environment.exec(command=command,env=env)",
         '            env.update(self.task_env)\n'
         '            command="export PATH=/tmp:$PATH; " + command\n'
         '            result=await environment.exec(command=command,env=env)'),
    ]
    for old, new in hooks:
        if source.count(old) != 1:
            raise ValueError("Frozen Harbor driver changed")
        source = source.replace(old, new)
    compile(source, "formal_agent51.py", "exec")
    return source


if __name__ == "__main__":
    import sys
    src, dst = map(Path, sys.argv[1:])
    with dst.open("x") as f:
        f.write(adapt(src.read_text()))
