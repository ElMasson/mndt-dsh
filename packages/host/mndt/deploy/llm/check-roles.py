#!/usr/bin/env python3
"""Check a tenant's roles.json against its prices.json, before anything restarts.

Both files are kept once written, so an update can pair a new policy with an old
price grid, or keep a policy that declares no bound for a mission: the workbench
would then refuse every turn, or every briefing, at its next start. The workbench
stays the one judge of the rest (src/model-roles.ts).

Usage: check-roles.py roles.json prices.json model.env
"""
import json
import re
import sys


def env_of(path):
    """@returns the names and values of an env file, nothing expanded."""
    values = {}
    with open(path, encoding='utf8') as lines:
        for line in lines:
            match = re.match(r'^([A-Z_][A-Z0-9_]*)=(.*)$', line.strip())
            if match:
                values[match.group(1)] = match.group(2).strip().strip('"\'')
    return values


def problem(roles, prices, env):
    """@returns why the workbench would refuse, or None."""
    bound = roles.get('missionEurMax')
    if isinstance(bound, bool) or not isinstance(bound, (int, float)) or bound <= 0:
        return 'roles.json declares no missionEurMax (what one mission may cost, in euros): every briefing would be refused'
    priced = prices.get('models', {})
    for name, route in roles.get('routes', {}).items():
        names = re.findall(r'\$\{([A-Z_][A-Z0-9_]*)\}', route)
        if any(env.get(variable, '') == '' for variable in names):
            continue  # Unavailable: its roles keep their agent's model.
        full = re.sub(r'\$\{([A-Z_][A-Z0-9_]*)\}', lambda match: env[match.group(1)], route)
        if full not in priced and full.split('/', 1)[0] + '/*' not in priced:
            return f'the route {name} of roles.json has no price in prices.json: every turn would be refused'
    return None


def main():
    try:
        with open(sys.argv[1], encoding='utf8') as file:
            roles = json.load(file)
        with open(sys.argv[2], encoding='utf8') as file:
            prices = json.load(file)
        why = problem(roles, prices, env_of(sys.argv[3]))
    except (OSError, ValueError, AttributeError, TypeError) as error:
        why = f'roles.json or prices.json does not read ({type(error).__name__})'
    if why is not None:
        print(f'refused: {why}', file=sys.stderr)
        sys.exit(1)


main()
