"""Rank 15 only. Register the supplied skill for both native agents without editing the prompt."""
import json
from harbor.agents.capabilities import AgentCapabilities
from paired_continuation import Codex as OriginalCodex, Morphz as OriginalMorphz

SOURCE='/app/barber-shop-site/.agents/skills'
SKILL_SHA='00709861067d0cbb634609778b1be0469de6d6cef5293fcd24cbd469faaae42c'


class RegisterSkill:
    capabilities=AgentCapabilities(skills=True)

    async def setup(self, environment):
        if self.skills_dir!=SOURCE:
            raise RuntimeError('unexpected task skill root')
        # Same discovery root as the Harbor Codex adapter. Morphz list_skills
        # scans the same directory. Never overwrite an existing registration.
        cmd=f'''set -eu
test -n "$HOME"
src="{SOURCE}/agent-browser/SKILL.md"
dst="$HOME/.agents/skills/agent-browser/SKILL.md"
test -f "$src" && test ! -L "$src"
test ! -e "$dst"
mkdir -p "$(dirname "$dst")"
cp "$src" "$dst"
cmp "$src" "$dst"
test -r "$dst"
sha256sum "$dst" |cut -d" " -f1'''
        result=await environment.exec(command=cmd)
        sha=(result.stdout or '').strip()
        if result.return_code or sha!=SKILL_SHA:
            raise RuntimeError('native skill registration failed')
        (self.logs_dir/'skill.setup.json').write_text(json.dumps(
            dict(source=SOURCE,relative_path='.agents/skills/agent-browser/SKILL.md',sha256=sha)))
        await super().setup(environment)


class Morphz(RegisterSkill,OriginalMorphz):
    pass


class Codex(RegisterSkill,OriginalCodex):
    pass
