#!/usr/bin/env python3
"""Used by the deploy workflow. Reads samconfig.toml, tells GitHub Actions to mask every deploy parameter value
in the (public) run log, and exports the Alexa Skill ID for the model upload step. Prints no values itself."""
import os
import shlex
import sys
import tomllib

cfg = tomllib.load(open(sys.argv[1], 'rb'))


def overrides(node):
    """Yield every parameter_overrides entry anywhere in the file as KEY=VALUE strings."""
    if isinstance(node, dict):
        for k, v in node.items():
            if k == 'parameter_overrides':
                yield from (shlex.split(v) if isinstance(v, str) else [str(x) for x in v])
            else:
                yield from overrides(v)


params = {}
for pair in overrides(cfg):
    key, sep, value = pair.partition('=')
    if sep:
        params[key.strip()] = value.strip().strip('"')

masked = 0
for value in params.values():
    for part in {value, *value.split(',')}:
        part = part.strip()
        if len(part) >= 6:               # shorter values ("3", "") would blank out ordinary log text
            print(f'::add-mask::{part}')
            masked += 1

skill = params.get('AlexaSkillId', '')
if skill and os.environ.get('GITHUB_ENV'):
    with open(os.environ['GITHUB_ENV'], 'a') as f:
        f.write(f'ALEXA_SKILL_ID={skill}\n')
print(f'{len(params)} deploy parameters loaded, {masked} values masked.')
