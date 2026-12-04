#!/usr/bin/env bash
# Read-only check of what is public for AWS Amplify (Amplify Gen 3), so docs, packages and the CLI can be compared with this repo and the blog.
# Changes nothing, prints versions and one status line each.
#   bash scripts/ga-check.sh
set -u
R=https://registry.npmjs.org
export NPM_CONFIG_USERCONFIG=/dev/null   # ignore any private-registry token so the answer is what an anonymous user sees

echo "== $(date -u +%FT%TZ)"
echo "== 1. public @aws-amplifygen3 npm packages"
curl -s "$R/-/v1/search?text=scope:aws-amplifygen3&size=100" | python3 -I -c '
import sys, json
d = json.load(sys.stdin)
print("packages:", d["total"])
for o in sorted(d["objects"], key=lambda o: o["package"]["name"]):
    p = o["package"]; print(" ", p["name"], p["version"], p["date"][:10])
'
echo "== 2. AWS CLI v2: latest release and whether it has amplifygen3 (expected: 2.43.0 or later)"
curl -s https://raw.githubusercontent.com/aws/aws-cli/v2/CHANGELOG.rst | python3 -I -c '
import sys, re
t = sys.stdin.read()
heads = [m for m in re.finditer(r"^(2\.\d+\.\d+)\n", t, re.M)]
print("  latest in CHANGELOG:", heads[0].group(1) if heads else "?")
for i, h in enumerate(heads[:40]):
    end = heads[i+1].start() if i+1 < len(heads) else len(t)
    if "feature:amplifygen3" in t[h.end():end]: print("  amplifygen3 commands added in", h.group(1))
'
printf "  installed: "; aws --version 2>&1 | cut -c1-40
echo "== 3. boto3 / botocore: an amplifygen3 client?"
curl -s https://pypi.org/pypi/boto3/json | python3 -I -c 'import sys,json; d=json.load(sys.stdin); print("  latest boto3:", d["info"]["version"])'
T=$(mktemp -d); (cd "$T" && uv venv -q --python 3.12 .venv && uv pip install -q --python .venv/bin/python -U boto3 >/dev/null 2>&1 \
  && .venv/bin/python -I -c 'import boto3; print("  boto3", boto3.__version__, "->", [s for s in boto3.Session().get_available_services() if "amplify" in s])'); rm -rf "$T"
echo "== 4. is this account able to use it? (lists your apps)"
printf "  "; aws amplifygen3 app list --region "${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-2}}" 2>&1 | head -3 | cut -c1-120
echo "== 5. public user guide: page count and last documentation update"
TOC=$(curl -s https://docs.aws.amazon.com/amplify/latest/userguide/toc-contents.json | python3 -I -c 'import sys,json
n=0
def w(x):
    global n
    if isinstance(x,dict):
        if x.get("href"): n+=1
        for c in x.get("contents",[]) or []: w(c)
    elif isinstance(x,list):
        for c in x: w(c)
w(json.load(sys.stdin)); print(n)' 2>/dev/null)
echo "  pages in the table of contents: ${TOC:-?}"
curl -s https://docs.aws.amazon.com/amplify/latest/userguide/document-history.html | python3 -I -c 'import sys,re,html
t=html.unescape(re.sub(r"<[^>]+>"," ",sys.stdin.read())); m=re.search(r"Latest documentation update:\s*([A-Za-z]+ \d+, \d{4})",t); print("  latest documentation update:", m.group(1) if m else "?")'
