#!/usr/bin/env python3
"""Deploy dist-worker bundle via Cloudflare connector execute, chunked
through a temporary KV namespace (arg-size limit), keep_bindings preserved."""
import base64, gzip, json, re, subprocess, sys

def run(code):
    res = subprocess.run(['/opt/hatch/bin/cloudflare', 'execute', '--arguments-json',
                          json.dumps({"code": code})], capture_output=True, text=True, timeout=300)
    print(res.stdout[-600:])
    if 'isError":true' in res.stdout or res.returncode != 0:
        print(res.stderr[-400:]); sys.exit(1)
    return res.stdout

bundle = open('/home/hatch/workspace/taker-router-build/dist-worker/router-site.bundle.js', 'rb').read()
b64 = base64.b64encode(gzip.compress(bundle, 9)).decode()
chunks = [b64[i:i+60000] for i in range(0, len(b64), 60000)]
out = run('async () => { const l=await cloudflare.request({method:"GET",path:`/accounts/${accountId}/storage/kv/namespaces?per_page=100`}); const ex=(l.result||[]).find(n=>n.title==="taker-deploy-tmp"); if(ex) return ex.id; const r=await cloudflare.request({method:"POST",path:`/accounts/${accountId}/storage/kv/namespaces`,body:{title:"taker-deploy-tmp"}}); return r.result.id; }')
ns = re.search(r'"([0-9a-f]{32})"', out).group(1)
try:
    for i, c in enumerate(chunks):
        run(f'async () => {{ const r=await cloudflare.request({{method:"PUT",path:`/accounts/${{accountId}}/storage/kv/namespaces/{ns}/values/chunk{i}`,body:"{c}",contentType:"text/plain"}}); return r.success; }}')
    code = f'''async () => {{
      let b64='';
      for (let i=0;i<{len(chunks)};i++) {{
        const r = await cloudflare.request({{method:"GET", path:`/accounts/${{accountId}}/storage/kv/namespaces/{ns}/values/chunk${{i}}`}});
        b64 += (typeof r === "string" ? r : (r.result || ""));
      }}
      const bin = atob(b64);
      const gz = new Uint8Array(bin.length);
      for (let i=0;i<bin.length;i++) gz[i]=bin.charCodeAt(i);
      const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"));
      const code = await new Response(stream).text();
      const metadata = {{ main_module:"worker.js", compatibility_date:"2025-01-01",
        keep_bindings:["secret_text","ai","d1","plain_text"] }};
      const form = new FormData();
      form.append("metadata", new Blob([JSON.stringify(metadata)], {{type:"application/json"}}));
      form.append("worker.js", new Blob([code], {{type:"application/javascript+module"}}), "worker.js");
      const r = await cloudflare.request({{method:"PUT", path:`/accounts/${{accountId}}/workers/scripts/taker-router`, body:form}});
      return {{success:r.success, bytes:code.length, modified:r.result && r.result.modified_on}};
    }}'''
    run(code)
finally:
    run(f'async () => {{ const r=await cloudflare.request({{method:"DELETE",path:`/accounts/${{accountId}}/storage/kv/namespaces/{ns}`}}); return r.success; }}')
print('deployed')
