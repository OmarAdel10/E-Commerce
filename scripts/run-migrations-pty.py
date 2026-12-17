import pty
import os
import subprocess
import sys
import time

cmd = "npx wrangler d1 migrations apply scalius-commerce-v2 --local --persist-to /tmp/e2e-final --config wrangler.jsonc"
env = os.environ.copy()
env["PATH"] = "/home/omaradel/.nvm/versions/node/v24.22.2/bin:" + env.get("PATH", "")

# Create a PTY
master, slave = pty.openpty()

proc = subprocess.Popen(
    cmd,
    shell=True,
    stdin=slave,
    stdout=slave,
    stderr=slave,
    env=env,
    cwd="/mnt/ALL/E-Commerce/apps/api",
)

os.close(slave)

# Read output and respond to prompts
output = b""
confirmed = False
start = time.time()

while time.time() - start < 60:
    try:
        chunk = os.read(master, 1024)
        if not chunk:
            break
        output += chunk
        text = chunk.decode("utf-8", errors="replace")
        print(text, end="", flush=True)
        
        if "continue?" in text.lower() and not confirmed:
            os.write(master, b"yes\n")
            confirmed = True
            print(">>> Sent 'yes' confirmation")
        
        if proc.poll() is not None:
            break
    except OSError:
        break

proc.wait(timeout=10)
print(f"\n\nExit code: {proc.returncode}")

# Read any remaining output
try:
    while True:
        chunk = os.read(master, 1024)
        if not chunk:
            break
        output += chunk
        print(chunk.decode("utf-8", errors="replace"), end="", flush=True)
except OSError:
    pass

os.close(master)
