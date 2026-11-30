#!/usr/bin/env python3
"""Check a tenant's models by role, as the workbench will read them, or write the default.

roles.json and prices.json are both kept once written, so an update can pair a
new policy with an old price grid: the workbench would then refuse every turn at
its next start. create-tenant.sh runs this before it writes anything. The rules
are src/model-roles.ts's, rule for rule (tests/checkRoles.spec.ts runs both on
the same cases), and one more: missionEurMax must be declared, or every briefing
would be refused.

Usage: check-roles.py roles.json prices.json model.env
       check-roles.py --default template.json prices.json model.env
         prints the default policy, naming only the routes model.env configures:
         a role whose route has an empty variable keeps its agent's model.
"""
import json
import math
import re
import sys

ROLES = ('author', 'worker', 'peer', 'helpReading', 'verifier', 'synthesis', 'council', 'councilMember',
         'scheduled', 'mission', 'briefing')
ROUTE_NAME = re.compile(r'[a-z][a-z0-9-]{0,31}')
PROVIDER = re.compile(r'[a-z0-9][a-z0-9-]{0,62}')
MODEL = re.compile(r'[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}')
VARIABLE = re.compile(r'\$\{([A-Z_][A-Z0-9_]*)\}')
MAX_MISSION_EUR = 5


class Refused(Exception):
    """Why the workbench would refuse."""


def number(value):
    """@returns whether a JSON value is a finite number (a boolean is not)."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def read_json(path, name):
    """@returns a file's JSON value (NaN and Infinity refused, as JSON.parse does)."""
    def constant(_value):
        raise ValueError
    try:
        with open(path, encoding='utf8') as file:
            return json.load(file, parse_constant=constant)
    except OSError:
        raise Refused(f'{name} is missing or cannot be read')
    except ValueError:
        raise Refused(f'{name} is not valid JSON')


def env_of(path):
    """@returns the names and values of an env file, nothing expanded."""
    values = {}
    try:
        with open(path, encoding='utf8') as lines:
            for line in lines:
                match = re.fullmatch(r'([A-Z_][A-Z0-9_]*)=(.*)', line.strip())
                if match:
                    values[match.group(1)] = match.group(2).strip().strip('"\'').strip()
    except OSError:
        raise Refused('model.env is missing or cannot be read')
    return values


def grid_of(path):
    """@returns the price grid, as parsePrices reads it."""
    raw = read_json(path, 'prices.json')
    models = raw.get('models') if isinstance(raw, dict) else None
    if not isinstance(models, dict):
        raise Refused('prices.json needs { "models": { … } }')
    for key, price in models.items():
        if price is None:
            continue
        if not isinstance(price, dict):
            raise Refused(f'prices.json: the price of {key} needs input and output')
        for field in ('input', 'output', 'cacheRead', 'cacheWrite'):
            value = price.get(field)
            if value is None and field.startswith('cache'):
                continue
            if not number(value) or value < 0:
                raise Refused(f'prices.json: the price of {key} needs non-negative numbers')
    return models


def priced(grid, provider, model):
    """@returns whether a model has a price: its own (null: none), else its provider's."""
    exact = f'{provider}/{model}'
    return grid[exact] is not None if exact in grid else grid.get(f'{provider}/*') is not None


def check(raw, grid, env):
    """Raise Refused when the workbench would refuse this policy."""
    if not isinstance(raw, dict):
        raise Refused('roles.json must be an object { routes, roles }')
    routes, roles = raw.get('routes', {}), raw.get('roles', {})
    unknown = [key for key in raw if key not in ('routes', 'roles', 'onUnreachable', 'missionEurMax') and not key.startswith('_')]
    if unknown:
        raise Refused(f'roles.json: unknown key {", ".join(unknown)}')
    if not isinstance(routes, dict) or not isinstance(roles, dict):
        raise Refused('roles.json: routes and roles must be objects')
    for name, value in routes.items():
        if not ROUTE_NAME.fullmatch(name) or name == 'agent':
            raise Refused(f'roles.json: not a route name: {name}')
        if not isinstance(value, str):
            raise Refused(f'roles.json: the route {name} must be « provider/model »')
        empty = [variable for variable in VARIABLE.findall(value) if env.get(variable, '') == '']
        if empty:
            raise Refused(f'roles.json: the route {name} names an empty variable of model.env ({empty[0]})')
        provider, slash, model = VARIABLE.sub(lambda match: env[match.group(1)], value).partition('/')
        if not slash or not PROVIDER.fullmatch(provider) or not MODEL.fullmatch(model) or '://' in model:
            raise Refused(f'roles.json: the route {name} must be « provider/model »')
        if not priced(grid, provider, model):
            raise Refused(f'roles.json: the route {name} ({provider}/{model}) has no price in prices.json: every turn would be refused')
    for role, value in roles.items():
        if role not in ROLES:
            raise Refused(f'roles.json: unknown role {role}')
        if not isinstance(value, str) or (value != 'agent' and value not in routes):
            raise Refused(f'roles.json: the role {role} names an unknown route')
        if role == 'author' and value != 'agent':
            raise Refused('roles.json: the author keeps its agent\'s model (author: "agent")')
    rules = raw.get('onUnreachable', {})
    if not isinstance(rules, dict):
        raise Refused('roles.json: onUnreachable must be an object')
    for name, value in rules.items():
        if name not in routes:
            raise Refused(f'roles.json: onUnreachable names an unknown route {name}')
        if value == 'refuse':
            continue
        if not isinstance(value, str) or value not in routes or value == name:
            raise Refused(f'roles.json: onUnreachable.{name} must be another route, or « refuse »')
        if value in rules:
            raise Refused(f'roles.json: onUnreachable.{name} goes to {value}, which has a fallback of its own: one fallback only')
    bound = raw.get('missionEurMax')
    if 'missionEurMax' not in raw:
        raise Refused('roles.json declares no missionEurMax (what one mission may cost, in euros): every briefing would be refused')
    if not number(bound) or bound <= 0 or bound > MAX_MISSION_EUR:
        raise Refused(f'roles.json: missionEurMax must be an amount in euros, over 0 and up to {MAX_MISSION_EUR}')


def default_of(template, env):
    """@returns the template without the routes whose variable is empty, their roles on « agent »."""
    kept = {name: value for name, value in template['routes'].items()
            if all(env.get(variable, '') != '' for variable in VARIABLE.findall(value))}
    roles = {role: value if value == 'agent' or value in kept else 'agent' for role, value in template['roles'].items()}
    rules = {name: value for name, value in template.get('onUnreachable', {}).items()
             if name in kept and (value == 'refuse' or value in kept)}
    used = set(roles.values()) | set(rules) | set(rules.values())
    return {**template, 'routes': {name: value for name, value in kept.items() if name in used}, 'roles': roles, 'onUnreachable': rules}


def main():
    args = sys.argv[1:]
    write = args[:1] == ['--default']
    roles_path, prices_path, env_path = args[1:] if write else args
    try:
        raw, grid, env = read_json(roles_path, 'roles.json'), grid_of(prices_path), env_of(env_path)
        if write:
            raw = default_of(raw, env)
        check(raw, grid, env)
    except Refused as why:
        print(f'refused: {why}', file=sys.stderr)
        sys.exit(1)
    if write:
        print(json.dumps(raw, indent=2, ensure_ascii=False))


main()
